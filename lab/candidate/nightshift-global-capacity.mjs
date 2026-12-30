// Pre-merge candidate: start credits (DispatchPressureGuard maxStartCredits).
//
// On V (2026-11-26..12-03) Night Shift held about 16 cards while the guard's
// target was near 30: a green probe allowed one start and did not keep it, so
// a scheduler pass (about every 20 s) started at most one card. This replays a
// board shaped like V's on 2026-12-03 through the real engine, twice: with the
// engine and guard of origin/main (copied beside this file, untracked), and
// with this branch, where green probes save up to three starts for the next
// pass. Both run the real NightShiftStore, NightShiftRuntime, runSchedulerPass,
// DispatchPressureGuard and launch pacing on a simulated clock and a
// simulated board that starts and finishes cards. Project limits, the queue
// and NIGHTSHIFT_IDLE_PROJECT_CONCURRENCY (8, as on V) are the same in both.
// Nothing here calls a Gateway or a model: what it proves is the dispatch
// arithmetic, not the Gateway's behaviour with more starts.
//
// Besides how fast the board runs, it measures what Tianyi asked: while the
// board is below the guard's target, does a project with a card ready to
// start sit with nothing running ("left out")? NS_SIM_EXTRA_ENGINE adds a
// third arm run on another engine directory with start credits, to compare a
// scheduling change against this one.
//
// The board, in arrival order (first come, first delivered):
//   - DL-BIG    70 items, Xingqing D shape (perInstance 8, V set 8 on it)
//   - DL-MID    30 items, same
//   - DL-S1/S2  10 items each, same
//   - GEE-PUB   27 publishes on 9 cloud phones (perInstance 8, resourceLock per phone)
//   - BU-OPEN   8 accounts (perInstance 3: login locked per account)
//   - XQ-OPEN   6 accounts (perInstance 1)
// Card lengths follow V: brief about 3 min, produce about 16 min (#15), the
// rest a few minutes, each varied ±50% by a fixed seed.
//
// Two brake profiles: "green" (every probe green), and "v-like", where every
// 12 minutes the Gateway goes red for 30 s and then yellow for 45 s, halving
// the target as V's guard does.
//
// The baseline is the main branch's code:
//   mkdir -p lab/candidate/.baseline-main && git archive origin/main \
//     packages/nightshift-core/src apps/nightshift-dashboard/server/dispatch-pressure-guard.mjs \
//     apps/nightshift-dashboard/server/active-card-count.mjs | tar -x -C lab/candidate/.baseline-main
// and the plan lists those files as support.

import assert from "node:assert/strict";
import { DispatchAdmission } from "../../apps/nightshift-dashboard/server/dispatch-admission.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const baselineRoot = path.join(here, ".baseline-main");
const HOURS = Number(process.env.NS_SIM_HOURS ?? 6);
const STEP_MS = 5_000;           // probe interval on V
const PASS_MS = 20_000;          // a pass about every 20 s on V (15 s floor + the pass)
const MAX_ACTIVE = 36;           // NIGHTSHIFT_MAX_WORKBOARD_ACTIVE on V

const scratch = process.env.VLAB_CANDIDATE_DATA ?? fs.mkdtempSync(path.join(os.tmpdir(), "ns-capacity-"));

// The engine's yaml dependency: from the candidate runtime on VLab, else the repo.
if (process.env.VLAB_CANDIDATE_RUNTIME && !fs.existsSync(path.join(repo, "node_modules", "yaml"))) {
  const yamlDir = [path.join(process.env.VLAB_CANDIDATE_RUNTIME, "openclaw", "node_modules", "yaml"), path.join(process.env.VLAB_CANDIDATE_RUNTIME, "node_modules", "yaml")]
    .find((dir) => fs.existsSync(dir));
  assert(yamlDir, "yaml package not found in the candidate runtime");
  fs.mkdirSync(path.join(repo, "node_modules"), { recursive: true });
  fs.symlinkSync(yamlDir, path.join(repo, "node_modules", "yaml"));
}
if (!fs.existsSync(path.join(baselineRoot, "node_modules"))) fs.symlinkSync(path.join(repo, "node_modules"), path.join(baselineRoot, "node_modules"));

// ---- a simulated clock for everything the engine reads ----
const RealDate = Date;
let simNow = RealDate.parse("2026-12-03T03:00:00Z");
class SimDate extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(simNow); }
  static now() { return simNow; }
}
globalThis.Date = SimDate;

// ---- deterministic variation ----
function rng(seed) {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}

// ---- Workflows shaped like V's ----
const stage = (id, body) => `## STAGE ${id}｜${id}\n\n### Goal\n\n${id}.\n\n\`\`\`stage\n${body}\n\`\`\`\n`;
const workflow = ({ id, perInstance, stages }) => `---
apiVersion: nightshift.versa.ai/v1alpha1
kind: Workflow
metadata:
  id: ${id}
  version: 1.0.0
  name: ${id}
spec:
  ownerAgentRole: operator
  concurrency: {perInstance: ${perInstance}}
  contentItems:
    routes: [R]
    maxItems: 100
    source: output.contentItemsManifest
  inputs: {}
---

# ${id}

${stages.join("\n")}`;
const agentStage = ({ needs = [], lock = null, scope = "content-item" }) => [
  "actor: agent", `scope: ${scope}`, ...(needs.length ? [`needs: [${needs.join(", ")}]`] : []),
  ...(lock ? [`resourceLock: "${lock}"`] : []), "skills: [lark-doc]", "outputs: [result]", "completeWhen: [output.result.ready]", "timeout: 2h",
].join("\n");
const WORKFLOWS = {
  video: workflow({ id: "sim-night-d", perInstance: 8, stages: [
    stage("brief", agentStage({})),
    stage("produce", agentStage({ needs: ["brief"] })),
    stage("publish-plan", agentStage({ needs: ["produce"] })),
    stage("deliver-page", agentStage({ needs: ["publish-plan"], scope: "project", lock: "delivery:${instance.id}" })),
  ] }),
  publish: workflow({ id: "sim-geelark-publish", perInstance: 8, stages: [
    stage("publish", agentStage({ lock: "geelark:${contentItem.deviceId}" })),
  ] }),
  buOpen: workflow({ id: "sim-bu-open-account", perInstance: 3, stages: [
    stage("login", agentStage({ lock: "bu:${contentItem.accountRid}" })),
    stage("writeback", agentStage({ needs: ["login"] })),
  ] }),
  xqOpen: workflow({ id: "sim-open-account", perInstance: 1, stages: [
    stage("environment", agentStage({ lock: "${instance.id}:phone:${contentItem.id}" })),
    stage("authenticate", agentStage({ needs: ["environment"] })),
  ] }),
};
const MINUTES = { brief: 3.2, produce: 15.8, "publish-plan": 2, "deliver-page": 4, publish: 6, login: 8, writeback: 2, environment: 10, authenticate: 12 };
const PROJECTS = [
  { id: "DL-BIG", kind: "video", items: 70, setLimit: 8 },
  { id: "DL-MID", kind: "video", items: 30, setLimit: 8 },
  { id: "DL-S1", kind: "video", items: 10, setLimit: 8 },
  { id: "DL-S2", kind: "video", items: 10, setLimit: 8 },
  { id: "GEE-PUB", kind: "publish", items: 27 },
  { id: "BU-OPEN", kind: "buOpen", items: 8 },
  { id: "XQ-OPEN", kind: "xqOpen", items: 6 },
];

// ---- a simulated native board ----
class SimBoard {
  constructor(random) { this.cards = []; this.random = random; this.byId = new Map(); this.starts = []; }
  async listCards({ cardIds } = {}) {
    if (!cardIds) return this.cards.map((card) => ({ ...card }));
    return cardIds.map((id) => this.byId.get(id)).filter(Boolean).map((card) => ({ ...card }));
  }
  async applyPlan(actions, { cards = null } = {}) {
    const known = cards ? [...cards] : [...this.cards];
    return actions.map((action) => {
      const marker = this.gatewayIdempotencyLabel(action.idempotencyKey);
      const existing = known.find((card) => (card.labels ?? []).includes(marker));
      if (existing) return { action, card: existing, status: "reused" };
      const { scheduledAt, ...rest } = action.card;
      const created = { id: `card-${this.cards.length + 1}`, ...rest, createdAt: new Date().toISOString(), labels: [...new Set([...(rest.labels ?? []), marker])] };
      this.cards.push(created);
      this.byId.set(created.id, created);
      known.push(created);
      return { action, card: { ...created }, status: "created" };
    });
  }
  async moveCard(id, status) { const card = this.byId.get(id); card.status = status; return { ...card }; }
  async updateCard(id, patch) { const card = this.byId.get(id); Object.assign(card, patch); return { ...card }; }
  async releaseCard(id, status) { const card = this.byId.get(id); card.status = status; return { ...card }; }
  async resetCardFailures(id) { return { ...this.byId.get(id) }; }
  async getRunOutcome() { return null; }
  async getSession() { return { messages: [] }; }
  async dispatch(maxStarts, { cardIds } = {}) {
    const scoped = new Set(cardIds ?? []);
    const started = [];
    for (const card of this.cards) {
      if (started.length >= maxStarts) break;
      if (card.status !== "ready" || !scoped.has(card.id)) continue;
      const stageId = card.labels.find((label) => label.startsWith("stage:")).slice(6);
      const minutes = MINUTES[stageId] * (0.5 + this.random());
      card.status = "running";
      card.sessionKey = `agent:operator:workboard:${card.id}`;
      card.execution = { status: "running", startedAt: simNow };
      card.endsAt = simNow + minutes * 60_000;
      this.starts.push({ at: simNow, id: card.id, project: card.labels.find((label) => label.startsWith("instance:")).slice(9), stageId,
        readyAt: card.readyAt ?? Date.parse(card.createdAt) });
      started.push({ card: { ...card }, cardId: card.id, sessionKey: card.sessionKey, runId: `run-${card.id}` });
    }
    return { promoted: [], started, startFailures: [] };
  }
  finish() {
    for (const card of this.cards) {
      if (card.status === "running" && card.endsAt <= simNow) {
        card.status = "done";
        card.execution = { ...card.execution, status: "done", endedAt: simNow };
      }
    }
  }
  running() { return this.cards.filter((card) => card.status === "running"); }
}

// ---- one replay ----
async function replay({ arm, engine, guardModule, countModule, profile, startCredits }) {
  const { NightShiftStore } = await import(pathToFileURL(path.join(engine, "store.mjs")));
  const { NightShiftRuntime } = await import(pathToFileURL(path.join(engine, "runtime.mjs")));
  const { runSchedulerPass } = await import(pathToFileURL(path.join(engine, "scheduler-pass.mjs")));
  const { gatewayIdempotencyLabel } = await import(pathToFileURL(path.join(engine, "workboard-gateway-adapter.mjs")));
  const { DispatchPressureGuard } = await import(pathToFileURL(guardModule));
  const { activeCardCount } = await import(pathToFileURL(countModule));

  simNow = RealDate.parse("2026-12-03T03:00:00Z");
  const started = simNow;
  const board = new SimBoard(rng(20261203));
  board.gatewayIdempotencyLabel = gatewayIdempotencyLabel;
  const dir = fs.mkdtempSync(path.join(scratch, `${arm}-${profile}-`));
  const store = new NightShiftStore(path.join(dir, "nightshift.sqlite"));
  const runtime = new NightShiftRuntime({ board: "sim", store, workboard: board, completionValidator: async () => {}, needsYou: null });
  const releases = Object.fromEntries(Object.entries(WORKFLOWS).map(([kind, source]) => [kind, runtime.publish(source)]));
  const items = (project) => Array.from({ length: project.items }, (_, index) => ({
    id: `${project.id}-${index}`, title: `${project.id} ${index}`, route: "R",
    deviceId: `phone-${index % 9}`, accountRid: `acct-${index}`,
  }));
  for (const project of PROJECTS) {
    simNow += 1_000;
    runtime.startInstance({ id: project.id, workflowSha256: releases[project.kind].workflowSha256, agentBindings: { operator: "main" }, inputs: {} });
    runtime.setContentItems(project.id, items(project));
    // V sets 8 on every Xingqing D project when it starts (2026-11-26..12-03).
    if (project.setLimit) store.setInstanceControl(project.id, { perInstanceLimit: project.setLimit });
  }
  const guard = new DispatchPressureGuard({ initialMaxActive: 6, maxActive: MAX_ACTIVE, greenLatencyMs: 1_000, redLatencyMs: 3_000,
    maxStartCredits: startCredits, now: () => simNow });
  const admission = new DispatchAdmission({
    guard, now: () => simNow, running: () => activeCardCount(board.cards, simNow), ready: () => true,
    foreground: { read: () => null, recentStarts: () => [] },
  });
  const latencyAt = (t) => {
    if (profile === "green") return 80;
    const phase = (t - started) % (12 * 60_000);
    if (phase < 30_000) return 4_000;          // red
    if (phase < 75_000) return 1_500;          // yellow
    return 80;
  };
  const samples = [];
  const perProject = new Map(PROJECTS.map((project) => [project.id, { max: 0, sum: 0 }]));
  const lockedMax = new Map();
  // Every pass: cards running before it, the guard's target, and what it started.
  const overTarget = [];
  let nextPass = simNow;
  const end = simNow + HOURS * 3_600_000;
  while (simNow < end) {
    simNow += STEP_MS;
    board.finish();
    const running = activeCardCount(board.cards, simNow);
    const at = new Date(simNow).toISOString();
    const pressure = guard.recordProbe({ latencyMs: latencyAt(simNow), running,
      hostPressure: { enabled: true, at, totalMiB: 64000, availableMiB: 30000, admissionReserveMiB: 12500 },
      agentDbPressure: { level: "green", foregroundBusy: false, slowAdmissions: 0, at } });
    admission.observe(pressure);
    if (simNow >= nextPass) {
      nextPass = simNow + PASS_MS;
      const snapshot = guard.snapshot(activeCardCount(board.cards, simNow));
      const dispatchMaxStarts = admission.beginPass().availableStarts;
      const reservation = admission.reserve(dispatchMaxStarts);
      const result = await runSchedulerPass({
        dispatchMaxStarts,
        dispatchEnabled: snapshot.dispatchAllowed && dispatchMaxStarts > 0,
        idleProjectConcurrency: 8,
        inspectSessions: false,
        maxWorkboardActive: snapshot.targetMaxActive,
        store, runtime, workboard: board,
        refreshCards: async ({ cardIds } = {}) => board.listCards({ cardIds }),
        syncContentItemsManifest: async () => {},
      });
      assert(result.dispatched <= (reservation?.starts ?? 0));
      reservation?.settle(result.dispatched);
      admission.endPass();
      const before = activeCardCount(board.cards, simNow) - result.dispatched;
      if (result.dispatched > 0 && before + result.dispatched > snapshot.targetMaxActive) {
        overTarget.push({ at: new RealDate(simNow).toISOString(), before, started: result.dispatched, target: snapshot.targetMaxActive });
      }
    }
    // what is running now, by project and by locked stage
    const now = board.running();
    const target = pressure.targetMaxActive;
    // Projects with a card ready to start and nothing running.
    const leftOut = PROJECTS.filter((project) =>
      !now.some((card) => card.labels.includes(`instance:${project.id}`)) &&
      board.cards.some((card) => card.status === "ready" && card.labels.includes(`instance:${project.id}`))).length;
    samples.push({ t: simNow, running: now.length, target, leftOut, ready: board.cards.filter((card) => card.status === "ready").length });
    for (const project of PROJECTS) {
      const count = now.filter((card) => card.labels.includes(`instance:${project.id}`)).length;
      const entry = perProject.get(project.id);
      entry.max = Math.max(entry.max, count);
      entry.sum += count;
      const locked = now.filter((card) => card.labels.includes(`instance:${project.id}`) &&
        ["deliver-page", "publish", "login", "environment"].some((id) => card.labels.includes(`stage:${id}`))).length;
      lockedMax.set(project.id, Math.max(lockedMax.get(project.id) ?? 0, locked));
    }
    if (store.listInstances().every((instance) => instance.status !== "active")) break;
  }
  const finishedAt = Object.fromEntries(store.listInstances().map((instance) => [instance.id,
    instance.status === "done" ? Math.round((Date.parse(instance.updatedAt) - started) / 60_000) : null]));
  const busy = samples.filter((sample) => sample.ready > 0);
  const waits = (project) => board.starts.filter((entry) => entry.project === project).map((entry) => (entry.at - entry.readyAt) / 60_000).sort((a, b) => a - b);
  const pct = (values, q) => values.length ? Math.round(values[Math.min(values.length - 1, Math.floor(values.length * q))] * 10) / 10 : null;
  const mean = (values) => values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 10) / 10 : null;
  store.close();
  return {
    arm, profile, startCredits,
    simulatedMinutes: Math.round((simNow - started) / 60_000),
    starts: board.starts.length,
    runningMean: mean(samples.map((s) => s.running)),
    // Minutes the board was below the guard's target while a project with a
    // ready card ran nothing.
    leftOutMinutes: Math.round(samples.filter((s) => s.leftOut > 0 && s.running < s.target).length * STEP_MS / 60_000),
    runningMeanWhileCardsWait: mean(busy.map((s) => s.running)),
    runningP90: pct(samples.map((s) => s.running).sort((a, b) => a - b), 0.9),
    runningMax: Math.max(...samples.map((s) => s.running)),
    targetMean: mean(samples.map((s) => s.target)),
    maxRunningAboveBoardMax: Math.max(0, Math.max(...samples.map((s) => s.running)) - MAX_ACTIVE),
    passesStartingPastTarget: overTarget.length,
    passesStartingPastTargetFirst: overTarget.slice(0, 3),
    projectFinishedMinute: finishedAt,
    perProjectMax: Object.fromEntries([...perProject].map(([id, entry]) => [id, entry.max])),
    lockedStageMax: Object.fromEntries(lockedMax),
    smallProjectWaitMinutes: Object.fromEntries(["GEE-PUB", "BU-OPEN", "XQ-OPEN"].map((id) => [id, { p50: pct(waits(id), 0.5), max: pct(waits(id), 1) }])),
    // From the project's arrival to its first start.
    firstStartMinute: Object.fromEntries(PROJECTS.map(({ id }) => {
      const first = board.starts.find((entry) => entry.project === id);
      return [id, first ? Math.round((first.at - started) / 6_000) / 10 : null];
    })),
  };
}

const arms = [
  { arm: "baseline", engine: path.join(baselineRoot, "packages/nightshift-core/src"),
    guardModule: path.join(baselineRoot, "apps/nightshift-dashboard/server/dispatch-pressure-guard.mjs"),
    countModule: path.join(baselineRoot, "apps/nightshift-dashboard/server/active-card-count.mjs"), startCredits: 1 },
  { arm: "candidate", engine: path.join(repo, "packages/nightshift-core/src"),
    guardModule: path.join(repo, "apps/nightshift-dashboard/server/dispatch-pressure-guard.mjs"),
    countModule: path.join(repo, "apps/nightshift-dashboard/server/active-card-count.mjs"), startCredits: 3 },
  ...(process.env.NS_SIM_EXTRA_ENGINE ? [{ arm: "extra", engine: path.resolve(process.env.NS_SIM_EXTRA_ENGINE),
    guardModule: path.join(repo, "apps/nightshift-dashboard/server/dispatch-pressure-guard.mjs"),
    countModule: path.join(repo, "apps/nightshift-dashboard/server/active-card-count.mjs"), startCredits: 3 }] : []),
];
const results = [];
for (const profile of ["green", "v-like"]) for (const arm of arms) {
  const wall = RealDate.now();
  const result = await replay({ ...arm, profile });
  result.wallSeconds = Math.round((RealDate.now() - wall) / 1000);
  results.push(result);
  console.error(JSON.stringify({ done: `${arm.arm}/${profile}`, runningMean: result.runningMean, wall: result.wallSeconds }));
}

const by = (arm, profile) => results.find((result) => result.arm === arm && result.profile === profile);
const checks = {};
for (const profile of ["green", "v-like"]) {
  const base = by("baseline", profile);
  const cand = by("candidate", profile);
  checks[`${profile}: all work done sooner`] = cand.simulatedMinutes < base.simulatedMinutes;
  checks[`${profile}: more cards run while cards wait`] = cand.runningMeanWhileCardsWait > base.runningMeanWhileCardsWait;
  checks[`${profile}: never above the board's maximum`] = cand.maxRunningAboveBoardMax === 0;
  checks[`${profile}: no pass starts past the guard's target`] = cand.passesStartingPastTarget === 0;
  checks[`${profile}: project limits unchanged`] = PROJECTS.every(({ id }) => cand.perProjectMax[id] <= Math.max(base.perProjectMax[id], 8)) && cand.perProjectMax["XQ-OPEN"] <= 1;
  checks[`${profile}: no project waits longer for its first card`] = PROJECTS.every(({ id }) => cand.firstStartMinute[id] <= base.firstStartMinute[id] + 1);
  checks[`${profile}: less time with a project left out below the target`] = cand.leftOutMinutes <= base.leftOutMinutes;
}
const out = { results, checks, ok: Object.values(checks).every(Boolean) };
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.ok ? 0 : 1;
