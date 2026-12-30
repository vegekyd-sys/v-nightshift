import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createForegroundReader } from "./feishu-pressure.mjs";
import { DispatchAdmission } from "./dispatch-admission.mjs";
import { DispatchPressureGuard } from "./dispatch-pressure-guard.mjs";
import { createAgentDbPressureProbe } from "./agent-db-pressure-probe.mjs";

// The Gateway can release the lane promptly but retain the durable claim
// for the whole previous conversation turn. No private message data needed.
const queue = '["feishu","default"]';
const lane = "chat:oc_test";
const queued =
  "1000.200000 node[1]: [feishu] feishu[default]: message om_test queued behind active work; lane released, receipt OnIt";
const done =
  "1000.240000 node[1]: [feishu] [firsttext-e2e.1] " +
  JSON.stringify({
    chatId: "oc_test",
    sessionKey: "one-session",
    inboundMessageId: "om_test",
    sentAtMs: 999_600,
    receivedAtMs: 1_000_050,
    dispatcherAtMs: 1_000_100,
    endAtMs: 1_000_239,
    finalCount: 0,
    queuedFinal: false,
  });
const failed = "1001.000000 node[1]: [feishu] feishu[default]: queued receipt reaction failed for om_test: no receipt";
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "deferred-queue-"));
  const path = join(dir, "state.sqlite");
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE task_runs(run_id,started_at,last_event_at);
    CREATE INDEX idx_task_runs_last_event_at ON task_runs(last_event_at);
    CREATE TABLE channel_ingress_events(queue_name,status,received_at,completed_at,claim_token,claimed_at,
      attempts,lane_key,payload_json);
    CREATE INDEX idx_channel_ingress_pending ON channel_ingress_events(queue_name,status,received_at);`);
  const payload = JSON.stringify({ rawEnvelope: JSON.stringify({ event: { message: { message_id: "om_test" } } }) });
  db.prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?,?,?,?,?,?)").run(
    queue,
    "claimed",
    1_000_000,
    null,
    "initial",
    1_000_001,
    0,
    lane,
    payload,
  );
  const f = { time: 1_010_000, lines: [queued, done] };
  const now = () => f.time;
  const reader = createForegroundReader({ path, now });
  const probe = createAgentDbPressureProbe({
    gatewayUrl: "ws://localhost",
    platform: "linux",
    now,
    trackForeground: true,
    foreground: reader,
    readJournal: async (args) => {
      if (!args.includes("--grep")) return "ok";
      if (args.includes("--until")) return "";
      return f.lines.filter((line) => new RegExp(args.at(-1)).test(line)).join("\n");
    },
  });
  const tick = async () => {
    await probe();
    return reader.read();
  };
  const settle = async () => {
    assert.equal(await tick(), "feishu-queue");
    for (let i = 0; i < 8; i++) {
      f.time += 15_000;
      await tick();
    }
    f.lines = [];
    f.time += 15_000;
    return tick();
  };
  t.after(() => {
    reader.close();
    db.close();
    rmSync(dir, { recursive: true });
  });
  return Object.assign(f, { reader, db, tick, settle, probe, now });
}

test("a single positively matched deferred claim no longer stops every project until adoption", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.db.exec("UPDATE channel_ingress_events SET claimed_at=1142000"); // ordinary lease refresh
  assert.equal(f.reader.read(), "feishu-deferred");
  f.db.exec("UPDATE channel_ingress_events SET claim_token='successor'");
  assert.equal(f.reader.read(), "feishu-queue");
});

test("a fresh arrival or another claim beats an older queued receipt at send time", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.db
    .prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?,?,?,?,?,?)")
    .run(queue, "pending", f.time, null, null, null, 0, lane, null);
  assert.equal(f.reader.read(), "feishu-queue");
  f.db.exec("UPDATE channel_ingress_events SET status='claimed' WHERE status='pending'");
  assert.equal(f.reader.read(), "feishu-queue");
});

test("adoption of a deferred claim always protects handoff even outside the last eight arrivals", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  for (let i = 1; i <= 9; i++)
    f.db
      .prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?,?,?,?,?,?)")
      .run(queue, "completed", 1_000_000 + i, 1_000_010 + i, null, null, 0, lane, null);
  f.db
    .prepare("UPDATE channel_ingress_events SET status='completed',completed_at=? WHERE status='claimed'")
    .run(f.time);
  assert.equal(f.reader.read(), "feishu-handoff");
  f.time += 15_001;
  assert.equal(f.reader.read(), null);
  assert.equal(f.reader.recentHandoff(), true);
});

test("no timeout, incomplete receipts, failed reactions or mismatched claims can relax the stop", async (t) => {
  for (const lines of [
    [],
    [queued],
    [done],
    [queued, done, failed],
    [queued.replace("default", "other"), done],
    [queued, done.replace("om_test", "om_diff")],
    [queued, done.replace("oc_test", "oc_diff")],
    [queued, done.replace('"finalCount":0', '"finalCount":1')],
    [queued, done.replace("999600", "950000")],
  ]) {
    const f = setup(t);
    f.lines = lines;
    assert.equal(await f.settle(), "feishu-queue");
  }
  for (const set of [
    "attempts=1",
    "payload_json=NULL",
    "payload_json='bad'",
    "claimed_at=1001500",
    "lane_key='other'",
    "payload_json=zeroblob(100000)",
  ]) {
    const f = setup(t);
    f.db.exec("UPDATE channel_ingress_events SET " + set);
    assert.equal(await f.settle(), "feishu-queue");
  }
});

test("loss of journal coverage or a later reaction failure revokes deferred status", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.time += 20_001;
  assert.equal(f.reader.read(), "feishu-queue");
  f.lines = [failed.replace("1001.", "1165.")];
  assert.equal(await f.tick(), "feishu-queue");
});

test("a fresh handoff on another lane restores the two-minute foreground hold immediately", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.db
    .prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?,?,?,?,?,?)")
    .run(queue, "completed", f.time - 100, f.time, null, null, 0, "chat:oc_other", null);
  assert.equal(f.reader.read(), "feishu-queue");
  for (let i = 0; i < 7; i++) {
    f.time += 15_000;
    assert.equal(await f.tick(), "feishu-queue");
  }
  f.time += 15_000;
  assert.equal(await f.tick(), "feishu-deferred");
});

test("a journal gap never keeps the original proof alive", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.time += 123_000;
  assert.equal(await f.tick(), "feishu-queue");
});

// Reproduce the relative timing of the 11:37:01 case using synthetic IDs.
// The earlier turn can still be streaming when this follow-up is acknowledged.
test("deferred journal + DB ingress + real guard constrain an otherwise fully green board", async (t) => {
  const f = setup(t);
  f.lines = [
    "990.000000 node[1]: [feishu] feishu[default]: dispatching to agent (session=long-turn)",
    queued.replace("1000.200000", "1000.917000"),
    done
      .replace("1000.240000", "1000.948000")
      .replace("999600", "999352")
      .replace("1000050", "1000730")
      .replace("1000100", "1000740")
      .replace("1000239", "1000945"),
  ];
  const guard = new DispatchPressureGuard({ now: f.now, initialMaxActive: 36, maxActive: 36, maxStartCredits: 3 });
  const admission = new DispatchAdmission({
    guard,
    now: f.now,
    running: () => 2,
    ready: () => true,
    foreground: f.reader,
  });
  const launches = [];
  for (let i = 0; i < 68; i++) {
    if (i === 22) f.lines = [];
    const time = f.time;
    const agentDbPressure = await f.probe();
    const hostPressure = {
      at: new Date(time).toISOString(),
      enabled: true,
      blocked: false,
      availableMiB: 22000,
      admissionReserveMiB: 12582,
      totalMiB: 63000,
      ioFullAvg10: 0,
      swapOutPagesPerSecond: 0,
    };
    admission.observe(guard.recordProbe({ agentDbPressure, hostPressure, latencyMs: 12, running: 2 }));
    const n = admission.beginPass().availableStarts;
    if (n) {
      assert.equal(agentDbPressure.foregroundBusy, true);
      const request = admission.reserve(3);
      assert.equal(request.starts, 1);
      launches.push(time - 1_000_000);
      request.settle(1);
    }
    admission.endPass();
    f.time += 5000;
  }
  assert.deepEqual(launches, [185000, 215000, 245000, 275000, 305000, 335000]);
  assert.equal(admission.snapshot().deferredStarts, 6);
  assert.equal(admission.snapshot().acceleratedStarts, 0);
});

test("a shorter configured journal window must not leave an unseen interval", async (t) => {
  const f = setup(t);
  assert.equal(await f.settle(), "feishu-deferred");
  f.time += 60_000;
  f.reader.observeJournal([], f.time, 30_000);
  assert.equal(f.reader.read(), "feishu-queue");
});

function sameLane(f, index, { session = "one-session", chat = "oc_test", token, message, acknowledge = true } = {}) {
  const id = message ?? "om_follow" + index;
  const payload = JSON.stringify({ rawEnvelope: JSON.stringify({ event: { message: { message_id: id } } }) });
  f.db
    .prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?,?,?,?,?,?)")
    .run(queue, "claimed", 1_000_000 + index, null, token ?? "token-" + index, 1_000_020, 0, "chat:" + chat, payload);
  if (acknowledge)
    f.lines.push(
      queued.replace("om_test", id),
      done.replace("om_test", id).replace("one-session", session).replace("oc_test", chat),
    );
}

test("verify every queued message on the same conversation and stop immediately as the first is adopted", async (t) => {
  const f = setup(t);
  sameLane(f, 1);
  sameLane(f, 2);
  assert.equal(await f.settle(), "feishu-deferred");
  f.db
    .prepare("UPDATE channel_ingress_events SET status='completed',completed_at=? WHERE claim_token='initial'")
    .run(f.time);
  assert.equal(f.reader.read(), "feishu-queue");
  for (let j = 0; j < 8; j++) {
    f.time += 15000;
    await f.tick();
  }
  assert.equal(f.reader.read(), "feishu-deferred");
  f.db.exec("UPDATE channel_ingress_events SET attempts=1 WHERE claim_token='token-2'");
  assert.equal(f.reader.read(), "feishu-queue");
});

test("multiple sessions, reused proofs, missing records and more than eight claims keep the global hold", async (t) => {
  for (const option of [
    { session: "second" },
    { session: "" },
    { chat: "oc_else" },
    { message: "om_test" },
    { token: "initial" },
    { acknowledge: false },
  ]) {
    const f = setup(t);
    sameLane(f, 1, option);
    assert.equal(await f.settle(), "feishu-queue");
  }
  const f = setup(t);
  for (let j = 1; j < 9; j++) sameLane(f, j);
  assert.equal(await f.settle(), "feishu-queue");
});
