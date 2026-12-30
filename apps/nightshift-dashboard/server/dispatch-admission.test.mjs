import test from "node:test";
import assert from "node:assert/strict";
import { WorkboardChangeScheduler } from "./workboard-change-scheduler.mjs";
import { GatewayRestartHold } from "../../../packages/nightshift-core/src/gateway-restart-hold.mjs";
import { DispatchAdmission } from "./dispatch-admission.mjs";
import { DispatchPressureGuard } from "./dispatch-pressure-guard.mjs";
import { WorkboardGatewayAdapter } from "../../../packages/nightshift-core/src/workboard-gateway-adapter.mjs";
import { PersistentGatewayRpcClient } from "../../../packages/nightshift-core/src/persistent-gateway-rpc-client.mjs";

function fixture(history = []) {
  const f = { time: 1_000_000, running: 12, ready: true, foreground: null };
  const now = () => f.time;
  const guard = new DispatchPressureGuard({
    now,
    initialMaxActive: 36,
    maxActive: 36,
    greenLatencyMs: 1000,
    redLatencyMs: 3000,
    maxStartCredits: 3,
    userHarmCooldownMs: 300_000,
  });
  const admission = new DispatchAdmission({
    guard,
    now,
    running: () => f.running,
    ready: () => f.ready,
    foreground: { read: () => f.foreground, recentStarts: () => history },
  });
  function probe({ ms = 10, db = {}, host = {}, error = null } = {}) {
    const at = new Date(now()).toISOString();
    const pressure = guard.recordProbe({
      running: f.running,
      error,
      latencyMs: ms,
      agentDbPressure: { at, level: "green", foregroundBusy: false, slowAdmissions: 0, ...db },
      hostPressure: {
        at,
        enabled: true,
        ioFullAvg10: 0,
        swapOutPagesPerSecond: 0,
        availableMiB: 24000,
        admissionReserveMiB: 12500,
        totalMiB: 64000,
        ...host,
      },
    });
    admission.observe(pressure);
    return pressure;
  }
  function advance(seconds, options) {
    for (let i = 0; i < seconds; i += 5) {
      f.time += 5000;
      probe(options);
    }
  }
  const sent = [];
  const rpc = new PersistentGatewayRpcClient({ entry: "test", gatewayUrl: "ws://localhost", token: "fixture" });
  rpc.ensureConnected = async () => {
    f.atConnect?.();
    return {
      request: async (method, params) => {
        sent.push({ method, params });
        if (f.reply) return f.reply(params);
        return {
          started: params.cardIds.slice(0, params.maxStarts).map((cardId) => ({ cardId, runId: "r", sessionKey: "k" })),
        };
      },
    };
  };
  const adapter = new WorkboardGatewayAdapter({
    dispatchAdmission: admission,
    now,
    gatewayUrl: "ws://localhost",
    configPath: "fixture",
  });
  adapter.rpcClient = rpc;
  const launch = (count = 3) => adapter.dispatch(count, { cardIds: ["a", "b", "c"] });
  probe();
  return Object.assign(f, { guard, admission, advance, probe, sent, adapter, launch });
}

test("real adapter issues twelve starts in 90s when all tasks stay running, capped at 24 in a rolling five minutes even if short", async () => {
  const f = fixture();
  f.advance(75);
  const starts = [];
  for (let i = 0; i < 40; i++) {
    const budget = f.admission.beginPass();
    assert.ok(budget.availableStarts <= 3);
    const n = (await f.launch()).started.length;
    for (let k = 0; k < n; k++) starts.push(f.time);
    if (i < 6) f.running += n;
    else f.running = 12;
    if (i === 5) assert.equal(starts.length, 12);
    assert.ok(starts.filter((t) => f.time - t < 30_000).length <= 4);
    assert.ok(starts.filter((t) => f.time - t < 300_000).length <= 24);
    f.admission.endPass();
    f.advance(15);
  }
  assert.equal(starts.length, 48);
  assert.equal(f.admission.snapshot().additionalStarts, 24);
});

test("across projects only confirmed launches spend credits and a lost reply spends the full reservation", async () => {
  const f = fixture();
  f.advance(75);
  assert.equal(f.admission.beginPass().availableStarts, 3);
  f.reply = () => ({ started: [{ cardId: "a", runId: "r", sessionKey: "s" }] });
  await f.launch(1);
  assert.equal(f.admission.check(3), 2);
  f.reply = () => {
    throw Error("socket closed after commit");
  };
  await assert.rejects(f.launch(), /closed/);
  assert.equal(f.adapter.needsFullSnapshot, true);
  assert.equal(f.admission.check(3), 0);
  assert.equal(f.admission.snapshot().unconfirmed, 1);
  assert.equal(f.admission.snapshot().last30s, 2);
  assert.equal(f.sent.length, 2);
});

test("red, yellow, stale signals, delayed heartbeat, foreground queue or restart between selection and transport prevent the send", async () => {
  for (const change of [
    (f) => f.probe({ ms: 3100 }),
    (f) => f.probe({ ms: 1001 }),
    (f) => f.probe({ host: { blocked: true } }),
    (f) => f.probe({ db: { level: "yellow" } }),
    (f) => f.probe({ db: { level: "red" } }),
    (f) => f.probe({ db: { level: "unknown" } }),
    (f) => f.probe({ db: { at: new Date(f.time - 20_001).toISOString() } }),
    (f) => (f.time += 10_001),
    (f) => {
      f.admission.beginProbe();
      f.time += 1000;
    },
    (f) => (f.foreground = "feishu-queue"),
    (f) => (f.foreground = "feishu-unobserved"),
    (f) => (f.ready = false),
    (f) => (f.running = 36),
    (f) => f.admission.invalidate("gateway-restart"),
  ]) {
    const f = fixture();
    f.advance(75);
    assert.equal(f.admission.beginPass().availableStarts, 3);
    f.atConnect = () => change(f);
    const result = await f.launch();
    assert.equal(result.deferred, true, String(change));
    assert.equal(f.sent.length, 0);
    assert.equal(f.admission.snapshot().last30s, 0);
  }
});

test("narrow on the wire if occupancy rises, without enlarging this pass after another green", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  f.atConnect = () => {
    f.running = 35;
  };
  await f.launch();
  assert.equal(f.sent[0].params.maxStarts, 1);
  assert.equal(f.admission.check(2), 0);
  f.advance(15);
  assert.equal(f.admission.check(2), 0);
});

test("an ordinary recovery can start one, a hurt user gets the full five minutes", () => {
  const f = fixture();
  f.advance(75);
  f.probe({ ms: 3100 });
  f.advance(15);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 1);
  f.probe({ db: { level: "red", userHarm: true, interactiveRunIds: ["fixture"] } });
  f.running = 0;
  f.advance(295);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 1);
  assert.equal(f.admission.snapshot().mode, "normal");
});

test("a healthy pass uses only the guard's green credits, including after a gap", () => {
  const f = fixture();
  f.advance(15);
  assert.equal(f.admission.beginPass().availableStarts, 3);
  f.admission.endPass();
  f.time += 30_000;
  f.probe();
  assert.equal(f.admission.beginPass().availableStarts, 1);
});

test("rolling limits survive restart and missing launch history fails closed", () => {
  const f = fixture(Array(24).fill(999_000));
  f.advance(295);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 3);
  assert.equal(fixture(Array(4).fill(990_000)).admission.beginPass().availableStarts, 0);
  assert.equal(fixture(null).admission.beginPass().availableStarts, 0);
});

test("a synchronous ingress read cannot take a previously green probe past expiry", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  f.atConnect = () => {
    f.admission.foreground.read = () => {
      f.time += 10001;
      return null;
    };
  };
  assert.equal((await f.launch()).deferred, true);
  assert.equal(f.sent.length, 0);
});

test("a high idle baseline cannot let a slow heartbeat bypass the configured green limit", () => {
  const f = fixture();
  f.running = 0;
  f.advance(80, { ms: 970 });
  const pressure = f.probe({ ms: 1010 });
  assert.equal(pressure.lastProbe.level, "green"); // adaptive idle baseline
  assert.equal(f.admission.beginPass().availableStarts, 0);
});

test("a new Feishu arrival while patching a session prevents the next pin and the dispatch", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  f.adapter.assertSessionScopedModelSelection = async () => {};
  f.reply = () => {
    f.foreground = "feishu-queue";
    return {};
  };
  const cards = [{ id: "a" }, { id: "b" }];
  const result = await f.adapter.dispatch(2, { cardIds: ["a", "b"], cards, model: "provider/test" });
  assert.equal(result.deferred, true);
  assert.deepEqual(
    f.sent.map((c) => c.method),
    ["sessions.patch"],
  );
  assert.equal(f.admission.snapshot().started, 0);
});

test("a partial reply during a red probe cannot refund capacity or resume the old pass", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  f.reply = () => {
    f.probe({ ms: 3200 });
    return { started: [{ cardId: "a", runId: "r", sessionKey: "s" }] };
  };
  assert.equal((await f.launch()).started.length, 1);
  f.advance(20);
  assert.equal(f.admission.check(2), 0);
  assert.equal(f.admission.snapshot().last30s, 1);
  f.admission.endPass();
  assert.equal(f.admission.beginPass().availableStarts, 1);
});

test("a malformed receipt spends the reservation even if no card can be verified", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  f.reply = () => ({
    started: [
      { cardId: "a", runId: "r", sessionKey: "s" },
      { cardId: "a", runId: "r", sessionKey: "s" },
    ],
  });
  await assert.rejects(f.launch(), /Invalid native dispatch start count/);
  assert.equal(f.admission.snapshot().unconfirmed, 1);
  assert.equal(f.admission.check(3), 0);
  assert.equal(f.adapter.needsFullSnapshot, true);
});

test("a downgrade cannot admit a second project later in the same pass", async () => {
  const f = fixture();
  f.advance(75);
  f.admission.beginPass();
  await f.launch(1);
  f.foreground = "feishu-handoff";
  f.probe();
  f.foreground = null;
  f.advance(5);
  assert.equal(f.admission.check(1), 0);
  f.admission.endPass();
  assert.equal(f.admission.beginPass().availableStarts, 1);
});

test("probe jitter must not throw away guard credits", async () => {
  const f = fixture();
  f.admission.beginPass();
  await f.launch(1);
  f.admission.endPass();
  for (const elapsed of [4_910, 5_120, 4_970]) {
    f.time += elapsed;
    f.probe();
  }
  assert.equal(f.admission.beginPass().availableStarts, 3);
});

test("a deferred follow-up requires a quiet minute then permits one start per 30s, never fast", async () => {
  const f = fixture();
  f.advance(75);
  f.foreground = "feishu-deferred";
  f.advance(60);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 1);
  assert.equal((await f.launch()).started.length, 1);
  f.admission.endPass();
  f.advance(25);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 1);
  f.atConnect = () => {
    f.foreground = "feishu-queue";
  };
  assert.equal((await f.launch()).started.length, 0);
  assert.equal(f.sent.length, 1);
  assert.equal(f.admission.snapshot().deferredStarts, 1);
  assert.equal(f.admission.snapshot().additionalStarts, 0);
});

test("a qualified deferred turn cannot use a healthy board's credits or bypass weak pressure", () => {
  for (const weak of [
    { ms: 500 },
    { host: { availableMiB: 14000 } },
    { host: { ioFullAvg10: 13 } },
    { db: { slowAdmissions: 1 } },
  ]) {
    const f = fixture();
    f.advance(75);
    assert.equal(f.admission.beginPass().availableStarts, 3);
    f.foreground = "feishu-deferred";
    assert.equal(f.admission.reserve(2), null);
    f.admission.endPass();
    f.advance(75);
    assert.equal(f.admission.beginPass().availableStarts, 1);
    f.probe(weak);
    assert.equal(f.admission.reserve(1), null);
    f.admission.endPass();
    f.advance(30);
    assert.equal(f.admission.beginPass().availableStarts, 0);
  }
});

test("a deferred launch waits a full 30s from its receipt, including an RPC between probes", () => {
  const f = fixture();
  f.foreground = "feishu-deferred";
  f.advance(65, { db: { foregroundBusy: true } });
  const budget = f.admission.beginPass();
  assert.equal(budget.availableStarts, 1);
  const pending = f.admission.reserve(1);
  f.time += 1200;
  pending.settle(1);
  f.admission.endPass();
  f.time += 3800;
  f.probe();
  f.advance(25);
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  f.advance(5);
  assert.equal(f.admission.beginPass().availableStarts, 1);
});

function lifecycle(f) {
  const hold = new GatewayRestartHold({
    store: { getServiceState: () => null, setServiceState: () => {} },
    now: () => f.time,
  });
  const notify = (event) => {
    const before = hold.snapshot().status;
    const after = hold.observe(event);
    f.ready = after.status === "up";
    f.admission.observeGatewayLifecycle(event, before, after);
  };
  notify({ type: "connected", bootId: "a" });
  const close = () => notify({ type: "suspended", phase: "preparing" });
  const reopen = (duration = 35, bootId = "a") => {
    f.time += duration;
    notify({ type: "accepting", bootId });
  };
  const fresh = (ms = 10, elapsed = 3000) => {
    f.time += elapsed;
    f.admission.beginProbe();
    f.probe({ ms });
  };
  return { notify, close, reopen, fresh };
}

test("30s same-boot idle inspections cannot starve a continuous green minute or mint credits", async () => {
  for (const deferred of [false, true]) {
    const f = fixture(),
      g = lifecycle(f);
    if (deferred) f.foreground = "feishu-deferred";
    const receipts = [];
    for (let sec = 5; sec <= 300; sec += 5) {
      const boundary = f.time + 5000;
      if (sec % 30 === 0) {
        f.time += 2000;
        g.close();
        assert.equal(f.admission.snapshot().available, 0);
        g.reopen();
        assert.equal(f.admission.snapshot().available, 0);
      }
      g.fresh(12, boundary - f.time);
      if (sec % 15 === 0) {
        const n = f.admission.beginPass().availableStarts;
        if (sec % 30 === 0) assert.ok(n <= 1);
        if (n) for (const _ of (await f.launch()).started) receipts.push(sec);
        f.admission.endPass();
      }
    }
    const s = f.admission.snapshot();
    if (deferred) {
      assert.deepEqual(receipts, [75, 120, 165, 210, 255, 300]);
      assert.equal(s.deferredStarts, 6);
      assert.equal(s.additionalStarts, 0);
      assert.ok(receipts.every((at, i) => !i || at - receipts[i - 1] >= 30));
    } else {
      assert.ok(s.additionalStarts >= 12);
      assert.ok(receipts.length > 20 && receipts.length <= 24);
      assert.ok(receipts.every((at) => receipts.filter((x) => x <= at && x > at - 30).length <= 4));
    }
  }
});

test("withdraw the entire open pass during an inspection, even if it rolls back before sending", async () => {
  const f = fixture(),
    g = lifecycle(f);
  f.advance(75);
  assert.equal(f.admission.beginPass().availableStarts, 3);
  f.atConnect = () => {
    g.close();
    g.reopen();
  };
  assert.equal((await f.launch()).started.length, 0);
  f.admission.endPass();
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  g.fresh();
  assert.equal(f.admission.beginPass().availableStarts, 1);
  f.admission.endPass();
  f.advance(5);
  assert.equal(f.admission.snapshot().available, 3);
});

test("a probe started before a closure cannot reopen admission", () => {
  const f = fixture(),
    g = lifecycle(f);
  f.advance(75);
  f.admission.beginProbe();
  g.close();
  g.reopen();
  f.probe();
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  g.fresh();
  assert.equal(f.admission.snapshot().mode, "normal");
});

test("long or committed suspensions, a new boot, poor signals and gaps lose all acceleration", () => {
  for (const action of [
    "long",
    "draining",
    "prepared",
    "newBoot",
    "disconnect",
    "gap",
    "newArrival",
    "latency",
    "shutdown",
  ]) {
    const f = fixture(),
      g = lifecycle(f);
    f.advance(75);
    g.close();
    if (action === "draining" || action === "prepared") g.notify({ type: "suspended", phase: action });
    if (action === "disconnect") g.notify({ type: "disconnected" });
    if (action === "shutdown") g.notify({ type: "shutdown" });
    g.reopen(action === "long" ? 500 : 35, action === "newBoot" ? "b" : "a");
    if (action === "newArrival") f.foreground = "feishu-queue";
    g.fresh(action === "latency" ? 1100 : 12, action === "gap" ? 15000 : 3000);
    assert.notEqual(f.admission.snapshot().mode, "fast", action);
    if (["newBoot", "latency", "newArrival"].includes(action))
      assert.equal(f.admission.beginPass().availableStarts, 0, action);
  }
});

test("only one start can spend the first fresh probe even across passes; no credit for time closed", async () => {
  const f = fixture(),
    g = lifecycle(f);
  f.advance(55);
  g.close();
  g.reopen(400);
  g.fresh(18, 4600);
  assert.equal(f.admission.snapshot().mode, "normal");
  f.advance(20);
  assert.equal(f.admission.snapshot().available, 3);
  g.close();
  g.reopen();
  g.fresh();
  assert.equal(f.admission.beginPass().availableStarts, 1);
  assert.equal((await f.launch()).started.length, 1);
  f.admission.endPass();
  assert.equal(f.admission.beginPass().availableStarts, 0);
  f.admission.endPass();
  f.advance(5);
  assert.ok(f.admission.snapshot().available > 0);
});

test("a probe gap or a second closure cannot reuse a prior inspection", () => {
  for (const action of ["late", "second", "clock", "unknown"]) {
    const f = fixture(),
      g = lifecycle(f);
    f.advance(75);
    g.close();
    if (action === "unknown") g.notify({ type: "suspended", phase: null });
    g.reopen(action === "clock" ? -1 : 40);
    if (action === "second") {
      g.close();
      g.reopen();
    }
    g.fresh(12, action === "late" ? 11000 : 4000);
    assert.equal(f.admission.snapshot().mode, "normal");
    assert.equal(f.admission.snapshot().available, 1);
  }
});

// Let the real change scheduler, admission guard and adapter share one clock.
// A timer firing is only a scheduling event. It must never supply a probe.
function scheduled(f) {
  const timers = [];
  const runs = [];
  const scheduler = new WorkboardChangeScheduler({
    now: () => f.time,
    minRunIntervalMs: 15_000,
    probeWaitMs: () => f.admission.probeWaitMs(5000),
    workboard: { onChange() { return () => {}; } },
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    setTimeoutFn: (fn, delay) => {
      const timer = { fn, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    run: async (input) => {
      runs.push(input);
      const pass = f.admission.beginPass(input);
      try {
        if (pass.availableStarts) await f.launch();
      } finally {
        f.admission.endPass();
      }
    },
  });
  scheduler.start();
  scheduler.enqueue("workboard.changed");
  timers.at(-1).fn();
  return { scheduler, timers, runs };
}

const settleTimers = () => new Promise((resolve) => setImmediate(resolve));

test("a short inspection no longer loses a pass to a fractional credit", async () => {
  const f = fixture();
  const g = lifecycle(f);
  f.admission.beginPass();
  await f.launch(1);
  f.admission.endPass();
  g.fresh(10, 5000);
  f.time += 2000;
  g.close();
  g.reopen(22);
  g.fresh(10, 2978);
  g.fresh(10, 5000);
  f.time += 1400;
  assert.equal(f.admission.snapshot().available, 3);
  const { scheduler, runs } = scheduled(f);
  await settleTimers();
  assert.equal(runs.length, 1);
  assert.equal(f.sent.length, 4);
  assert.equal(f.admission.snapshot().probeWaits, 0);
  scheduler.stop();
});

test("a pass after an aborted idle check can wait for one new observation but cannot reuse the old probe", async () => {
  for (const scenario of ["green", "timeout", "red", "message", "handoff", "late-message", "new-boot"]) {
    const f = fixture();
    const g = lifecycle(f);
    f.advance(80);
    g.close();
    g.reopen();
    const { scheduler, runs, timers } = scheduled(f);
    await settleTimers();
    assert.equal(runs.length, 0);
    const timeout = timers.at(-1);
    if (scenario === "timeout") {
      f.time += timeout.delay;
      timeout.fn();
    } else {
      if (scenario === "message") f.foreground = "feishu-queue";
      if (scenario === "handoff") f.foreground = "feishu-handoff";
      if (scenario === "new-boot") g.notify({ type: "connected", bootId: "new" });
      if (scenario === "late-message") f.atConnect = () => { f.foreground = "feishu-queue"; };
      g.fresh(scenario === "red" ? 3500 : 10, 2700);
      scheduler.probeFinished();
    }
    await settleTimers();
    assert.equal(runs.length, 1);
    assert.equal(f.sent.length, scenario === "green" ? 1 : 0, scenario);
    assert.equal(f.admission.snapshot().alignedStarts, scenario === "green" ? 1 : 0);
    assert.equal(f.admission.snapshot().probeWaitTimeouts, scenario === "timeout" ? 1 : 0);
    if (scenario === "green") assert.equal(f.sent[0].params.maxStarts, 1);
    if (scenario === "late-message") assert.ok(f.admission.snapshot().rechecksHeld > 0);
    scheduler.probeFinished();
    timeout.fn();
    await settleTimers();
    assert.equal(runs.length, 1);
    scheduler.stop();
  }
});

test("operator work and repair preempt a pending scheduling wait, stopping cancels it", async () => {
  for (const trigger of ["repair", "decision.decided", "queue.priority.changed", "shutdown"]) {
    const f = fixture();
    const g = lifecycle(f);
    f.advance(70);
    g.close();
    g.reopen();
    const { scheduler, runs, timers } = scheduled(f);
    await settleTimers();
    assert.equal(runs.length, 0);
    const timeout = timers.at(-1);
    if (trigger === "shutdown") scheduler.stop();
    else scheduler.enqueue(trigger);
    await settleTimers();
    assert.equal(timeout.cleared, true);
    assert.equal(f.sent.length, 0);
    if (trigger !== "shutdown") assert.ok(runs[0].trigger.includes(trigger));
    g.fresh();
    scheduler.probeFinished();
    timeout.fn();
    await settleTimers();
    assert.equal(runs.length, trigger === "shutdown" ? 0 : 1);
    scheduler.stop();
  }
});

test("an aligned pass needs spare capacity all the way to the transport, even on a green probe", async () => {
  for (const pressure of [
    { db: { foregroundBusy: true } }, { db: { slowAdmissions: 1 } },
    { host: { availableMiB: 14_000 } }, { ms: 600 },
  ]) {
    for (const duringConnect of [false, true]) {
      const f = fixture();
      const g = lifecycle(f);
      f.advance(70);
      g.close();
      g.reopen();
      const { scheduler, runs } = scheduled(f);
      assert.equal(runs.length, 0);
      f.time += 3000;
      f.admission.beginProbe();
      f.probe(duringConnect ? {} : pressure);
      if (duringConnect) f.atConnect = () => f.probe(pressure);
      scheduler.probeFinished();
      await settleTimers();
      assert.equal(runs.length, 1);
      assert.equal(f.sent.length, 0);
      assert.equal(f.admission.snapshot().alignedStarts, 0);
      assert.equal(f.admission.snapshot().probeWaits, 1);
      scheduler.stop();
    }
  }
});

test("the scheduler never waits for a second credit, a rolling cap, stale signals or human work", async () => {
  for (const problem of ["available", "cap", "pending", "stale", "handoff", "reply", "deferred", "unknown", "ceiling"]) {
    const f = fixture();
    const g = lifecycle(f);
    f.advance(75);
    if (problem !== "available") {
      g.close();
      g.reopen();
    }
    if (problem === "cap") f.admission.starts = Array(4).fill(f.time);
    if (problem === "pending") { f.admission.beginProbe(); f.time += 1200; }
    if (problem === "stale") f.time += 12_000;
    if (problem === "handoff") f.admission.foreground.recentHandoff = () => true;
    if (problem === "reply") f.foreground = "feishu-queue";
    if (problem === "deferred") f.foreground = "feishu-deferred";
    if (problem === "unknown") f.foreground = "feishu-unobserved";
    if (problem === "ceiling") f.running = 36;
    assert.equal(f.admission.probeWaitMs(5000), 0, problem);
  }
});

test("a transient reply during connection permanently revokes the aligned batch", async () => {
  const f = fixture();
  const g = lifecycle(f);
  f.advance(75);
  g.close();
  g.reopen();
  const { scheduler } = scheduled(f);
  f.atConnect = () => {
    f.advance(5, { db: { foregroundBusy: true } });
    f.advance(5);
  };
  g.fresh();
  scheduler.probeFinished();
  await settleTimers();
  scheduler.stop();
  assert.equal(f.sent.length, 0);
});

test("ordinary green credits start three distinct cards one at a time without a quiet timer", async () => {
  const f = fixture();
  f.admission.foreground.recentHandoff = () => true;
  f.advance(15, { db: { foregroundBusy: true } });
  assert.equal(f.admission.beginPass().availableStarts, 3);
  const result = await f.launch();
  assert.deepEqual(result.started.map(x => x.cardId), ["a", "b", "c"]);
  assert.deepEqual(f.sent.map(x => x.params.maxStarts), [1, 1, 1]);
  assert.deepEqual(f.sent.map(x => x.params.cardIds), [["a","b","c"], ["b","c"], ["c"]]);
  assert.equal(f.guard.snapshot(12).availableStarts, 0);
  f.admission.endPass();
  f.advance(15);
  assert.equal(f.admission.beginPass().availableStarts, 1);
});

test("a fresh Feishu arrival, pressure, or no receipt halts subsequent single sends", async () => {
  for (const why of ["queue", "pressure", "lost", "none"]) {
    const f = fixture();
    f.advance(15);
    assert.equal(f.admission.beginPass().availableStarts, 3);
    f.reply = ({ cardIds }) => {
      if (why === "queue") f.foreground = "feishu-queue";
      if (why === "pressure") f.probe({ ms: 1001 });
      if (why === "lost" && f.sent.length === 2) throw Error("lost second receipt");
      if (why === "none") return { started: [] };
      return { started: [{ cardId: cardIds.at(-1), runId: "r", sessionKey: "s" }] };
    };
    if (why === "lost") {
      await assert.rejects(f.launch(), /lost second/);
      assert.equal(f.admission.snapshot().unconfirmed, 1);
      assert.equal(f.admission.snapshot().last30s, 2);
      assert.equal(f.adapter.needsFullSnapshot, true);
      assert.deepEqual(f.sent[1].params.cardIds, ["a", "b"]);
    } else {
      const { started } = await f.launch();
      assert.equal(started.length, why === "none" ? 0 : 1);
      assert.equal(f.sent.length, 1);
    }
  }
});

test("an arrival at the second socket send keeps the first receipt and vetoes the rest", async () => {
  const f = fixture();
  f.advance(15);
  f.admission.beginPass();
  f.atConnect = () => { if (f.sent.length) f.foreground = "feishu-queue"; };
  const result = await f.launch();
  assert.deepEqual(result.started.map(x => x.cardId), ["a"]);
  assert.equal(result.deferred, false);
  assert.equal(f.sent.length, 1);
  assert.equal(f.admission.snapshot().rechecksHeld, 1);
  assert.equal(f.admission.snapshot().last30s, 1);
  assert.equal(f.admission.snapshot().additionalStarts, 0);
});

test("an already launched card cannot be accepted as the second receipt", async () => {
  const f = fixture();
  f.advance(15);
  f.admission.beginPass();
  f.reply = () => ({ started: [{ cardId: "a", runId: "r", sessionKey: "s" }] });
  await assert.rejects(f.launch(), /outside the requested scope/);
  assert.equal(f.admission.snapshot().unconfirmed, 1);
  assert.equal(f.admission.snapshot().started, 1);
  assert.equal(f.adapter.needsFullSnapshot, true);
  assert.equal(f.sent.length, 2);
});
