import { tickWithFaultProjection } from "./scheduler-state.mjs";
import { byQueueOrder, projectQueue } from "./project-queue.mjs";
import { cardIsStartable } from "./runtime.mjs";

export async function runSchedulerPass({
  dispatchMaxStarts = 36,
  dispatchEnabled = true,
  // How many cards one project may run while no other project is waiting for a
  // start (orchestrator.mjs projectIdleConcurrencyLimit). 0 keeps every
  // project at its own limit.
  idleProjectConcurrency = 0,
  inspectSessions = true,
  // The repair pass reads every card the projects own; a routine pass reads only
  // what can still change.
  fullSweep = inspectSessions,
  maxWorkboardActive = 36,
  store,
  runtime,
  workboard,
  refreshCards,
  syncContentItemsManifest,
}) {
  // First come, first delivered (unless a project was given priority, which
  // jumps the queue): projects are ticked in the order they arrived,
  // over one start budget shared by every Workflow, so the earliest project
  // takes its share first and a late one waits until starts are left over. The
  // store lists by last update, which on V (2026-09-29) handed the few free
  // starts to whichever project had just moved, usually the newest: the batch
  // started at 11:49 sat queued behind ones that arrived four hours later.
  const instances = store.listInstances({ activeOnly: true }).filter((instance) => instance.status === "active")
    .sort((a, b) => Number(store.getInstanceControl(b.id).automaticDispatch) - Number(store.getInstanceControl(a.id).automaticDispatch) ||
      byQueueOrder(store)(a, b));
  const nowMs = Date.now();
  const wasRunning = (id) => [...store.listStageRuns(id), ...store.listContentItemRuns(id)]
    .some((run) => runIsLive(run, nowMs));
  let cards;
  const cardIds = schedulerCardIds(store, instances, { fullSweep, nowMs });
  try {
    cards = await refreshCards({ cardIds });
  } catch (error) {
    // A Gateway that is suspending or restarting is not a fault of any project:
    // the caller holds Night Shift until it is back.
    if (/unavailable during gateway (?:suspension|restart|startup)/i.test(error.message)) throw error;
    // A failed shared read affects every project immediately, without repeating
    // the same expensive failing RPC once per historical project.
    for (const instance of instances.filter((entry) => store.getInstanceControl(entry.id).automaticDispatch || wasRunning(entry.id))) {
      store.setInstanceControl(instance.id, { fault: {
        operation: "snapshot", stageIds: [], message: error.message, at: new Date().toISOString(),
      } });
    }
    throw error;
  }
  // Pausing automatic execution also stops background revalidation and planning
  // of historical cards. Explicit manual operations still validate synchronously.
  // Already running native attempts remain eligible so their completion can land.
  const eligible = instances.filter((instance) =>
    store.getInstanceControl(instance.id).automaticDispatch || wasRunning(instance.id) || cards.some((card) =>
      (store.rootInstanceId?.((card.labels ?? []).find(label => label.startsWith("instance:"))?.slice(9)) ?? (card.labels ?? []).find(label => label.startsWith("instance:"))?.slice(9)) === instance.id && card.sessionKey &&
      (card.status === "running" || card.execution?.status === "running")));
  const warnings = [];
  let changed = false;
  const activeAtStart = cards.filter(cardConsumesDispatchSlot).length;
  let remainingStarts = Math.min(dispatchMaxStarts, Math.max(0, maxWorkboardActive - activeAtStart));
  // Lend idle capacity only when no project is waiting within its own limit, so
  // a lent card never takes a start another project could use. A project that
  // arrives later has its first card waiting on the next pass, and that ends
  // the lending: borrowers start nothing more until it has its share.
  const idleConcurrency = dispatchEnabled && idleProjectConcurrency > 0 && remainingStarts > 0 &&
    !eligible.some((instance) => waitsWithinOwnLimit(instance, cards, store, runtime, nowMs))
    ? idleProjectConcurrency : 0;
  let retryAfterMs = null;
  let dispatched = 0;
  for (const instance of eligible) {
    try {
      await syncContentItemsManifest(instance);
    } catch (error) {
      warnings.push(`${instance.id}: ${error.message}`);
      // The caller marks a failure it already reported for the same manifest.
      if (!error.reported) store.appendEvent({ instanceId: instance.id, type: "content-items.import.failed", payload: { error: error.message } });
    }
    try {
      const result = await tickWithFaultProjection({
        instanceId: instance.id,
        options: { dispatch: dispatchEnabled, dispatchMaxStarts: dispatchEnabled ? remainingStarts : 0, cards, inspectSessions,
          ...(idleConcurrency ? { idleConcurrency } : {}) },
        runtime,
        store,
        workboard,
      });
      const started = result.dispatch?.started ?? [];
      const startedCards = started.map((entry) => entry.card).filter(Boolean);
      if (dispatchEnabled && started.length > 0) {
        remainingStarts = Math.max(0, remainingStarts - started.length);
        dispatched += started.length;
        cards = mergeCards(cards, startedCards);
      }
      if (result.retryAfterMs > 0) retryAfterMs = Math.min(retryAfterMs ?? Infinity, result.retryAfterMs);
      if (result.dispatch?.retryAfterMs > 0) {
        retryAfterMs = retryAfterMs === null
          ? result.dispatch.retryAfterMs
          : Math.min(retryAfterMs, result.dispatch.retryAfterMs);
      }
      if (result.applied.length || result.dispatch) changed = true;
    } catch (error) {
      warnings.push(`${instance.id}: ${error.message}`);
    }
  }
  if (changed) cards = await refreshCards({ cardIds: schedulerCardIds(store, null, { fullSweep, nowMs }) }) ?? cards;
  return {
    dispatchMaxStarts,
    dispatched,
    idleConcurrency,
    dispatchEnabled,
    warnings,
    instances: eligible.length,
    pausedInstances: instances.length - eligible.length,
    queue: projectQueue({ store, instances, cards, nowMs }),
    retryAfterMs,
  };
}

// A project has a card ready to start and fewer cards running than its own
// limit: it is owed the next start. Ready cards above the limit are ones an
// idle board lent it, and they wait for the next idle pass.
function waitsWithinOwnLimit(instance, cards, store, runtime, nowMs) {
  if (!store.getInstanceControl(instance.id).automaticDispatch) return false;
  const own = cards.filter((card) => (store.rootInstanceId?.((card.labels ?? []).find(label => label.startsWith("instance:"))?.slice(9)) ?? (card.labels ?? []).find(label => label.startsWith("instance:"))?.slice(9)) === instance.id);
  if (!own.some((card) => cardIsStartable(card, nowMs) && !(card.labels ?? []).includes("nightshift:approval"))) return false;
  return own.filter(cardConsumesDispatchSlot).length < runtime.projectConcurrency(instance);
}

// A run that says "running" but has not moved for this long is a leftover from a
// crash, not work in flight. Without the bound, one such record kept a paused or
// archived project in every scheduler read forever: on V, nine of them
// contributed 168 of the 319 cards read every few seconds.
const STALE_RUNNING_MS = 30 * 60 * 1000;
// A blocked card can still recover artifacts, resolve a paid operation, or
// retry. Keep observing it even when no automaticRetry flag has been written.
const SETTLED_RUN = new Set(["done", "cancelled"]);

function runIsLive(run, nowMs) {
  if (run.status !== "running") return false;
  const at = Date.parse(run.updatedAt ?? "");
  return !Number.isFinite(at) || nowMs - at < STALE_RUNNING_MS;
}

/**
 * Card IDs the scheduler needs this pass.
 *
 * `fullSweep` reads everything the projects own, which is what the periodic
 * repair pass wants. A routine pass skips cards whose run already reached a
 * settled state: three quarters of what was being read could not change, and
 * re-parsing them was the service's largest ongoing cost on the Gateway.
 */
export function schedulerCardIds(store, activeInstances = null, { fullSweep = true, nowMs = Date.now() } = {}) {
  const activeIds = new Set((activeInstances ?? store.listInstances({ activeOnly: true }).filter((instance) => instance.status === "active"))
    .map((instance) => instance.id));
  const ids = [];
  // Only inspect the full ledger of an active root, its descendants, or a
  // project still draining. Other Store implementations use the original path.
  const draining = store.runningProjects
    ? new Set(store.runningProjects().filter(run => runIsLive(run, nowMs)).map(run => run.instanceId))
    : null;
  for (const instance of store.schedulerProjects?.() ?? store.listInstances({ includeInternal: true })) {
    const active = activeIds.has(store.rootInstanceId?.(instance.id) ?? instance.id);
    if (!active && draining && !draining.has(instance.id)) continue;
    const runs = [...store.listStageRuns(instance.id), ...store.listContentItemRuns(instance.id)];
    if (!active && !runs.some((run) => runIsLive(run, nowMs))) continue;
    const runCardIds = new Set(runs.map(run => run.cardId));
    const ledger = store.listActionCardIds?.(instance.id) ?? [];
    for (const run of runs) {
      if (typeof run.cardId !== "string" || !run.cardId) continue;
      if (!fullSweep && SETTLED_RUN.has(run.status)) continue;
      ids.push(run.cardId);
    }
    // An approval card is not a run, so no run record names it and the terminal
    // filter above can never reach it. The ledger is its only record, and this
    // set is what the idempotency scan gets to look at. Leaving it out is how
    // one project created 4,628 duplicate approval cards in 15 hours on V: each
    // pass failed to find the card it had created on the previous pass. The
    // Runtime also records ordinary run cards here. They were already selected
    // above: adding them again would undo the terminal filter and re-read every
    // completed card every pass (176 of 236 cards on V, 2026-10-16). Cards with
    // no run, including approvals, must remain in the idempotency snapshot.
    for (const cardId of ledger) {
      if (!fullSweep && runCardIds.has(cardId)) continue;
      if (typeof cardId === "string" && cardId) ids.push(cardId);
    }
  }
  return [...new Set(ids)];
}

function mergeCards(cards, updates) {
  const merged = new Map(cards.map((card) => [card.id, card]));
  for (const card of updates) merged.set(card.id, card);
  return [...merged.values()];
}

function cardConsumesDispatchSlot(card) {
  return card.status === "running"
    || card.execution?.status === "running"
    || claimExpiryMs(card.metadata?.claim?.expiresAt) > Date.now();
}

function claimExpiryMs(value) {
  if (typeof value === "number") return value;
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

// Card IDs recorded for one project's stage and content-item runs. Every card
// the service created for a project is linked to a run, so this set is the
// project's complete board footprint without listing the whole board.
export function instanceCardIds(store, instanceId) {
  const ids = new Set();
  for (const id of (store.executionIds?.(instanceId) ?? [instanceId])) for (const run of [...store.listStageRuns(id), ...store.listContentItemRuns(id)]) {
    if (typeof run.cardId === "string" && run.cardId) ids.add(run.cardId);
  }
  // Approval cards are not runs, so the ledger is the only record of them. Leave
  // them out and the idempotency scan cannot see them, which is how one project
  // accumulated 1,346 duplicate approval cards in a day.
  for (const id of (store.executionIds?.(instanceId) ?? [instanceId])) for (const cardId of store.listActionCardIds?.(id) ?? []) ids.add(cardId);
  return [...ids];
}

// Card statuses the native board never leaves on its own.
const SETTLED_CARD = new Set(["done", "cancelled"]);
// A settled run this recent is still read back after a reconnect, in case its
// card was acted on around the restart.
export const RECOVERY_RECENT_MS = 2 * 60 * 60 * 1000;

/**
 * Card IDs whose state may differ from what Night Shift last read: what a
 * reconnect or a failed mutation has to read back. Of every card of every
 * unarchived project (visibleCardIds) it keeps a card unless its run is
 * settled (done/cancelled), that run has not changed for `recentMs`, and the
 * cached card is settled too. A card the cache has never seen is kept.
 *
 * On V on 2026-11-29 the full set was about 30,000 cards, nearly all done long
 * ago; reading it back after a Gateway restart took 153 requests and 34.8 s of
 * the Gateway's main thread, while group messages waited two minutes.
 */
export function changeableCardIds(store, { cards = [], nowMs = Date.now(), recentMs = RECOVERY_RECENT_MS } = {}) {
  const cached = new Map(cards.map((card) => [card.id, card]));
  const cacheSettled = (id) => SETTLED_CARD.has(cached.get(id)?.status);
  const ids = new Set();
  for (const instance of store.listInstances()) {
    if (instance.status === "archived") continue;
    for (const id of (store.executionIds?.(instance.id) ?? [instance.id])) {
      const runCardIds = new Set();
      for (const run of [...store.listStageRuns(id), ...store.listContentItemRuns(id)]) {
        if (typeof run.cardId !== "string" || !run.cardId) continue;
        runCardIds.add(run.cardId);
        const updatedMs = Date.parse(run.updatedAt ?? "");
        const recent = !Number.isFinite(updatedMs) || nowMs - updatedMs < recentMs;
        if (!SETTLED_RUN.has(run.status) || recent || !cacheSettled(run.cardId)) ids.add(run.cardId);
      }
      // Approval cards have no run: the cached card is all there is to go by.
      for (const cardId of store.listActionCardIds?.(id) ?? []) {
        if (!runCardIds.has(cardId) && !cacheSettled(cardId)) ids.add(cardId);
      }
    }
  }
  return [...ids];
}

// Card IDs of every project that is not archived. Archived projects keep
// their cards on the native board, but no view or scheduler reads them
// except an explicit governance listing.
export function visibleCardIds(store) {
  const ids = new Set();
  for (const instance of store.listInstances()) {
    if (instance.status === "archived") continue;
    for (const id of instanceCardIds(store, instance.id)) ids.add(id);
  }
  return [...ids];
}
