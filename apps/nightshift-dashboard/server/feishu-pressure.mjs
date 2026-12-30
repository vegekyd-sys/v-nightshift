import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDeferredClaims } from "./feishu-deferred.mjs";

// Only a co-located Gateway can supply the authoritative ingress queue.
// Account names come from the same config the RPC client uses. Never log it.
export function createLocalForegroundReader({ stateDir, gatewayUrl, configPath }) {
  try {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(gatewayUrl).hostname)) return null;
    const feishu = JSON.parse(readFileSync(configPath, "utf8")).channels?.feishu;
    if (!feishu || feishu.enabled === false || !stateDir) return null;
    const accounts = new Set(["default", feishu.defaultAccount, ...Object.keys(feishu.accounts ?? {})].filter(Boolean));
    return createForegroundReader({
      path: join(stateDir, "state", "openclaw.sqlite"),
      accounts: [...accounts],
    });
  } catch {
    return null;
  }
}

// An adopted Feishu message leaves the durable queue BEFORE the first
// visible push. Never interpret "completed" here as a delivered answer.
// Each scalar is a single index seek, even with years of history. Do not
// scan active sessions or hold a read transaction. Only confirmed lane
// releases need the separate, bounded protocol ID lookup.
const INGRESS = `
 SELECT
 (SELECT received_at FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
  WHERE queue_name=:queue AND status='pending' ORDER BY received_at LIMIT 1) AS pending,
 (SELECT received_at FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
  WHERE queue_name=:queue AND status='claimed' ORDER BY received_at LIMIT 1) AS claimed,
 (SELECT max(completed_at) FROM (
    SELECT completed_at FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
    WHERE queue_name=:queue AND status='completed' ORDER BY received_at DESC LIMIT 8
 )) AS adopted`;

export function createForegroundReader({ path, accounts = ["default"], now = Date.now }) {
  let db, query, inode;
  const queues = accounts.map((id) => JSON.stringify(["feishu", id]));
  const close = () => {
    db?.close();
    db = null;
    query = null;
  };
  function connect() {
    const file = statSync(path);
    if (db && file.ino === inode) return;
    close();
    db = new DatabaseSync(path, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0");
    query = db.prepare(INGRESS);
    inode = file.ino;
  }
  let holdUntil = 0;
  const receipts = createDeferredClaims();
  let deferredToken = null;
  let seen = false;
  return {
    close,
    observeJournal: receipts.observe,
    // Even if a message was adopted between two journal reads, suppress
    // acceleration until the reply tracker has had a full lookback window.
    recentHandoff: () => !seen || now() < holdUntil + 105_000,
    read() {
      try {
        connect();
        const at = now();
        let queued = false;
        let deferred = null;
        for (const queue of queues) {
          const row = query.get({ ":queue": queue });
          if (row.pending !== null) queued = true;
          if (!queued && row.claimed !== null) {
            // Never treat a crowd of queued users as a single follow-up.
            if (deferred) queued = true;
            else {
              deferred = receipts.match(db, queue, row.claimed, at);
              if (!deferred) queued = true;
            }
          }
          if (row.adopted !== null) holdUntil = Math.max(holdUntil, row.adopted + 15_000);
        }
        if (deferredToken && deferredToken !== deferred?.token) holdUntil = Math.max(holdUntil, at + 15_000);
        deferredToken = deferred?.token ?? null;
        if (deferred) holdUntil = Math.max(holdUntil, deferred.lastInteraction + 15_000);
        if (queued || holdUntil) seen = true;
        // A message observed waiting might finish out of arrival order.
        if (queued) holdUntil = Math.max(holdUntil, at + 15_000);
        if (queued || (deferred && at < holdUntil + 105_000)) return "feishu-queue";
        if (at < holdUntil) return "feishu-handoff";
        return deferred ? "feishu-deferred" : null;
      } catch {
        close();
        return "feishu-unobserved";
      }
    },
    // Recover the last five minutes once after a process restart. Other
    // Workboard starts on the same host count conservatively too.
    recentStarts() {
      try {
        connect();
        const since = now() - 300_000;
        const rows = db
          .prepare(
            `SELECT started_at FROM task_runs INDEXED BY idx_task_runs_last_event_at
          WHERE last_event_at>=? AND started_at>=? AND run_id LIKE 'workboard:%' ORDER BY started_at DESC LIMIT 24`,
          )
          .all(since, since);
        return rows.map((row) => row.started_at);
      } catch {
        close();
        return null;
      }
    },
  };
}

// Reuse the lease probe's overlapping journal read. Match only by the same
// session AND dispatch time, as in the platform's idle check. A firsttext
// receipt is logged at the end. Unmatched work therefore suppresses fast
// starts even when the person may already be seeing a streaming reply.
// Neither session IDs nor message bodies belong in health output or logs.
export function createReplyTracker() {
  const pending = new Map();
  // Reads overlap. Each receipt can retire at most one dispatch, including
  // when the start it acknowledged has just fallen out of the window.
  const seen = new Map();
  const digest = (key) => createHash("sha256").update(key).digest("hex");
  let queuedUntil = 0;
  return (lines, now) => {
    for (const [id, at] of seen) if (now - at > 7_200_000) seen.delete(id);
    for (const [id, row] of pending) if (now - row.at > 7_200_000) pending.delete(id);
    for (const line of lines) {
      const ts = /^(\d+\.\d+) /.exec(line);
      if (!ts) continue;
      const at = Math.round(Number(ts[1]) * 1000);
      const start = /feishu\[[^\]]+\]: dispatching to agent \(session=([^)]+)\)/.exec(line);
      if (start) {
        const key = digest(start[1]);
        const id = ts[1] + key;
        if (seen.has(id)) continue;
        seen.set(id, at);
        pending.set(id, { key, at });
        continue;
      }
      // A queued acknowledgement can close a dispatcher while the actual
      // follow-up is still waiting for the previous turn to release the lane.
      if (line.includes("queued behind active work; lane released")) queuedUntil = Math.max(queuedUntil, at + 120_000);
      const marker = "[firsttext-e2e.1] ";
      const offset = line.indexOf(marker);
      if (offset < 0) continue;
      let record;
      try {
        record = JSON.parse(line.slice(offset + marker.length));
      } catch {
        continue;
      }
      if (typeof record.sessionKey !== "string" || !Number.isSafeInteger(record.dispatcherAtMs)) continue;
      const key = digest(record.sessionKey);
      const id = key + ":" + record.dispatcherAtMs;
      if (seen.has(id)) continue;
      seen.set(id, at);
      const matches = [...pending].filter(
        ([, row]) =>
          row.key === key && row.at <= at && row.at >= record.dispatcherAtMs && row.at - record.dispatcherAtMs <= 1_000,
      );
      if (matches.length === 1) pending.delete(matches[0][0]);
    }
    return pending.size > 0 || now < queuedUntil;
  };
}
