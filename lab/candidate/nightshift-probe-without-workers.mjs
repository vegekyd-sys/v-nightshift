// Pre-merge candidate: Night Shift's Gateway probe without the Worker pool.
//
// Night Shift's cards run on Codex, outside the Worker pool, yet the capacity
// probe called vlab.workers.status and read a reply without Worker fields as
// red: with the pool plugin off, Night Shift would never start a card again.
// This branch times last-heartbeat instead, a read of one in-memory value on
// the Gateway's main event loop.
//
// A private Gateway from the candidate runtime, with VLab's configuration and
// the Worker pool plugin turned off (Agent runs in the Gateway process), then:
//   1. vlab.workers.status is gone, so the old probe could only fail;
//   2. the new probe answers in milliseconds and the guard reads green;
//   3. the Gateway's main loop is frozen (SIGSTOP) for 4 s while a probe is in
//      flight: the probe measures the stall and the guard reads red and halves
//      its target;
//   4. after SIGCONT, probes read green again and the guard recovers;
//   5. a card is started only when the guard allows a start, and its Agent
//      runs to the end with no Worker pool.
// The card is told to answer one word and use no tool: nothing is produced.
// No channels, no cron, no shared writes.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const runtimeDir = process.env.VLAB_CANDIDATE_RUNTIME;
const configPath = process.env.OPENCLAW_CONFIG_PATH;
const stateDir = process.env.OPENCLAW_STATE_DIR;
assert(runtimeDir && configPath && stateDir, "candidate runtime environment is required");
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const dist = path.join(runtimeDir, "openclaw", "dist");
const SECRETS = "/srv/vlab-production-mirror/labs/instances/db91-parity/secrets.env";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redact = (s) => String(s).replace(/(token|api.?key|authorization|secret|bearer)([=: ]+)[^\s"]+/giu, "$1$2[redacted]");
const secret = (name) => {
  if (!fs.existsSync(SECRETS)) return undefined;
  for (const line of fs.readFileSync(SECRETS, "utf8").split(/\r?\n/u)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/u);
    if (m?.[1] === name) return m[2].replace(/^["']|["']$/gu, "");
  }
  return undefined;
};

const yamlDir = [path.join(runtimeDir, "openclaw", "node_modules", "yaml"), path.join(runtimeDir, "node_modules", "yaml")]
  .find((dir) => fs.existsSync(dir));
assert(yamlDir, "yaml package not found in the candidate runtime");
fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
if (!fs.existsSync(path.join(repo, "node_modules", "yaml"))) fs.symlinkSync(yamlDir, path.join(repo, "node_modules", "yaml"));

const { WorkboardGatewayAdapter } = await import(path.join(repo, "packages/nightshift-core/src/workboard-gateway-adapter.mjs"));
const { DispatchPressureGuard } = await import(path.join(repo, "apps/nightshift-dashboard/server/dispatch-pressure-guard.mjs"));

// ---- private config: VLab's, minus channels, cron and the absent Codex plugin ----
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
// The Worker pool plugin is off and nothing routes to it: Agent runs happen in
// the Gateway process, and vlab.workers.status does not exist.
const workerEntry = config.plugins?.entries?.["vlab-agent-worker-isolation"];
assert(workerEntry, "VLab config has no Worker pool plugin entry to turn off");
workerEntry.enabled = false;
const dropWorkerRuntime = (holder) => { if (holder?.agentRuntime?.id === "vlab-worker") delete holder.agentRuntime; };
for (const provider of Object.values(config.models?.providers ?? {})) dropWorkerRuntime(provider);
for (const agent of [config.agents?.defaults, ...Object.values(config.agents?.entries ?? {})]) {
  for (const model of Object.values(agent?.models ?? {})) dropWorkerRuntime(model);
}
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
// Night Shift's projects bind their operator role to makaron on V (608 of 896
// projects on 2026-11-12, the rest unbound or also makaron).
const AGENT = "makaron";

const scratch = process.env.VLAB_CANDIDATE_DATA ?? stateDir;
for (const dir of ["tmp", "cache", "nightshift"]) fs.mkdirSync(path.join(scratch, dir), { recursive: true, mode: 0o700 });
const env = {
  ...process.env,
  OPENCLAW_GATEWAY_PORT: String(port),
  TMPDIR: path.join(scratch, "tmp"),
  XDG_CACHE_HOME: path.join(scratch, "cache"),
  npm_config_cache: path.join(scratch, "cache", "npm"),
};
for (const name of ["DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
  const value = secret(name);
  if (value) env[name] = value;
}

const lines = [];
let gateway = null;
let restartedForMigration = false;
// The first start may install a configured plugin the candidate runtime lacks
// (codex) and then refuses to report ready until it is started again.
function startGateway() {
  gateway = spawn(process.execPath, ["--max-old-space-size=4096", `${dist}/index.js`, "gateway", "--port", String(port)], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  const child = gateway;
  for (const s of [child.stdout, child.stderr]) {
    s.setEncoding("utf8");
    s.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/u).filter(Boolean)) {
        lines.push(line);
        if (!restartedForMigration && /refusing to report the gateway ready/u.test(line)) {
          restartedForMigration = true;
          child.once("exit", () => startGateway());
          child.kill("SIGTERM");
        }
      }
      if (lines.length > 20_000) lines.splice(0, lines.length - 20_000);
    });
  }
}
startGateway();

const board = "nightshift-probe-candidate";
const workboard = new WorkboardGatewayAdapter({
  board, configPath, entry: `${dist}/index.js`, gatewayUrl: `ws://127.0.0.1:${port}`, env,
});

async function waitFor(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(2_000);
  }
  throw new Error(`timed out waiting for ${label}`);
}


// V's thresholds and ramp (the drop-in on 2026-12-03).
const guard = new DispatchPressureGuard({ greenLatencyMs: 1_000, redLatencyMs: 3_000, initialMaxActive: 6, maxActive: 36, maxStartCredits: 3 });
const probe = async (running = 0) => {
  try {
    const { latencyMs } = await workboard.probeGatewayCapacity();
    return { latencyMs, pressure: guard.recordProbe({ latencyMs, running }) };
  } catch (error) {
    return { error: redact(error.message).slice(0, 200), pressure: guard.recordProbe({ error: error.message, running }) };
  }
};
const brief = ({ latencyMs, error, pressure }) => ({ latencyMs: latencyMs ?? null, error: error ?? null, level: pressure.lastProbe?.level,
  targetMaxActive: pressure.targetMaxActive, availableStarts: pressure.availableStarts, holdUntil: pressure.holdUntil });

const result = { startedAt: new Date().toISOString() };
try {
  await waitFor(async () => {
    try {
      await workboard.connect();
      return workboard.connected;
    } catch {
      return false;
    }
  }, 900_000, "the Gateway");
  result.gatewayReadyMs = Date.now() - Date.parse(result.startedAt);
  result.gatewayRestartedForPluginMigration = restartedForMigration;
  // Let the cold Gateway settle, as Night Shift does after a restart.
  await sleep(30_000);

  // ---- 1. the Worker pool's status is gone ----
  result.workerStatus = await workboard.call("vlab.workers.status", {}).then(
    (reply) => ({ answered: true, reply: JSON.stringify(reply).slice(0, 200) }),
    (error) => ({ answered: false, error: redact(error.message).slice(0, 200) }));

  // ---- 2. idle: green ----
  const idle = [];
  for (let i = 0; i < 6; i++) { idle.push(brief(await probe())); await sleep(5_000); }
  result.idle = idle;

  // ---- 3. a frozen main loop: red ----
  gateway.kill("SIGSTOP");
  const inFlight = probe();
  await sleep(4_000);
  gateway.kill("SIGCONT");
  result.frozen = brief(await inFlight);

  // ---- 4. after it: green again, and the guard recovers ----
  const after = [];
  const recoverBy = Date.now() + 180_000;
  while (Date.now() < recoverBy) {
    const sample = brief(await probe());
    after.push(sample);
    if (sample.availableStarts > 0) break;
    await sleep(5_000);
  }
  result.after = after;

  // ---- 5. a card starts only with the guard's start, and runs without Workers ----
  const created = await workboard.call("workboard.cards.create", {
    boardId: board, title: "Probe candidate｜no Worker pool", status: "ready", agentId: AGENT,
    labels: ["nightshift-probe-candidate"], maxRetries: 1, maxRuntimeSeconds: 900,
    notes: "Automated test. Do not call any tool. Reply with the single word: ok. Do not complete or block this card.",
    metadata: { automation: { boardId: board } },
  });
  const allowed = guard.snapshot(0).availableStarts;
  assert(allowed > 0, "the guard never allowed a start");
  workboard.startWindowAt = null;
  // DeepSeek directly: VLab's default for this Agent is /vds (Codex), whose
  // OpenAI login a private Gateway does not carry (candidate-stale-oauth).
  const [card] = await workboard.listCards({ cardIds: [created.card.id] });
  const started = await workboard.dispatch(Math.min(1, allowed), { cardIds: [created.card.id], cards: [card], model: "deepseek/deepseek-v4-flash" });
  guard.consumeStarts(started.started.length);
  assert.equal(started.started.length, 1, `the card did not start: ${JSON.stringify(started).slice(0, 400)}`);
  const { sessionKey, runId } = started.started[0];
  const outcome = await waitFor(async () => {
    const value = await workboard.getRunOutcome({ sessionKey, runId }).catch(() => null);
    return value && value.status !== "running" && value.status !== "queued" ? value : null;
  }, 600_000, "the card's run to end");
  const session = await workboard.getSession(sessionKey, { limit: 20 });
  const reply = (session.messages ?? []).filter((message) => message.role === "assistant").at(-1);
  result.card = { status: outcome.status, error: outcome.error ? redact(outcome.error).slice(0, 300) : null,
    model: reply?.model ?? null, replied: Boolean(reply) };

  result.checks = {
    oldProbeCouldOnlyFail: result.workerStatus.answered === false,
    idleProbesGreenAndFast: idle.every((s) => s.level === "green" && s.latencyMs < 1_000),
    frozenLoopReadRed: result.frozen.level === "red" && result.frozen.latencyMs >= 3_000 && result.frozen.targetMaxActive < idle.at(-1).targetMaxActive,
    recoversToGreenAndStarts: after.length > 0 && after.at(-1).level === "green" && after.at(-1).availableStarts > 0,
    cardRanWithoutWorkers: result.card.status !== "failed" && result.card.replied,
  };
  result.ok = Object.values(result.checks).every(Boolean);
} catch (error) {
  result.error = redact(error.stack ?? error.message);
  result.gatewayTail = redact(lines.slice(-40).join("\n"));
} finally {
  if (gateway.exitCode === null) gateway.kill("SIGCONT");
  await workboard.close().catch(() => {});
  if (gateway.exitCode === null) {
    gateway.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => { gateway.kill("SIGKILL"); resolve(); }, 60_000);
      gateway.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
}
console.log(JSON.stringify(result, null, 2));
if (!result.ok) process.exitCode = 1;
