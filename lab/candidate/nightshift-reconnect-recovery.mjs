// Pre-merge candidate: how much a Gateway restart makes Night Shift read back.
//
// On V on 2026-11-29 11:44, after the Gateway restarted, Night Shift re-read
// every card of every unarchived project (about 30,000) in 153 back-to-back
// workboard.cards.list requests: 34.8 s of the Gateway's main thread, while a
// group message took two minutes to reach the model.
//
// This runs a private Gateway from the candidate runtime on a private copy of
// shared VLab's Workboard database, grown to V's size by cloning VLab's real
// Night Shift cards (their notes, labels, events, comments and attempts) onto a
// private copy of the "nightshift" board. It then connects the adapter from main (the baseline) and this
// branch's adapter in turn and, for each, restarts the Gateway for real
// (SIGTERM, start again) and times the read the restart pickup makes. While the
// Gateway is down a few cards are changed in its database, to prove the
// narrower read still brings back everything that moved. A second connection
// asks for one card every 200 ms throughout, standing in for other traffic.
//
// Defaults follow V on 2026-11-30 (read-only counts): 31,406 cards in
// unarchived projects, 1,080 not settled and 380 settled within two hours.
// No model calls, no channels, no cron, no shared writes.
//
// The baseline is the adapter of another commit, put beside this one (untracked)
// and listed in the plan's support files:
//   git show origin/main:packages/nightshift-core/src/workboard-gateway-adapter.mjs \
//     > packages/nightshift-core/src/workboard-gateway-adapter.baseline.mjs
// The plan must copy shared VLab's Workboard database:
//   "databases": ["plugins/workboard/workboard.sqlite"]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const runtimeDir = process.env.VLAB_CANDIDATE_RUNTIME;
const configPath = process.env.OPENCLAW_CONFIG_PATH;
const stateDir = process.env.OPENCLAW_STATE_DIR;
assert(runtimeDir && configPath && stateDir, "candidate runtime environment is required");
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const dist = path.join(runtimeDir, "openclaw", "dist");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redact = (s) => String(s).replace(/(token|api.?key|authorization|secret|bearer)([=: ]+)[^\s"]+/giu, "$1$2[redacted]");
const TOTAL = Number(process.env.NS_BENCH_CARDS ?? 31_406);
const UNSETTLED = Number(process.env.NS_BENCH_UNSETTLED ?? 1_080);
const RECENT_DONE = Number(process.env.NS_BENCH_RECENT_DONE ?? 380);
const PAUSE_MS = Number(process.env.NS_BENCH_PAUSE_MS ?? 250);
const ROUNDS = Number(process.env.NS_BENCH_ROUNDS ?? 2);
const CHANGED_WHILE_DOWN = 40;
// Before the recovery read, probe the Gateway this long with nothing else
// asking: how busy it is on its own right after it comes up.
const IDLE_MS = Number(process.env.NS_BENCH_IDLE_MS ?? 20_000);
// The native board takes a card's board from its automation metadata, so the
// clones stay on "nightshift" (of the private copy, with its automation off).
const BOARD = "nightshift";
const log = (message) => console.error(`${new Date().toISOString()} ${message}`);

const yamlDir = [path.join(runtimeDir, "openclaw", "node_modules", "yaml"), path.join(runtimeDir, "node_modules", "yaml")]
  .find((dir) => fs.existsSync(dir));
assert(yamlDir, "yaml package not found in the candidate runtime");
fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
if (!fs.existsSync(path.join(repo, "node_modules", "yaml"))) fs.symlinkSync(yamlDir, path.join(repo, "node_modules", "yaml"));

const variants = {
  baseline: (await import(path.join(repo, "packages/nightshift-core/src/workboard-gateway-adapter.baseline.mjs"))).WorkboardGatewayAdapter,
  candidate: (await import(path.join(repo, "packages/nightshift-core/src/workboard-gateway-adapter.mjs"))).WorkboardGatewayAdapter,
};
const { visibleCardIds, changeableCardIds } = await import(path.join(repo, "packages/nightshift-core/src/scheduler-pass.mjs"));

// ---- private config: no channels, no cron (as nightshift-gateway-restart.mjs) ----
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const port = Number(config.gateway?.port);
assert(Number.isInteger(port) && port > 0, "candidate Gateway port is missing");
config.channels = {};
config.cron = { ...(config.cron ?? {}), enabled: false };
if (config.plugins?.entries?.codex) delete config.plugins.entries.codex;
if (Array.isArray(config.plugins?.allow)) config.plugins.allow = config.plugins.allow.filter((entry) => entry !== "codex");
for (const agent of [config.agents?.defaults, ...Object.values(config.agents?.entries ?? {})]) {
  for (const model of Object.values(agent?.models ?? {})) if (model?.agentRuntime?.id === "codex") delete model.agentRuntime;
}
if (config.agents?.entries?.["v-codex"]) delete config.agents.entries["v-codex"];
for (const agent of Object.values(config.agents?.entries ?? {})) {
  if (Array.isArray(agent?.subagents?.allowAgents)) agent.subagents.allowAgents = agent.subagents.allowAgents.filter((id) => id !== "v-codex");
}
if (Array.isArray(config.tools?.agentToAgent?.allow)) config.tools.agentToAgent.allow = config.tools.agentToAgent.allow.filter((id) => id !== "v-codex");
if (Array.isArray(config.bindings)) config.bindings = config.bindings.filter((binding) => binding?.agentId !== "v-codex");
const workerPlugin = config.plugins?.entries?.["vlab-agent-worker-isolation"]?.config;
if (workerPlugin) {
  Object.assign(workerPlugin, { minWorkers: 1, maxWorkers: 2, warmSpareWorkers: 0 });
  const workerRel = path.relative(stateDir, workerPlugin.workerConfigPath);
  assert(!workerRel.startsWith(".."), "candidate Worker config escaped state");
  const workerConfig = fs
    .readFileSync(path.join(process.env.VLAB_SHARED_STATE_DIR, workerRel), "utf8")
    .replaceAll(process.env.VLAB_SHARED_STATE_DIR, stateDir)
    .replaceAll("/srv/vlab-production-mirror/labs/instances/db91-parity/runtime", runtimeDir);
  fs.mkdirSync(path.dirname(workerPlugin.workerConfigPath), { recursive: true });
  fs.writeFileSync(workerPlugin.workerConfigPath, workerConfig, { mode: 0o600 });
  workerPlugin.gatewayConfigPath = configPath;
}
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

const scratch = process.env.VLAB_CANDIDATE_DATA ?? stateDir;
for (const dir of ["tmp", "cache"]) fs.mkdirSync(path.join(scratch, dir), { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  OPENCLAW_GATEWAY_PORT: String(port),
  TMPDIR: path.join(scratch, "tmp"),
  XDG_CACHE_HOME: path.join(scratch, "cache"),
  npm_config_cache: path.join(scratch, "cache", "npm"),
};

// ---- grow the private Workboard copy to V's size ----
const wbPath = path.join(stateDir, "plugins", "workboard", "workboard.sqlite");
assert(fs.existsSync(wbPath), `Workboard copy missing at ${wbPath} (plan databases: plugins/workboard/workboard.sqlite)`);
const seedStarted = performance.now();
const benchCards = []; // { id, status }
{
  const db = new DatabaseSync(wbPath);
  db.exec("PRAGMA foreign_keys=OFF; BEGIN");
  const columns = (table) => db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name);
  const childTables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'workboard_card_%'").all()
    .map((row) => row.name).filter((table) => columns(table).includes("card_id") && table !== "workboard_card_attachments");
  // Nothing may start on the private board.
  db.prepare("UPDATE workboard_boards SET automation_job_id = NULL, orchestration_json = NULL WHERE id = ?").run(BOARD);
  const cardColumns = columns("workboard_cards");
  let copies = 0;
  const clone = (statuses, count) => {
    let made = 0;
    while (made < count) {
      copies += 1;
      const suffix = `-b${copies}`;
      db.exec("DROP TABLE IF EXISTS temp.pick");
      db.prepare(`CREATE TEMP TABLE pick AS SELECT id FROM workboard_cards WHERE board_id = 'nightshift' AND id NOT LIKE '%-b%' AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY id LIMIT ?`)
        .run(...statuses, count - made);
      const picked = db.prepare("SELECT count(*) AS n FROM temp.pick").get().n;
      assert(picked > 0, `no VLab Night Shift card has status ${statuses}`);
      db.prepare(`INSERT INTO workboard_cards (${cardColumns.join(",")}) SELECT ${cardColumns.map((c) =>
        c === "id" ? `id || '${suffix}'` : c).join(",")}
        FROM workboard_cards WHERE id IN (SELECT id FROM temp.pick)`).run();
      for (const table of childTables) {
        const cols = columns(table);
        db.prepare(`INSERT INTO ${table} (${cols.join(",")}) SELECT ${cols.map((c) =>
          ["id", "card_id"].includes(c) ? `${c} || '${suffix}'`
            : c === "target_card_id" ? `CASE WHEN target_card_id IS NULL THEN NULL ELSE target_card_id || '${suffix}' END` : c).join(",")}
          FROM ${table} WHERE card_id IN (SELECT id FROM temp.pick)`).run();
      }
      for (const row of db.prepare(`SELECT id || '${suffix}' AS id, status FROM workboard_cards WHERE id IN (SELECT id FROM temp.pick)`).all()) benchCards.push(row);
      made += picked;
    }
  };
  // No "ready" or "running" clone: nothing may start on the bench board.
  clone(["blocked", "review"], UNSETTLED);
  clone(["done"], TOTAL - UNSETTLED);
  db.exec("COMMIT");
  db.close();
}
const seedMs = Math.round(performance.now() - seedStarted);

// ---- the Night Shift records those cards belong to: projects of 200 cards ----
const now = Date.now();
const oldAt = new Date(now - 3 * 86_400_000).toISOString();
const recentAt = new Date(now - 30 * 60_000).toISOString();
const runs = new Map();
const instances = [];
benchCards.forEach((card, index) => {
  const instanceId = `BENCH-${Math.floor(index / 200)}`;
  if (!runs.has(instanceId)) {
    runs.set(instanceId, []);
    instances.push({ id: instanceId, status: index < UNSETTLED ? "active" : "done" });
  }
  const settled = card.status === "done";
  const recent = settled && index < UNSETTLED + RECENT_DONE;
  runs.get(instanceId).push({ cardId: card.id, status: settled ? "done" : "blocked", updatedAt: recent ? recentAt : oldAt });
});
const store = {
  listInstances: () => instances,
  executionIds: (id) => [id],
  listStageRuns: (id) => runs.get(id) ?? [],
  listContentItemRuns: () => [],
  listActionCardIds: () => [],
};
const pickupIds = [...runs.values()].flat().filter((run) => run.status === "blocked").map((run) => run.cardId);

// ---- Gateway process ----
const lines = [];
// The Gateway logs every response with its own handling time:
// "⇄ res ✓ workboard.cards.list 153ms conn=09d878fb…0391 id=…".
const serverLists = [];
let gateway;
function startGateway() {
  log("starting Gateway");
  gateway = spawn(process.execPath, ["--max-old-space-size=4096", `${dist}/index.js`, "gateway", "--port", String(port)], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  for (const s of [gateway.stdout, gateway.stderr]) {
    s.setEncoding("utf8");
    s.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/u).filter(Boolean)) {
        lines.push(line);
        const match = line.match(/workboard\.cards\.list (\d+)ms conn=(\S+)/u);
        if (match) serverLists.push({ ms: Number(match[1]), conn: match[2] });
      }
      if (lines.length > 5_000) lines.splice(0, lines.length - 5_000);
    });
  }
}
const exited = (child, ms) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), ms);
  child.once("exit", () => { clearTimeout(timer); resolve(true); });
});
async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function connectedBoot(adapter, label, notBoot = null) {
  return waitFor(async () => {
    if (gateway.exitCode !== null || gateway.signalCode !== null) throw new Error(`Gateway exited\n${redact(lines.slice(-30).join("\n"))}`);
    try {
      await Promise.race([adapter.connect(), sleep(5_000).then(() => { throw new Error("connect timeout"); })]);
      return adapter.connected && adapter.bootId && adapter.bootId !== notBoot ? adapter.bootId : null;
    } catch {
      return null;
    }
  }, 900_000, label);
}

const gatewayOptions = { board: BOARD, configPath, entry: `${dist}/index.js`, gatewayUrl: `ws://127.0.0.1:${port}`, env };
function measuredAdapter(Adapter, options) {
  const adapter = new Adapter({ ...gatewayOptions, readChunkSize: 200, ...options });
  const calls = [];
  const call = adapter.call.bind(adapter);
  adapter.call = async (method, params) => {
    if (method !== "workboard.cards.list") return call(method, params);
    const started = performance.now();
    try {
      return await call(method, params);
    } finally {
      calls.push({ ids: params.cardIds?.length ?? null, ms: performance.now() - started });
    }
  };
  return { adapter, calls };
}
const stats = (calls) => ({
  requests: calls.length,
  cards: calls.reduce((sum, call) => sum + (call.ids ?? 0), 0),
  requestMs: Math.round(calls.reduce((sum, call) => sum + call.ms, 0)),
  maxRequestMs: Math.round(Math.max(0, ...calls.map((call) => call.ms))),
});
const quantile = (values, q) => values.length ? Math.round(values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1]) : null;

const result = { startedAt: new Date().toISOString(), seed: { cards: benchCards.length, unsettled: UNSETTLED, recentDone: RECENT_DONE, seedMs }, rounds: [] };
let probe;
let current = null;
try {
  startGateway();
  // The probe never widens a read: its own reconnect recovery is empty.
  probe = new variants.candidate({ ...gatewayOptions, readPauseMs: 0, recoveryCardIds: () => [] });
  let boot = await connectedBoot(probe, "first Gateway");
  result.visibleScope = visibleCardIds(store).length;
  const order = [];
  for (let round = 0; round < ROUNDS; round++) order.push(...(round % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"]));
  for (const name of order) {
    const cache = new Map();
    const recoveryCardIds = ({ scope } = {}) => scope === "changed"
      ? changeableCardIds(store, { cards: [...cache.values()] })
      : visibleCardIds(store);
    const { adapter, calls } = measuredAdapter(variants[name], name === "candidate"
      ? { recoveryCardIds, readPauseMs: PAUSE_MS, reconnectRecoveryDelayMs: 0 }
      : { recoveryCardIds });
    await connectedBoot(adapter, `${name} connect`);
    current = adapter;
    log(`${name}: connected, start-up read`);

    // Start-up: the cache is filled once, as the service does when it starts.
    adapter.needsFullSnapshot = true;
    let started = performance.now();
    for (const card of await adapter.listCards({ cardIds: [] })) cache.set(card.id, card);
    const startup = { ...stats(calls), wallMs: Math.round(performance.now() - started) };
    assert.equal(cache.size, benchCards.length, `start-up read returned ${cache.size} of ${benchCards.length} bench cards`);
    calls.length = 0;
    log(`${name}: start-up ${JSON.stringify(startup)}; restarting Gateway`);

    // The Gateway restarts; some unsettled cards change while it is down.
    gateway.kill("SIGTERM");
    if (!(await exited(gateway, 120_000))) { gateway.kill("SIGKILL"); await exited(gateway, 30_000); }
    const changed = new Map();
    {
      const db = new DatabaseSync(wbPath);
      const update = db.prepare("UPDATE workboard_cards SET status = ?, updated_at = ? WHERE id = ?");
      // Each run changes a fresh set of cards, so no run sees another's edits.
      const slot = result.rounds.length;
      for (const card of benchCards.filter((entry) => entry.status !== "done").slice(slot * CHANGED_WHILE_DOWN, (slot + 1) * CHANGED_WHILE_DOWN)) {
        const next = cache.get(card.id).status === "blocked" ? "review" : "blocked";
        update.run(next, Date.now(), card.id);
        changed.set(card.id, next);
      }
      db.close();
    }
    log(`${name}: Gateway stopped, ${changed.size} cards changed`);
    const downAt = Date.now();
    startGateway();
    boot = await connectedBoot(adapter, `${name} reconnect`, boot);
    await waitFor(() => adapter.needsFullSnapshot, 30_000, `${name} reconnect event`);
    await connectedBoot(probe, "probe reconnect");
    const readyMs = Date.now() - downAt;

    // Other traffic: one single-card request every 200 ms.
    let probeMs = [];
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        const t = performance.now();
        await probe.listCards({ cardIds: [benchCards.at(-1).id] }).catch(() => {});
        probeMs.push(performance.now() - t);
        await sleep(200);
      }
    })();
    await sleep(IDLE_MS);
    const idleProbe = probeMs;
    probeMs = [];
    calls.length = 0;
    const serverFrom = serverLists.length;
    log(`${name}: reconnected after ${readyMs} ms, recovery read`);
    started = performance.now();
    const read = await adapter.listCards({ cardIds: pickupIds });
    const recovery = { ...stats(calls), wallMs: Math.round(performance.now() - started) };
    // Gateway-side: the connection that made the most list requests is the adapter's.
    const byConn = new Map();
    for (const entry of serverLists.slice(serverFrom)) {
      const sum = byConn.get(entry.conn) ?? { requests: 0, ms: 0, max: 0 };
      sum.requests += 1; sum.ms += entry.ms; sum.max = Math.max(sum.max, entry.ms);
      byConn.set(entry.conn, sum);
    }
    const server = [...byConn.values()].sort((a, b) => b.requests - a.requests)[0] ?? null;
    recovery.gatewayRequests = server?.requests ?? null;
    recovery.gatewayMs = server?.ms ?? null;
    recovery.gatewayMaxMs = server?.max ?? null;
    probing = false;
    await probeLoop;
    for (const card of read) cache.set(card.id, card);

    // Nothing that moved is missed: the cache must match the board.
    calls.length = 0;
    const truth = await adapter.listCards({ cardIds: benchCards.map((card) => card.id) });
    const stale = truth.filter((card) => cache.get(card.id)?.status !== card.status).map((card) => card.id);
    const changedSeen = [...changed].every(([id, status]) => cache.get(id)?.status === status);
    result.rounds.push({
      variant: name, startup, gatewayBackMs: readyMs, recovery,
      idleProbe: { samples: idleProbe.length, p50Ms: quantile(idleProbe, 0.5), p95Ms: quantile(idleProbe, 0.95), maxMs: quantile(idleProbe, 1) },
      probe: { samples: probeMs.length, p50Ms: quantile(probeMs, 0.5), p95Ms: quantile(probeMs, 0.95), maxMs: quantile(probeMs, 1) },
      changedWhileDown: changed.size, changedSeen, staleAfterRecovery: stale.length,
    });
    await adapter.close();
    current = null;
    log(JSON.stringify(result.rounds.at(-1)));
  }
  const by = (variant) => result.rounds.filter((r) => r.variant === variant);
  result.checks = {
    baselineReadsEverythingVisible: by("baseline").every((r) => r.recovery.cards >= result.visibleScope),
    candidateReadsOnlyChangeable: by("candidate").every((r) => r.recovery.cards < result.visibleScope / 10),
    nothingStale: result.rounds.every((r) => r.changedSeen && r.staleAfterRecovery === 0),
  };
  result.ok = Object.values(result.checks).every(Boolean);
} catch (error) {
  result.error = redact(error.stack ?? error.message);
  result.gatewayTail = redact(lines.slice(-30).join("\n"));
} finally {
  await current?.close().catch(() => {});
  await probe?.close().catch(() => {});
  if (gateway && gateway.exitCode === null) {
    gateway.kill("SIGTERM");
    if (!(await exited(gateway, 60_000))) gateway.kill("SIGKILL");
  }
}
console.log(JSON.stringify(result, null, 2));
// A persistent client left reconnecting must not keep the candidate alive.
process.exit(result.ok ? 0 : 1);
