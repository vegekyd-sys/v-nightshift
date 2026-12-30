// Run through the VLab candidate runner with databases: ["state/openclaw.sqlite"].
// Only the private backup is opened. No Gateway connections, real cards or channels.
import assert from "node:assert/strict";
import { realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFERRED_CLAIM_SQL } from "../../apps/nightshift-dashboard/server/feishu-deferred.mjs";
import { createForegroundReader } from "../../apps/nightshift-dashboard/server/feishu-pressure.mjs";

const data = realpathSync(process.env.VLAB_CANDIDATE_DATA);
assert.match(data, /\/candidate-tests\/runs\/candidate-[a-f0-9-]+\/data$/);
const state = realpathSync(process.env.OPENCLAW_STATE_DIR);
assert.equal(state, join(data, "state"));
const path = join(state, "state/openclaw.sqlite");
assert.equal(realpathSync(path), path);
assert.equal(statSync(path).nlink, 1);
const reader = createForegroundReader({ path });
const verify = new DatabaseSync(path, { readOnly: true });
try {
  const starts = reader.recentStarts();
  assert.ok(Array.isArray(starts) && starts.length <= 24);
  const reason = reader.read();
  assert.ok([null, "feishu-queue", "feishu-handoff"].includes(reason));
  // Exercise a real query plan on a snapshot with accumulated traffic.
  const plan = verify.prepare(`EXPLAIN QUERY PLAN SELECT received_at FROM channel_ingress_events
    INDEXED BY idx_channel_ingress_pending WHERE queue_name=? AND status=? ORDER BY received_at LIMIT 1`);
  for (const status of ["pending", "claimed"]) {
    const rows = plan.all('["feishu","default"]', status);
    assert.ok(rows.every(row => row.detail.includes("SEARCH") && row.detail.includes("COVERING INDEX")));
  }
  const deferredPlan = verify.prepare("EXPLAIN QUERY PLAN " + DEFERRED_CLAIM_SQL)
    .all({ ":queue": '["feishu","default"]' });
  assert.equal(deferredPlan.filter(({ detail }) => detail.includes("SEARCH channel_ingress_events")).length, 3);
  assert.ok(!deferredPlan.some(({ detail }) => detail.includes("SCAN channel_ingress_events") || detail.includes("TEMP B-TREE")));
  // A nonexistent queue validates the protocol query against real DB91
  // without requesting any user's live message identifiers.
  assert.deepEqual(verify.prepare(DEFERRED_CLAIM_SQL).all({ ":queue": '["feishu","candidate-nonexistent"]' }), []);
  const before = statSync(path).mtimeMs;
  for (let i = 0; i < 100; i++) assert.notEqual(reader.read(), "feishu-unobserved");
  assert.equal(statSync(path).mtimeMs, before);
  console.log("DB91 candidate only: indexed ingress and 5 minute restart history verified");
} finally {
  reader.close();
  verify.close();
}
