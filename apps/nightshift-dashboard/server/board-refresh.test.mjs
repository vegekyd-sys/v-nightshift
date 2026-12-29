import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { WorkboardGatewayAdapter } from "../../../packages/nightshift-core/src/workboard-gateway-adapter.mjs";
import { instanceCardIds, visibleCardIds } from "../../../packages/nightshift-core/src/scheduler-pass.mjs";
import { projectScope } from "../client/src/attention.js";
import { CardFingerprints } from "./card-fingerprints.mjs";

// Exercise the server's actual refresh lock, cache merge and Gateway chunking
// without opening a production connection or starting the scheduler.
const source = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
const refresh = source.slice(source.lastIndexOf("\n}", source.indexOf("async function refreshVisibleCards")) + 2, source.indexOf("async function bodyJson"));
const overview = source.slice(source.indexOf('if (request.method === "GET" && url.pathname === "/api/overview")'), source.indexOf("const fullCardMatch"));
function fixture() {
  const instances = [
    { id: "live", status: "active" },
    { id: "paused", status: "paused", updatedAt: new Date().toISOString() },
    { id: "old", status: "paused", updatedAt: "2020-01-01" },
    { id: "history", status: "done" },
    { id: "other", status: "done" },
    { id: "archive", status: "archived" },
  ];
  const runs = (prefix, count) => Array.from({ length: count }, (_, i) => ({ cardId: prefix + i }));
  const history = runs("history", 53825);
  const store = {
    listInstances: () => instances,
    executionIds: id => id === "live" ? [id, "child"] : [id],
    listStageRuns: id => id === "history" ? history : id === "live" ? runs(id, 379) : runs(id, 1),
    listContentItemRuns: () => [],
    listActionCardIds: id => id === "live" ? ["approval"] : [],
  };
  const calls = [];
  const workboard = new WorkboardGatewayAdapter({ readChunkSize: 200, readPauseMs: 0, logBoardReads: false });
  workboard.call = async (method, { cardIds }) => {
    assert.equal(method, "workboard.cards.list");
    calls.push(cardIds);
    return { cards: (cardIds ?? ["archive0"]).map(id => ({ id })) };
  };
  const api = vm.runInNewContext(`
    let cardCache = [{id:"history0", cached:true}], cardRefreshPromise, cardRefreshScope, cardsUpdatedAt;
    ${refresh}
    ({ refreshVisibleCards, refreshCards, cache: () => cardCache,
       get: async (url) => { ${overview} } })
  `, { performance, store, workboard, projectScope, instanceCardIds, visibleCardIds, CardFingerprints,
    cardRefreshMinIntervalMs: 30000, warmOverview() {}, request: { method: "GET" },
    response: {}, json() {}, overviewFor: () => ({}) });
  return { ...api, calls, workboard, instances };
}
const url = query => new URL("/api/overview?" + query, "http://localhost");

test("forced refresh with 54,209 visible cards does not put 272 RPCs ahead of a scheduler read", async () => {
  const { get, refreshCards, calls, cache } = fixture();
  await Promise.all([get(url("refresh=1")), refreshCards({ cardIds: ["tick"] })]);
  assert.equal(calls.length - 1, 2, "dashboard requests ahead of scheduler");
  assert.equal(calls.at(-1)[0], "tick");
  const ids = calls.slice(0, -1).flat();
  assert.equal(ids.length, 382);
  for (const id of ["approval", "child0", "paused0"]) assert.ok(ids.includes(id));
  assert.ok(cache().find(card => card.id === "history0").cached);
});

test("one focused history refresh is not suppressed by another project or widened to siblings", async () => {
  const { get, calls } = fixture();
  await get(url("scope=live"));
  assert.equal(calls.length, 0);
  await get(url("refresh=1"));
  calls.length = 0;
  for (const project of ["other", "other", "old", "archive", "unknown"]) {
    await get(url("refresh=1&scope=all&project=" + project));
  }
  assert.deepEqual(calls.flat(), ["other0", "old0"]);
});

test("failed reads can retry; simultaneous callers coalesce; governance can still request the full board", async () => {
  const { refreshVisibleCards, workboard, calls } = fixture();
  const call = workboard.call;
  workboard.call = async () => { throw new Error("offline"); };
  await assert.rejects(refreshVisibleCards(), /offline/);
  workboard.call = call;
  await Promise.all([refreshVisibleCards(), refreshVisibleCards()]);
  assert.equal(calls.length, 2);
  await refreshVisibleCards({ includeArchived: true });
  await refreshVisibleCards({ includeArchived: true });
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1), undefined);
});

test("warming the overview never renews viewer interest or rebuilds twice for one poll", () => {
  let now = 1_000_000, builds = 0;
  const tasks = [];
  const block = source.slice(source.indexOf("const overviewCache ="), source.indexOf("function buildOverviewBody("));
  const api = vm.runInNewContext(`
    let lastSchedulerAt = 0, cardsUpdatedAt;
    ${block}
    ({ view: () => overviewFor("live"), tick() { lastSchedulerAt++; warmOverview(); } })
  `, { Date: { now: () => now }, setImmediate: f => tasks.push(f), console,
    store: { db: { prepare: () => ({ get: () => ({}) }) } },
    needsYou: { pendingList: () => [] }, gatewayRestart: {snapshot: () => ({})},
    buildOverviewBody: () => ++builds });
  const step = ms => { now += ms; api.tick(); tasks.splice(0).forEach(fn => fn()); };
  step(1000);
  assert.equal(builds, 0);
  api.view();
  step(15000);
  assert.equal(builds, 2);
  for (let i=0;i<15;i++) step(15000);
  assert.equal(builds, 2);
  api.view();
  step(121000);
  assert.equal(builds, 3);
});
