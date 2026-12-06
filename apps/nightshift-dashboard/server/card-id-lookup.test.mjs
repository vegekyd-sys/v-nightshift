import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

import { boundedEditDistance, cardNotFound, closestRunningCards, matchCardId } from "./card-id-lookup.mjs";

// The card and the mistyped id from V, 2026-12-06 17:58 (one hex digit off).
const REAL = "c523a076-2ea7-4ea6-9f1e-3b7d2c4a5e10";
const TYPO = "c523a076-2ea7-4ea8-9f1e-3b7d2c4a5e10";
const running = (id, title = null) => ({ id, title, status: "running" });
const cards = [
  running(REAL, "FCloud 定时发布投递｜2026-12-05｜WRD-ID-62-25"),
  running("0b9f11d2-77aa-4c01-8e55-0123456789ab", "other running card"),
  { id: "c523a076-2ea7-4ea6-9f1e-3b7d2c4a5e11", title: "finished neighbour", status: "done" },
];

test("an unknown id names the closest running card and how to copy the id", () => {
  const miss = cardNotFound(TYPO, cards);
  assert.equal(miss.statusCode, 404);
  assert.deepEqual(miss.candidates.map((entry) => entry.id), [REAL]);
  assert.match(miss.error, new RegExp(`Workboard card not found: ${TYPO}\\.`));
  assert.match(miss.error, new RegExp(`Did you mean ${REAL} \\(FCloud`));
  assert.match(miss.error, /"Card id" in the Worker protocol/);
  assert.match(miss.error, /Do not search the Gateway, the Workboard or SQLite/);
});

test("finished cards are not suggested, only running ones", () => {
  // The done neighbour is one edit from REAL and two from TYPO, yet it is not a running card.
  const ids = closestRunningCards(TYPO, cards).map((entry) => entry.id);
  assert.ok(!ids.includes("c523a076-2ea7-4ea6-9f1e-3b7d2c4a5e11"));
  const executing = { id: "ffff0000-0000-4000-8000-000000000000", status: "review", execution: { status: "running" } };
  assert.deepEqual(closestRunningCards("ffff0000-0000-4000-8000-000000000001", [executing]).map((entry) => entry.id), [executing.id]);
});

test("a running card sharing the first 8 characters is suggested even when far off", () => {
  const ids = closestRunningCards("c523a076-ffff-ffff-ffff-ffffffffffff", cards).map((entry) => entry.id);
  assert.deepEqual(ids, [REAL]);
});

test("an id with neither a shared prefix nor a near match gets no suggestion", () => {
  const miss = cardNotFound("deadbeef-0000-4000-8000-000000000000", cards);
  assert.deepEqual(miss.candidates, []);
  assert.match(miss.error, /No running card has a similar id\./);
  assert.match(miss.error, /"Card id" in the Worker protocol/);
});

test("suggestions are ordered by edit distance and capped at five", () => {
  // Eight running cards share only the first 8 characters; one is a single edit away.
  const farOff = Array.from({ length: 8 }, (_, index) => running(`aaaaaaaa-${"bcdefghi"[index].repeat(4)}-4000-8000-000000000000`));
  const near = running("aaaaaaaa-1111-4000-8000-00000000000x");
  const ids = closestRunningCards("aaaaaaaa-1111-4000-8000-000000000003", [...farOff, near]).map((entry) => entry.id);
  assert.equal(ids.length, 5);
  assert.equal(ids[0], near.id);
});

test("an exact id matches", () => {
  assert.equal(matchCardId(REAL, cards).card.id, REAL);
});

test("an unambiguous prefix of 8+ characters resolves to its card", () => {
  assert.equal(matchCardId("0b9f11d2", cards).card.id, "0b9f11d2-77aa-4c01-8e55-0123456789ab");
  assert.equal(matchCardId("0B9F11D2-77", cards).card.id, "0b9f11d2-77aa-4c01-8e55-0123456789ab");
});

test("a prefix shorter than 8 characters never resolves", () => {
  assert.deepEqual(matchCardId("0b9f11d", cards), { card: null });
});

test("an ambiguous prefix is refused and lists the cards it matches", () => {
  const result = matchCardId("c523a076-2ea7", cards);
  assert.equal(result.card, null);
  assert.equal(result.statusCode, 409);
  assert.deepEqual(result.candidates.map((entry) => entry.id).sort(), [REAL, "c523a076-2ea7-4ea6-9f1e-3b7d2c4a5e11"]);
  assert.match(result.error, /matches 2 cards/);
  assert.match(result.error, /"Card id" in the Worker protocol/);
});

test("a full-length typo is not a prefix of anything", () => {
  assert.deepEqual(matchCardId(TYPO, cards), { card: null });
});

test("edit distance gives up past its limit", () => {
  assert.equal(boundedEditDistance("abcdef", "abcdef", 2), 0);
  assert.equal(boundedEditDistance("abcdef", "abxdef", 2), 1);
  assert.equal(boundedEditDistance("abcdef", "abdef", 2), 1);
  assert.equal(boundedEditDistance("abcdef", "xyzdef", 2), 3);
  assert.equal(boundedEditDistance("ab", "abcdef", 2), 3);
});

// The HTTP branch as it runs in the service: lookupCard plus the
// operations route, with the Gateway behind refreshCards.
const source = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
const lookupSource = source.slice(source.indexOf("async function lookupCard("), source.indexOf("\n}\n", source.indexOf("async function lookupCard(")) + 3);
const operationRoute = source.slice(source.indexOf("  const operationMatch ="), source.indexOf("  const decisionMatch ="));

async function reserve(cardId, { cache, gateway = [] }) {
  const reads = [];
  const reservations = [];
  let answer;
  await vm.runInNewContext(`${lookupSource}\n(async () => {${operationRoute}})()`, {
    request: { method: "POST" }, response: {}, url: { pathname: `/api/cards/${encodeURIComponent(cardId)}/operations/reserve` },
    cardCache: cache, matchCardId, cardNotFound,
    refreshCards: async (scope) => {
      reads.push(scope);
      return gateway.filter((card) => scope?.cardIds?.includes(card.id));
    },
    resolveNightShiftCardContext: () => ({ instanceId: "project-1", contentItemId: null, stageId: "publish", sideEffects: ["publish"] }),
    resolveNightShiftOperationKeys: () => ({ candidateIdempotencyKeys: [], preferredIdempotencyKey: "op-key" }),
    findNightShiftExternalOperation: () => null,
    store: {
      getInstance: () => ({ id: "project-1", workflowSha256: "sha" }),
      getRelease: () => ({ manifest: {} }),
      listStageRuns: () => [],
      listExternalOperations: () => [],
      reserveExternalOperation: (input) => { reservations.push(input); return { reused: false, ...input }; },
    },
    runtime: {},
    bodyJson: async () => ({ requestHash: "a".repeat(64) }),
    json: (_res, status, body) => { answer = { status, body }; },
  });
  return { answer, reads, reservations };
}

test("reserve with the 12-06 typo answers with the real card and reads only that one id", async () => {
  const { answer, reads, reservations } = await reserve(TYPO, { cache: cards });
  assert.equal(answer.status, 404);
  assert.deepEqual(JSON.parse(JSON.stringify(answer.body.candidates)).map((entry) => entry.id), [REAL]);
  assert.match(answer.body.error, /"Card id" in the Worker protocol/);
  // One targeted Gateway read for the unknown id; never an unscoped board read.
  assert.deepEqual(JSON.parse(JSON.stringify(reads)), [{ cardIds: [TYPO] }]);
  assert.deepEqual(reservations, []);
});

test("reserve with a unique prefix reserves under the full card id without a Gateway read", async () => {
  const { answer, reads, reservations } = await reserve("0b9f11d2", { cache: cards });
  assert.equal(answer.status, 200);
  assert.deepEqual(reads, []);
  assert.equal(reservations[0].ownerCardId, "0b9f11d2-77aa-4c01-8e55-0123456789ab");
});

test("reserve with an ambiguous prefix is refused before anything is reserved", async () => {
  const { answer, reads, reservations } = await reserve("c523a076", { cache: cards });
  assert.equal(answer.status, 409);
  assert.match(answer.body.error, /matches 2 cards/);
  assert.deepEqual(reads, []);
  assert.deepEqual(reservations, []);
});

test("reserve for a card missing from the cache still finds it with one targeted read", async () => {
  const fresh = running("11111111-2222-4333-8444-555555555555");
  const { answer, reads, reservations } = await reserve(fresh.id, { cache: cards, gateway: [fresh] });
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(reads)), [{ cardIds: [fresh.id] }]);
  assert.equal(reservations[0].ownerCardId, fresh.id);
});
