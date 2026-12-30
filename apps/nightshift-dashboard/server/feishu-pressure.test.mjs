import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createLocalForegroundReader, createForegroundReader, createReplyTracker } from "./feishu-pressure.mjs";

test("read-only ingress at dispatch time, including a handoff between polls and out-of-order completion", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-queue-"));
  const path = join(dir, "state.sqlite");
  let now = 1_000_000;
  const reader = createForegroundReader({ path, now: () => now, accounts: ["default", "other"] });
  assert.equal(reader.read(), "feishu-unobserved");
  const db = new DatabaseSync(path);
  t.after(() => {
    reader.close();
    db.close();
    rmSync(dir, { recursive: true });
  });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE channel_ingress_events(queue_name,status,received_at,completed_at);
    CREATE INDEX idx_channel_ingress_pending ON channel_ingress_events(queue_name,status,received_at);
    CREATE TABLE task_runs(started_at,last_event_at,run_id);
    CREATE INDEX idx_task_runs_last_event_at ON task_runs(last_event_at);`);
  const insert = db.prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?)");
  insert.run('["other","default"]', "claimed", now, null);
  assert.equal(reader.read(), null);
  insert.run('["feishu","other"]', "pending", now, null);
  assert.equal(reader.read(), "feishu-queue");
  db.exec("UPDATE channel_ingress_events SET status='claimed'");
  assert.equal(reader.read(), "feishu-queue");
  db.prepare("UPDATE channel_ingress_events SET status='completed',completed_at=?").run(now);
  assert.equal(reader.read(), "feishu-handoff");
  now += 15_001;
  assert.equal(reader.read(), null);
  insert.run('["feishu","other"]', "completed", now - 60_000, now);
  assert.equal(reader.read(), "feishu-handoff");
  db.exec(`INSERT INTO task_runs VALUES (1,990000,'workboard:old'),(990000,990000,'chat'),
    (998000,998000,'workboard:ok'),(997000,997000,'workboard:short')`);
  assert.deepEqual(reader.recentStarts(), [998000, 997000]);
  db.exec("DROP INDEX idx_channel_ingress_pending");
  assert.equal(reader.read(), "feishu-unobserved");
  renameSync(path, path + ".old");
  assert.equal(reader.read(), "feishu-unobserved");
});

test("an overlapping journal window cannot lose a second turn to the first one's receipt", () => {
  const read = createReplyTracker();
  const start = "1000.021400 [feishu] feishu[default]: dispatching to agent (session=A)";
  const second = "1001.040000 [feishu] feishu[default]: dispatching to agent (session=A)";
  const ack = '1002.100000 [feishu] [firsttext-e2e.1] {"sessionKey":"A","dispatcherAtMs":1000020}';
  const close = '1003.100000 [feishu] [firsttext-e2e.1] {"sessionKey":"A","dispatcherAtMs":1001039}';
  assert.equal(read([start, second, ack], 1003000), true);
  assert.equal(read([start, second, ack], 1004000), true);
  assert.equal(read([ack, close], 1005000), false);
  assert.equal(read([start, ack, second, close], 1006000), false);
  assert.equal(read(["1007.000000 queued behind active work; lane released"], 1008000), true);
  assert.equal(read([], 1130000), false);
  assert.equal(read([start, ack.slice(0, -2)], 1131000), false); // old duplicate
  assert.equal(read([start.replace("1000.", "1130."), ack.slice(0, -2)], 1131000), true);
  assert.equal(read([], 8400000), false);
});

test("a completed turn cannot be matched a second time after its start leaves the journal window", () => {
  const track = createReplyTracker();
  const start = "1000.021400 [feishu] feishu[default]: dispatching to agent (session=A)";
  const second = "1000.655000 [feishu] feishu[default]: dispatching to agent (session=A)";
  const ack = '1000.380000 [feishu] [firsttext-e2e.1] {"sessionKey":"A","dispatcherAtMs":1000020}';
  const done = '1010.180000 [feishu] [firsttext-e2e.1] {"sessionKey":"A","dispatcherAtMs":1000653}';
  assert.equal(track([start, ack, second], 1001000), true);
  assert.equal(track([ack, second], 1002000), true);
  assert.equal(track([ack], 1003000), true);
  assert.equal(track([done], 1011000), false);
});

test("only the configured local Gateway's accounts authorize foreground monitoring", (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "nightshift-local-"));
  const configPath = join(stateDir, "config.json");
  const opts = { stateDir, configPath, gatewayUrl: "ws://127.0.0.1" };
  assert.equal(createLocalForegroundReader(opts), null);
  writeFileSync(configPath, JSON.stringify({ channels: { feishu: { accounts: { second: {} } } } }));
  assert.equal(createLocalForegroundReader({ ...opts, gatewayUrl: "ws://remote" }), null);
  const reader = createLocalForegroundReader(opts);
  mkdirSync(join(stateDir, "state"));
  const db = new DatabaseSync(join(stateDir, "state", "openclaw.sqlite"));
  t.after(() => {
    reader.close();
    db.close();
    rmSync(stateDir, { recursive: true });
  });
  db.exec(`CREATE TABLE channel_ingress_events(queue_name,status,received_at,completed_at);
    CREATE INDEX idx_channel_ingress_pending ON channel_ingress_events(queue_name,status,received_at);`);
  assert.equal(reader.read(), null);
  assert.equal(reader.recentHandoff(), true); // no evidence of queue yet
  db.prepare("INSERT INTO channel_ingress_events VALUES(?,?,?,?)").run(
    '["feishu","second"]',
    "claimed",
    Date.now(),
    null,
  );
  assert.equal(reader.read(), "feishu-queue");
});

test("persistent read-only probes never pin a WAL snapshot or wait for a writer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nightshift-wal-"));
  const path = join(dir, "state.sqlite");
  const db = new DatabaseSync(path);
  const reader = createForegroundReader({ path });
  t.after(() => { reader.close(); db.close(); rmSync(dir, { recursive: true }); });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE channel_ingress_events(queue_name,status,received_at,completed_at);
    CREATE INDEX idx_channel_ingress_pending ON channel_ingress_events(queue_name,status,received_at);
    CREATE TABLE task_runs(started_at,last_event_at,run_id);
    CREATE INDEX idx_task_runs_last_event_at ON task_runs(last_event_at);
    BEGIN IMMEDIATE;
    INSERT INTO channel_ingress_events VALUES('["feishu","default"]','pending',1,NULL);`);
  assert.equal(reader.read(), null);
  db.exec("COMMIT");
  assert.equal(reader.read(), "feishu-queue");
  assert.deepEqual(reader.recentStarts(), []);
  assert.equal(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy, 0);
});
