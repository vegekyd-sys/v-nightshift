import { createHash } from "node:crypto";

// The Feishu transport releases its lane when onDeferred is accepted but
// keeps the claim alive until the *next* turn adopts it. A recent claim,
// a lease refresh or a queued emoji alone proves nothing. Require both
// Gateway records for the exact protocol identity. Never return a payload
// to JS or keep chat / message IDs in the tracker.
const digest = (value) => createHash("sha256").update(value).digest("hex");
const MAX_AGE = 7_200_000;
// Repeat both the pending and adoption tests in the snapshot used for
// classification. Metadata only. Read one beyond the eight-claim cap to detect overflow. Do not
// parse a large, unsupported or encrypted envelope on the dispatch path.
export const DEFERRED_CLAIM_SQL = `
  SELECT received_at, claimed_at, claim_token, attempts, lane_key,
    (SELECT max(completed_at) FROM (
      SELECT completed_at FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
      WHERE queue_name=:queue AND status='completed' ORDER BY received_at DESC LIMIT 8
    )) AS adopted,
    CASE WHEN octet_length(payload_json) <= 32768
      THEN CASE WHEN json_valid(payload_json)
      THEN CASE WHEN json_valid(json_extract(payload_json, '$.rawEnvelope'))
        THEN coalesce(
          json_extract(json_extract(payload_json, '$.rawEnvelope'), '$.event.message.message_id'),
          json_extract(json_extract(payload_json, '$.rawEnvelope'), '$.message.message_id')
        ) END END END AS message_id
  FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
  WHERE queue_name=:queue AND status='claimed'
    AND NOT EXISTS (SELECT 1 FROM channel_ingress_events INDEXED BY idx_channel_ingress_pending
                    WHERE queue_name=:queue AND status='pending')
  ORDER BY received_at LIMIT 9`;

export function createDeferredClaims() {
  const entries = new Map();
  let connection, query;
  let through = null;
  let lastInteraction = 0;
  function observe(lines, at, coverageMs = 120_000) {
    // Deliberately do not infer receipt success from missing journal history.
    if (through !== null && (at < through || at - through > coverageMs)) entries.clear();
    through = at;
    for (const [key, row] of entries) if (at - row.at >= MAX_AGE) entries.delete(key);
    for (const line of lines) {
      const ts = /^(\d+\.\d+) /.exec(line);
      if (!ts) continue;
      const time = Math.round(Number(ts[1]) * 1000);
      if (line.includes("dispatching to agent")) lastInteraction = Math.max(lastInteraction, time);
      const release =
        /\[feishu\] feishu\[([^\]]+)\]: message (om_\w+) queued behind active work; lane released, receipt \S+$/.exec(
          line,
        );
      if (release) {
        const key = digest(release[2]);
        const old = entries.get(key);
        if (!old) entries.set(key, { at: time, queue: JSON.stringify(["feishu", release[1]]) });
        else if (old.at !== time) old.invalid = true;
        continue;
      }
      const failure = /queued receipt reaction failed for (om_\w+):/.exec(line);
      if (failure) {
        const key = digest(failure[1]);
        entries.set(key, { at: time, invalid: true });
        continue;
      }
      const marker = "[feishu] [firsttext-e2e.1] ";
      const offset = line.indexOf(marker);
      if (offset < 0) continue;
      let record;
      try {
        record = JSON.parse(line.slice(offset + marker.length));
      } catch {
        continue;
      }
      if (typeof record?.inboundMessageId !== "string") continue;
      const row = entries.get(digest(record.inboundMessageId));
      if (!row || row.invalid) continue;
      const { sentAtMs: sent, receivedAtMs: received, dispatcherAtMs: start, endAtMs: end } = record;
      if (
        record.origin ||
        record.finalCount !== 0 ||
        record.queuedFinal !== false ||
        record.firstPushAtMs ||
        record.visibleAtMs ||
        record.runStartAtMs ||
        typeof record.sessionKey !== "string" ||
        !record.sessionKey ||
        typeof record.chatId !== "string" ||
        !record.chatId ||
        ![sent, received, start, end].every(Number.isSafeInteger) ||
        !(
          sent <= received &&
          received <= start &&
          start <= row.at &&
          row.at <= time &&
          end >= start &&
          end <= time + 1
        ) ||
        received - sent > 2000 ||
        time - sent > 5000 ||
        (row.done && row.done !== time)
      ) {
        row.invalid = true;
        continue;
      }
      Object.assign(row, {
        done: time,
        sent,
        received,
        lane: digest("chat:" + record.chatId),
        session: digest(record.sessionKey),
      });
    }
  }
  return {
    observe,
    match(db, queue, received, now) {
      if (through === null || now < through || now - through > 20_000 || !entries.size) return null;
      if (connection !== db) {
        query = db.prepare(DEFERRED_CLAIM_SQL);
        connection = db;
      }
      const rows = query.all({ ":queue": queue });
      if (!rows.length || rows.length > 8 || rows[0].received_at !== received) return null;

      // A conversation can have several follow-ups to the very same turn.
      // The entire set must belong to one account, lane AND session. Every
      // claim needs independent evidence, not just the first in the index.
      let session,
        lane,
        interaction = lastInteraction;
      const tokens = new Set(),
        messages = new Set();
      for (const item of rows) {
        if (
          item.attempts !== 0 ||
          typeof item.claim_token !== "string" ||
          !item.claim_token ||
          typeof item.message_id !== "string" ||
          typeof item.lane_key !== "string"
        )
          return null;
        const key = digest(item.message_id);
        const row = entries.get(key);
        if (
          !row?.done ||
          row.invalid ||
          row.queue !== queue ||
          row.lane !== digest(item.lane_key) ||
          row.sent > item.received_at ||
          item.received_at > row.received ||
          now - row.at >= MAX_AGE
        )
          return null;
        session ??= row.session;
        lane ??= row.lane;
        const token = digest(item.claim_token);
        if (session !== row.session || lane !== row.lane || tokens.has(token) || messages.has(key)) return null;
        // Refreshing a lease updates claimed_at. Only accept the original
        // incarnation at first sight, and keep fencing it by token thereafter.
        if (!row.token && !(item.received_at <= item.claimed_at && item.claimed_at <= row.at)) return null;
        row.token ??= token;
        if (row.token !== token) return null;
        messages.add(key);
        tokens.add(token);
        interaction = Math.max(interaction, row.done, item.adopted ?? 0);
      }
      // A partial handoff or a new claim must protect the foreground again,
      // even when the adopted record falls outside the eight newest arrivals.
      return { token: digest([...tokens].sort().join(":")), lastInteraction: interaction };
    },
  };
}
