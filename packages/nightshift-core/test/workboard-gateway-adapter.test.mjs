import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkboardGatewayAdapter } from "../src/index.mjs";

test("creates and reuses native cards through Gateway RPC", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-gateway-"));
  const configPath = join(dir, "openclaw.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "test-token" } } }));
  const calls = [];
  let cards = [];
  const runner = async (_command, args, env) => {
    calls.push({ args, env });
    const method = args[2];
    const params = JSON.parse(args[args.indexOf("--params") + 1]);
    if (method === "workboard.cards.list") return JSON.stringify({ cards });
    if (method === "workboard.cards.create") {
      const card = { id: "card-1", ...params };
      cards = [card];
      return JSON.stringify({ card });
    }
    if (method === "sessions.get") {
      return JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "text", text: params.key }] }] });
    }
    if (method === "tasks.list") {
      return JSON.stringify({ tasks: [
        { runId: "workboard:card-1:2", status: "completed", childSessionKey: params.sessionKey },
        { runId: "workboard:card-1:1", status: "failed", error: "Agent run failed", endedAt: 1790668529796 },
      ] });
    }
    if (method === "skills.status") {
      return JSON.stringify({ agentId: params.agentId, skills: [{ name: "night-shift-operator", eligible: true }] });
    }
    throw new Error(`unexpected ${method}`);
  };
  const adapter = new WorkboardGatewayAdapter({
    board: "nightshift-lab",
    configPath,
    gatewayUrl: "ws://127.0.0.1:23793",
    runner,
  });
  const action = {
    type: "create_workboard_card",
    instanceId: "NS-1",
    stageId: "plan",
    idempotencyKey: "stable-key",
    card: {
      title: "Plan",
      status: "todo",
      assignedAgent: "main",
      labels: ["instance:NS-1"],
      automation: { workflowId: "xingqing", maxAttempts: 2, maxRuntimeSeconds: 14_400 },
    },
  };
  const first = await adapter.applyAction(action);
  const second = await adapter.applyAction(action);
  assert.equal(first.status, "created");
  assert.equal(second.status, "reused");
  assert.equal(first.card.metadata.automation.boardId, "nightshift-lab");
  assert.match(first.card.metadata.automation.idempotencyKey, /^nightshift:[a-f0-9]{64}$/);
  assert.ok(first.card.metadata.automation.idempotencyKey.length <= 160);
  assert.equal(first.card.metadata.automation.nightshiftActionKey, undefined);
  assert.equal(first.card.maxRetries, 2);
  assert.equal(first.card.maxRuntimeSeconds, 14_400);
  assert.ok(calls.every(({ args }) => !args.includes("--token")));
  assert.ok(calls.every(({ args }) => !args.join(" ").includes("test-token")));
  assert.ok(calls.every(({ env }) => env.OPENCLAW_GATEWAY_TOKEN === "test-token"));
  assert.ok(calls.every(({ env }) => env.OPENCLAW_GATEWAY_URL === "ws://127.0.0.1:23793"));
  const session = await adapter.getSession("agent:main:subagent:workboard-card-1", { limit: 25 });
  assert.equal(session.messages[0].content[0].text, "agent:main:subagent:workboard-card-1");
  const sessionCall = calls.find(({ args }) => args[2] === "sessions.get");
  assert.deepEqual(JSON.parse(sessionCall.args[sessionCall.args.indexOf("--params") + 1]), {
    key: "agent:main:subagent:workboard-card-1",
    limit: 25,
  });
  const outcome = await adapter.getRunOutcome({ sessionKey: "agent:main:subagent:workboard-card-1", runId: "workboard:card-1:1" });
  assert.deepEqual(outcome, { status: "failed", error: "Agent run failed", endedAt: 1790668529796, startedAt: null, updatedAt: null });
  const tasksCall = calls.find(({ args }) => args[2] === "tasks.list");
  assert.deepEqual(JSON.parse(tasksCall.args[tasksCall.args.indexOf("--params") + 1]), {
    sessionKey: "agent:main:subagent:workboard-card-1",
    limit: 20,
  });
  assert.equal(await adapter.getRunOutcome({ sessionKey: "agent:main:subagent:workboard-card-1", runId: "workboard:card-1:9" }), null);
  const skills = await adapter.getSkillsStatus("main");
  assert.equal(skills.skills[0].name, "night-shift-operator");
  const skillsCall = calls.find(({ args }) => args[2] === "skills.status");
  assert.deepEqual(JSON.parse(skillsCall.args[skillsCall.args.indexOf("--params") + 1]), { agentId: "main" });

});

test("uses one persistent Gateway transport and forwards native Workboard changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-persistent-gateway-"));
  const configPath = join(dir, "openclaw.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "test-token" } } }));
  const requests = [];
  let eventListener;
  let created = 0;
  const rpcClient = {
    connected: true,
    async close() {},
    async ensureConnected() {},
    onEvent(listener) { eventListener = listener; return () => {}; },
    async request(method, params) {
      requests.push({ method, params });
      return { cards: [] };
    },
  };
  const adapter = new WorkboardGatewayAdapter({
    board: "nightshift-lab",
    configPath,
    entry: "/opt/openclaw/dist/index.js",
    gatewayUrl: "ws://127.0.0.1:23793",
    rpcClientFactory: () => { created += 1; return rpcClient; },
  });
  const changes = [];
  adapter.onChange((change) => changes.push(change));

  await Promise.all([adapter.connect(), adapter.listCards(), adapter.listCards()]);
  eventListener({ event: "plugin.workboard.changed", payload: { revision: 7 } });

  assert.equal(created, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(changes, [{ revision: 7 }]);
  assert.equal(adapter.connected, true);

  const lifecycle = [];
  adapter.onGatewayLifecycle((event) => lifecycle.push(event));
  eventListener({ event: "gateway.suspension", payload: { phase: "suspending" } });
  eventListener({ event: "shutdown", payload: { reason: "gateway restarting", restartExpectedMs: 1500 } });
  eventListener({ event: "nightshift.gateway.disconnected", payload: { bootId: "boot-a" } });
  eventListener({ event: "nightshift.gateway.connected", payload: { bootId: "boot-b", reconnected: true } });
  eventListener({ event: "plugin.workboard.changed", payload: { revision: 8 } });
  assert.deepEqual(lifecycle, [
    { type: "suspended", phase: "suspending" },
    { type: "shutdown", reason: "gateway restarting", restartExpectedMs: 1500 },
    { type: "disconnected" },
    { type: "connected", bootId: "boot-b" },
  ]);
  await adapter.close();
});

test("creates cards with native board, parent dependency and suggested Skills", async () => {
  const calls = [];
  const adapter = new WorkboardGatewayAdapter();
  adapter.call = async (method, params) => {
    calls.push({ method, params });
    if (method === "workboard.cards.list") return { cards: [] };
    return { card: { id: "child", ...params } };
  };

  await adapter.applyAction({
    type: "create_workboard_card",
    instanceId: "NS-1",
    stageId: "produce",
    idempotencyKey: "child-action",
    card: {
      title: "Produce",
      status: "ready",
      assignedAgent: "makaron",
      labels: ["instance:NS-1"],
      parents: ["parent-card"],
      automation: { skills: ["makaron", "ecommerce-video"] },
    },
  });

  const create = calls.find((entry) => entry.method === "workboard.cards.create");
  assert.equal(create.params.boardId, "nightshift");
  assert.deepEqual(create.params.parents, ["parent-card"]);
  assert.deepEqual(create.params.skills, ["makaron", "ecommerce-video"]);
});

test("dispatches only explicit card IDs through one scoped native Workboard dispatch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-gateway-dispatch-"));
  const configPath = join(dir, "openclaw.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "test-token" } } }));
  const calls = [];
  const adapter = new WorkboardGatewayAdapter({
    board: "nightshift-lab",
    configPath,
    gatewayUrl: "ws://127.0.0.1:23793",
    runner: async (_command, args) => {
      calls.push(args);
      return JSON.stringify({ started: [{ cardId: "card-1", sessionKey: "native-session", runId: "native-run" }], startFailures: [] });
    },
  });

  const dispatch = await adapter.dispatch(4, { cardIds: ["card-1", "card-1", "  "] });

  assert.deepEqual(dispatch.started.map((entry) => entry.cardId), ["card-1"]);
  assert.equal(calls[0][2], "workboard.cards.dispatchWithOptions");
  assert.deepEqual(JSON.parse(calls[0][calls[0].indexOf("--params") + 1]), {
    boardId: "nightshift-lab",
    cardIds: ["card-1"],
    maxStarts: 1,
  });
  const callCount = calls.length;
  await assert.rejects(
    () => adapter.dispatch(1),
    /requires an explicit non-empty card scope/,
  );
  assert.equal(calls.length, callCount);
});

test("reopens retry cards by releasing the stale claim in one native mutation", async () => {
  const calls = [];
  const adapter = new WorkboardGatewayAdapter();
  adapter.call = async (method, params) => {
    calls.push({ method, params });
    return { card: { id: params.id, status: params.status, metadata: {} } };
  };

  const card = await adapter.releaseCard("card-1", "ready");

  assert.equal(card.status, "ready");
  assert.deepEqual(calls, [{
    method: "workboard.cards.release",
    params: { id: "card-1", status: "ready" },
  }]);
});

test("resets a retried card's native failure budget through reassign", async () => {
  const calls = [];
  const adapter = new WorkboardGatewayAdapter();
  adapter.invoke = async (method, params) => {
    calls.push({ method, params });
    return { card: { id: params.id, status: "blocked", metadata: {} } };
  };

  const card = await adapter.resetCardFailures("card-1", "Night Shift retry by operator");

  assert.equal(card.id, "card-1");
  // No agentId or status: reassign keeps both and only zeroes failureCount.
  assert.deepEqual(calls, [{
    method: "workboard.cards.reassign",
    params: { id: "card-1", resetFailures: true, reason: "Night Shift retry by operator" },
  }]);

  adapter.invoke = async () => { throw new Error("gateway closed"); };
  adapter.needsFullSnapshot = false;
  await assert.rejects(() => adapter.resetCardFailures("card-1"), /gateway closed/);
  assert.equal(adapter.needsFullSnapshot, true, "a failed reassign is a mutation and must trigger recovery");
});

test("one scoped dispatch failure is not retried ambiguously", async () => {
  const adapter = new WorkboardGatewayAdapter({ startIntervalMs: 0 });
  const calls = [];
  adapter.call = async (method, params) => {
    calls.push({ method, params });
    throw new Error("reply lost");
  };
  await assert.rejects(() => adapter.dispatch(3, { cardIds: ["first", "second", "third", "fourth"] }), /reply lost/);
  assert.equal(calls.length, 1);
});

test("defers without sleeping after three starts in a fifteen-second window", async () => {
  let now = 1_000;
  const starts = [];
  const adapter = new WorkboardGatewayAdapter({
    now: () => now,
    startBurst: 3,
    startIntervalMs: 15_000,
  });
  adapter.call = async (_method, params) => {
    const selected = params.cardIds.slice(0, params.maxStarts);
    starts.push({ cardIds: selected, at: now });
    return { started: selected.map((id) => ({ cardId: id, sessionKey: `session:${id}`, runId: `run:${id}` })), startFailures: [] };
  };

  const firstProject = await adapter.dispatch(2, { cardIds: ["first", "second"] });
  const secondProject = await adapter.dispatch(3, { cardIds: ["third", "fourth", "fifth"] });
  const deferred = await adapter.dispatch(1, { cardIds: ["sixth"] });

  assert.equal(firstProject.started.length + secondProject.started.length, 3);
  assert.deepEqual(starts, [
    { cardIds: ["first", "second"], at: 1_000 },
    { cardIds: ["third"], at: 1_000 },
  ]);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.retryAfterMs, 15_000);
  now += 15_000;
  const resumed = await adapter.dispatch(2, { cardIds: ["fourth", "fifth"] });
  assert.equal(resumed.started.length, 2);
});

test("measures the Gateway's main loop with an in-memory read, without the Worker pool", async () => {
  let now = 1_000;
  const adapter = new WorkboardGatewayAdapter({ now: () => now });
  const calls = [];
  adapter.call = async (method, params) => {
    calls.push({ method, params });
    now += 75;
    return null;
  };
  assert.deepEqual(await adapter.probeGatewayCapacity(), { latencyMs: 75 });
  assert.deepEqual(calls, [{ method: "last-heartbeat", params: {} }]);
  // A Gateway that does not answer is an error the guard reads as red.
  adapter.call = async () => { throw new Error("gateway request timeout for last-heartbeat"); };
  await assert.rejects(adapter.probeGatewayCapacity(), /timeout/);
});

test("9.1 JSON errors on stdout become actionable summaries without exposing the Gateway token", async () => {
  const { gatewayRpcFailureDetail } = await import("../src/workboard-gateway-adapter.mjs");
  assert.equal(gatewayRpcFailureDetail({ stdout: JSON.stringify({ ok: false, error: { message: 'unknown agent id "main"' } }), stderr: "" }), 'unknown agent id "main"');
  assert.equal(gatewayRpcFailureDetail({ stderr: "token secret-value rejected" }, "secret-value"), "token [redacted] rejected");
  assert.equal(gatewayRpcFailureDetail({ stdout: JSON.stringify({ ok: true, secret: "must not expose" }) }), "");
});


test("an ambiguous create reconciles the board before scoped planning resumes", async () => {
  const dir=await mkdtemp(join(tmpdir(), "nightshift-ambiguous-"));
  const configPath=join(dir,"config.json");await writeFile(configPath,JSON.stringify({gateway:{auth:{token:"fixture"}}}));
  const calls=[];
  const adapter=new WorkboardGatewayAdapter({configPath,entry:"/fixture/index.js",gatewayUrl:"ws://localhost:1",rpcClientFactory:()=>({
    onEvent(){return ()=>{};},
    async request(method,params){calls.push({method,params});if(method==='workboard.cards.create')throw Error('socket closed after commit');return {cards:[{id:'orphan-after-commit'}]};}
  })});
  await assert.rejects(adapter.call('workboard.cards.create',{}),/socket closed/);
  assert.deepEqual(await adapter.listCards({cardIds:[]}),[{id:'orphan-after-commit'}]);
  assert.equal(calls.at(-1).params.cardIds,undefined);
  await adapter.listCards({cardIds:['known']});
  assert.deepEqual(calls.at(-1).params.cardIds,['known']);
});


// On V at 03:00 on 2026-09-17 a cards.list timeout put the adapter into
// recovery, and the next read scanned all 2,386 cards on a Gateway that was
// already stalling. Recovery must widen to the projects the service can act
// on, not to the whole board.
test("recovery after a failed mutation re-reads visible projects, not the whole board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-recovery-"));
  const configPath = join(dir, "openclaw.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "test-token" } } }));
  const listParams = [];
  let failMove = true;
  const runner = async (_command, args) => {
    const method = args[2];
    const params = JSON.parse(args[args.indexOf("--params") + 1]);
    if (method === "workboard.cards.list") {
      listParams.push(params.cardIds ?? null);
      return JSON.stringify({ cards: [] });
    }
    if (method === "workboard.cards.move") {
      if (failMove) throw new Error("gateway request timeout for workboard.cards.move");
      return JSON.stringify({ card: { id: params.cardId } });
    }
    throw new Error(`unexpected ${method}`);
  };
  const options = { board: "nightshift-lab", configPath, gatewayUrl: "ws://127.0.0.1:23793", runner };

  const adapter = new WorkboardGatewayAdapter({ ...options, recoveryCardIds: () => ["visible-1", "visible-2"] });
  await adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(listParams.at(-1), ["scoped-1"], "an ordinary read stays scoped");
  await assert.rejects(adapter.moveCard("scoped-1", "blocked"), /timeout/);
  await adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(listParams.at(-1), ["scoped-1", "visible-1", "visible-2"], "recovery widens to visible projects");
  await adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(listParams.at(-1), ["scoped-1"], "recovery is consumed by one read");

  // Without a recovery scope the old whole-board behaviour is preserved.
  const bare = new WorkboardGatewayAdapter(options);
  await assert.rejects(bare.moveCard("scoped-1", "blocked"), /timeout/);
  await bare.listCards({ cardIds: ["scoped-1"] });
  assert.equal(listParams.at(-1), null, "no recovery scope still falls back to the whole board");
});

test("a large scoped read goes out in bounded requests, never one oversized frame", async () => {
  // V, 2026-09-24: the startup scope was 1,890 cards and its single response
  // outgrew the Gateway client's 25 MiB frame; every pass failed with 1006.
  const requested = [];
  let failAt = null;
  const adapter = new WorkboardGatewayAdapter({
    recoveryCardIds: () => Array.from({ length: 1_890 }, (_, index) => `visible-${index}`),
    readChunkSize: 200,
    readPauseMs: 0,
  });
  adapter.call = async (method, params) => {
    assert.equal(method, "workboard.cards.list");
    assert.ok(params.cardIds.length <= 200, `request of ${params.cardIds.length} cards`);
    requested.push(params.cardIds);
    if (failAt !== null && requested.length === failAt) throw new Error("gateway closed (1006)");
    return { cards: params.cardIds.map((id) => ({ id })) };
  };

  adapter.needsFullSnapshot = true;
  const cards = await adapter.listCards({ cardIds: ["scoped-1"] });
  assert.equal(requested.length, 10);
  assert.equal(cards.length, 1_891);
  assert.deepEqual(cards.slice(0, 2).map((card) => card.id), ["scoped-1", "visible-0"]);
  assert.equal(cards.at(-1).id, "visible-1889");
  assert.equal(adapter.needsFullSnapshot, false);

  // A read that fails partway leaves recovery pending for the next pass.
  requested.length = 0;
  failAt = 3;
  adapter.needsFullSnapshot = true;
  await assert.rejects(adapter.listCards(), /1006/);
  assert.equal(adapter.needsFullSnapshot, true);

  // A small scope is still exactly one request.
  requested.length = 0;
  failAt = null;
  adapter.needsFullSnapshot = false;
  await adapter.listCards({ cardIds: ["a", "b"] });
  assert.deepEqual(requested, [["a", "b"]]);
});

// V, 2026-11-29 11:44: after the Gateway restart Night Shift re-read every card
// of every unarchived project, about 30,000, in 153 back-to-back cards.list
// requests (34.8 s of the Gateway's main thread) while group messages waited
// two minutes to reach the model.
async function reconnectFixture({ delayMs = 60_000, pauseMs = 250 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-reconnect-"));
  const configPath = join(dir, "openclaw.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "test-token" } } }));
  let eventListener;
  let clock = 1_000_000;
  const requests = [];
  const sleeps = [];
  const scopes = [];
  const adapter = new WorkboardGatewayAdapter({
    configPath,
    gatewayUrl: "ws://127.0.0.1:23793",
    now: () => clock,
    readChunkSize: 2,
    readPauseMs: pauseMs,
    reconnectRecoveryDelayMs: delayMs,
    sleep: async (ms) => { sleeps.push({ ms, afterRequests: requests.length }); },
    recoveryCardIds: ({ scope } = {}) => {
      scopes.push(scope);
      return scope === "changed" ? ["changing-1", "changing-2", "changing-3"]
        : ["changing-1", "changing-2", "changing-3", "done-1", "done-2", "done-3", "done-4"];
    },
    rpcClientFactory: () => ({
      connected: true,
      async close() {},
      async ensureConnected() {},
      onEvent(listener) { eventListener = listener; return () => {}; },
      async request(method, params) {
        requests.push({ method, cardIds: params.cardIds ?? null });
        return { cards: (params.cardIds ?? []).map((id) => ({ id })) };
      },
    }),
  });
  return {
    adapter, requests, sleeps, scopes,
    emit: (event) => eventListener(event),
    advance: (ms) => { clock += ms; },
  };
}

test("after a reconnect, recovery waits out the settle and reads only cards that can have moved", async () => {
  const f = await reconnectFixture();
  await f.adapter.connect();
  f.emit({ event: "nightshift.gateway.reconnected", payload: { bootId: "boot-b" } });
  assert.equal(f.adapter.needsFullSnapshot, true);
  assert.equal(f.adapter.recovery.scope, "changed");

  // Inside the settle window a caller reads its own cards and nothing more.
  await f.adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(f.requests.map((r) => r.cardIds), [["scoped-1"]]);
  assert.deepEqual(f.scopes, [], "the recovery scope is not even computed before the settle");
  assert.equal(f.adapter.needsFullSnapshot, true, "recovery stays pending through the settle");

  f.advance(60_000);
  f.requests.length = 0;
  const cards = await f.adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(f.scopes, ["changed"]);
  assert.deepEqual(cards.map((card) => card.id), ["scoped-1", "changing-1", "changing-2", "changing-3"]);
  assert.ok(!f.requests.flatMap((r) => r.cardIds).some((id) => id.startsWith("done-")), "settled cards are not re-read");
  assert.equal(f.adapter.needsFullSnapshot, false, "one read serves the recovery");

  f.requests.length = 0;
  await f.adapter.listCards({ cardIds: ["scoped-1"] });
  assert.deepEqual(f.requests.map((r) => r.cardIds), [["scoped-1"]]);
});

test("start-up recovery still reads every card of the unarchived projects", async () => {
  const f = await reconnectFixture();
  f.adapter.needsFullSnapshot = true;
  const cards = await f.adapter.listCards({ cardIds: [] });
  assert.deepEqual(f.scopes, ["full"]);
  assert.equal(cards.length, 7);
  // A reconnect while the full read is pending does not narrow it.
  f.adapter.needsFullSnapshot = true;
  f.adapter.requestRecovery("changed", { delayMs: 60_000 });
  assert.equal(f.adapter.recovery.scope, "full");
  assert.equal(f.adapter.recovery.notBefore, 1_000_000, "the earlier request keeps its time");
});

test("a chunked read pauses between requests, and a single request never waits", async () => {
  const f = await reconnectFixture({ pauseMs: 300 });
  f.adapter.needsFullSnapshot = true;
  await f.adapter.listCards();
  // 7 cards in chunks of 2: 4 requests, a pause before each but the first.
  assert.equal(f.requests.length, 4);
  assert.deepEqual(f.sleeps, [{ ms: 300, afterRequests: 1 }, { ms: 300, afterRequests: 2 }, { ms: 300, afterRequests: 3 }]);

  f.sleeps.length = 0;
  await f.adapter.listCards({ cardIds: ["a", "b"] });
  assert.deepEqual(f.sleeps, []);

  const none = await reconnectFixture({ pauseMs: 0 });
  none.adapter.needsFullSnapshot = true;
  await none.adapter.listCards();
  assert.deepEqual(none.sleeps, [], "a pause of 0 turns pacing off");
  assert.throws(() => new WorkboardGatewayAdapter({ readPauseMs: -1 }), /readPauseMs/);
  assert.throws(() => new WorkboardGatewayAdapter({ reconnectRecoveryDelayMs: 700_000 }), /reconnectRecoveryDelayMs/);
});

test("a failed mutation recovers at once, with the card it touched even if that card looked settled", async () => {
  const f = await reconnectFixture();
  await f.adapter.connect();
  f.adapter.rpcClient.request = async (method, params) => {
    if (method === "workboard.cards.move") throw new Error("gateway request timeout for workboard.cards.move");
    f.requests.push({ method, cardIds: params.cardIds ?? null });
    return { cards: (params.cardIds ?? []).map((id) => ({ id })) };
  };
  await assert.rejects(f.adapter.moveCard("done-2", "ready"), /timeout/);
  assert.deepEqual(f.adapter.recovery, { scope: "changed", notBefore: 1_000_000, cardIds: ["done-2"] });
  const cards = await f.adapter.listCards({ cardIds: [] });
  assert.deepEqual(f.scopes, ["changed"]);
  assert.deepEqual(cards.map((card) => card.id), ["done-2", "changing-1", "changing-2", "changing-3"]);
  assert.equal(f.adapter.needsFullSnapshot, false);

  // A failed mutation during the reconnect settle brings the recovery forward.
  f.emit({ event: "nightshift.gateway.reconnected", payload: { bootId: "boot-c" } });
  assert.equal(f.adapter.recovery.notBefore, 1_060_000);
  await assert.rejects(f.adapter.moveCard("done-3", "ready"), /timeout/);
  assert.equal(f.adapter.recovery.notBefore, 1_000_000);
  assert.deepEqual(f.adapter.recovery.cardIds, ["done-3"]);
});

test("only one recovery read runs at a time, and a request made during it is kept", async () => {
  const f = await reconnectFixture({ pauseMs: 1 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.adapter.sleep = async () => { await gate; };
  f.adapter.needsFullSnapshot = true;
  const first = f.adapter.listCards();
  await new Promise((resolve) => setImmediate(resolve));
  // A second caller meanwhile reads its own cards only.
  await f.adapter.listCards({ cardIds: ["other-1"] });
  assert.deepEqual(f.scopes, ["full"]);
  assert.deepEqual(f.requests.at(-1).cardIds, ["other-1"]);
  // A mutation fails while the recovery read is still out.
  f.adapter.requestRecovery("changed", { cardIds: ["late-1"] });
  release();
  await first;
  assert.equal(f.adapter.needsFullSnapshot, true, "the later request survives the earlier read");
  const cards = await f.adapter.listCards({ cardIds: [] });
  assert.ok(cards.some((card) => card.id === "late-1"));
  assert.equal(f.adapter.needsFullSnapshot, false);
});

test("rejects a read chunk size that would reintroduce oversized frames", () => {
  assert.throws(() => new WorkboardGatewayAdapter({ readChunkSize: 0 }), /readChunkSize/);
  assert.throws(() => new WorkboardGatewayAdapter({ readChunkSize: 5_000 }), /readChunkSize/);
});

// DL-1104-11 on V: the plan card had 50 child links and the 51st brief card
// was refused with "card link limit reached." on every scheduler pass.
test("a card whose parent is out of dependency links is created without that parent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-link-limit-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "fixture" } } }));
  const childLinks = Array.from({ length: 50 }, (_, index) => ({ id: `l-${index}`, type: "child", targetCardId: `brief-${index}` }));
  const board = {
    plan: { id: "plan", metadata: { links: childLinks } },
    other: { id: "other", metadata: { links: [{ id: "x", type: "child", targetCardId: "y" }] } },
  };
  const calls = [];
  const adapter = new WorkboardGatewayAdapter({ configPath, entry: "/fixture/index.js", gatewayUrl: "ws://localhost:1", rpcClientFactory: () => ({
    onEvent() { return () => {}; },
    async request(method, params) {
      calls.push({ method, params });
      if (method === "workboard.cards.list") return { cards: (params.cardIds ?? Object.keys(board)).map((id) => board[id]).filter(Boolean) };
      if (method === "workboard.cards.create") {
        if ((params.parents ?? []).includes("plan")) throw new Error("card link limit reached.");
        return { card: { id: "brief-50", ...params } };
      }
      throw new Error(`unexpected ${method}`);
    },
  }) });
  const action = { type: "create_workboard_card", idempotencyKey: "k-brief-50", card: { title: "brief 51", parents: ["plan", "other"], automation: {} } };
  const result = await adapter.applyAction(action, { cards: [] });

  assert.equal(result.status, "created");
  const creates = calls.filter((call) => call.method === "workboard.cards.create");
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1].params.parents, ["other"]);
  assert.deepEqual(creates[1].params.metadata.automation.unlinkedParents, ["plan"]);
  assert.deepEqual(calls.find((call) => call.method === "workboard.cards.list").params.cardIds, ["plan", "other"]);
  // A refusal the board rolled back is not a stale cache: the next read stays scoped.
  await adapter.listCards({ cardIds: ["brief-50"] });
  assert.deepEqual(calls.at(-1).params.cardIds, ["brief-50"]);
});

test("other create failures are not retried", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightshift-link-limit-"));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, JSON.stringify({ gateway: { auth: { token: "fixture" } } }));
  let creates = 0;
  const adapter = new WorkboardGatewayAdapter({ configPath, entry: "/fixture/index.js", gatewayUrl: "ws://localhost:1", rpcClientFactory: () => ({
    onEvent() { return () => {}; },
    async request(method) { if (method === "workboard.cards.create") { creates += 1; throw new Error("parents supports at most 20 entries"); } return { cards: [] }; },
  }) });
  await assert.rejects(adapter.applyAction({ idempotencyKey: "k", card: { title: "t", parents: ["a"], automation: {} } }, { cards: [] }), /at most 20/);
  assert.equal(creates, 1);
});

test("a hold arriving during model pinning defers the scoped dispatch", async () => {
  let allowed = 2;
  const calls = [];
  const adapter = new WorkboardGatewayAdapter({
    dispatchAdmission: {
      check: (n) => Math.min(n, allowed),
      reserve: () => { assert.fail("no start may be reserved under pressure"); },
    },
  });
  adapter.pinSessionModel = async ({ cardIds }) => {
    allowed = 0;
    return { cardIds, failures: [] };
  };
  adapter.call = async (method) => { calls.push(method); return { started: [] }; };
  const result = await adapter.dispatch(2, { cardIds: ["a", "b"], model: "provider/model" });
  assert.deepEqual(calls, []);
  assert.equal(result.deferred, true);
  assert.deepEqual(result.startFailures, []);
});
