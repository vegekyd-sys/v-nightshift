import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { workboardSessionKeyForCard, workboardStartOrder } from "./agent-model.mjs";
import { nativeActionKey } from "./orchestrator.mjs";
import { PersistentGatewayRpcClient, RPC_DEFERRED } from "./persistent-gateway-rpc-client.mjs";

export class WorkboardGatewayAdapter {
  constructor({
    board = "nightshift",
    dispatchAdmission = null,
    command = process.env.NIGHTSHIFT_OPENCLAW_COMMAND ?? "openclaw",
    configPath = process.env.OPENCLAW_CONFIG_PATH,
    entry = process.env.NIGHTSHIFT_OPENCLAW_ENTRY,
    env = process.env,
    gatewayUrl = process.env.NIGHTSHIFT_GATEWAY_URL,
    now = Date.now,
    rpcClientFactory = (options) => new PersistentGatewayRpcClient(options),
    rpcTimeoutMs = process.env.NIGHTSHIFT_GATEWAY_RPC_TIMEOUT_MS ?? 30_000,
    logBoardReads = process.env.NIGHTSHIFT_LOG_BOARD_READS === "1",
    // Card IDs to re-read when the cache may be stale, called with
    // { scope: "full" | "changed" }: "full" after this service starts (the cache
    // is empty), "changed" after a reconnect or a failed mutation (the cache is
    // right about every card that could not have moved). Without it, recovery
    // falls back to listing the whole board.
    recoveryCardIds = null,
    // Cards per scoped cards.list request. Production cards average ~13 KB and
    // reach ~36 KB serialized, so 200 stays near 7 MiB at worst.
    readChunkSize = process.env.NIGHTSHIFT_BOARD_READ_CHUNK ?? 200,
    // Pause between the requests of one chunked read. Each cards.list of 200
    // cards holds the Gateway's main thread for ~230 ms; back to back they left
    // no gap for channel traffic (V, 2026-11-29: 153 requests, 34.8 s).
    readPauseMs = process.env.NIGHTSHIFT_BOARD_READ_PAUSE_MS ?? 250,
    // How long after a reconnect the recovery read waits. The Gateway that just
    // came back is busy with its own start-up work for its first minute, and
    // Night Shift holds scheduling for that long anyway. The service passes its
    // NIGHTSHIFT_GATEWAY_RESTART_SETTLE_MS.
    reconnectRecoveryDelayMs = 0,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    runner,
    startBurst = process.env.NIGHTSHIFT_DISPATCH_START_BURST ?? 3,
    startIntervalMs = process.env.NIGHTSHIFT_DISPATCH_START_INTERVAL_MS ?? 15_000,
  } = {}) {
    this.board = board;
    this.dispatchAdmission = dispatchAdmission;
    this.command = command;
    this.configPath = configPath;
    this.entry = entry;
    this.env = env;
    this.gatewayUrl = gatewayUrl;
    this.now = now;
    this.rpcClientFactory = rpcClientFactory;
    this.rpcTimeoutMs = positiveTimeout(rpcTimeoutMs);
    this.logBoardReads = Boolean(logBoardReads);
    this.recoveryCardIds = typeof recoveryCardIds === "function" ? recoveryCardIds : null;
    this.readChunkSize = readChunk(readChunkSize);
    this.readPauseMs = boundedMs(readPauseMs, "readPauseMs", 10_000);
    this.reconnectRecoveryDelayMs = boundedMs(reconnectRecoveryDelayMs, "reconnectRecoveryDelayMs", 600_000);
    this.sleep = sleep;
    this.runner = runner;
    this.startBurst = dispatchBurst(startBurst);
    this.startIntervalMs = dispatchInterval(startIntervalMs);
    this.startWindowAt = null;
    this.startsInWindow = 0;
    this.changeListeners = new Set();
    this.lifecycleListeners = new Set();
    this.rpcClient = null;
    this.rpcEventUnsubscribe = null;
    // A pending recovery read: { scope, notBefore, cardIds } or null. Each
    // request replaces the object, so a read clears only the one it served.
    this.recovery = null;
    this.recoveryInFlight = null;
    // Session key -> model this process pinned on it with sessions.patch.
    this.pinnedSessionModels = new Map();
  }

  // Kept for callers that only know "recover everything": true asks for the
  // full scope, false drops whatever recovery is pending.
  get needsFullSnapshot() {
    return this.recovery !== null;
  }

  set needsFullSnapshot(value) {
    if (value) this.requestRecovery("full");
    else this.recovery = null;
  }

  // Merge a recovery request into the pending one: the wider scope and the
  // earlier time win, and the named cards add up.
  requestRecovery(scope, { cardIds = [], delayMs = 0 } = {}) {
    const notBefore = this.now() + delayMs;
    const pending = this.recovery;
    this.recovery = {
      scope: pending?.scope === "full" || scope === "full" ? "full" : "changed",
      notBefore: pending ? Math.min(pending.notBefore, notBefore) : notBefore,
      cardIds: uniqueCardIds([...(pending?.cardIds ?? []), ...cardIds]),
    };
  }

  async listCards({ cardIds } = {}) {
    const recovery = this.recovery;
    // One recovery read at a time: a caller arriving while it runs reads only
    // its own scope instead of repeating the whole recovery beside it.
    const recovering = recovery !== null && this.now() >= recovery.notBefore && this.recoveryInFlight !== recovery;
    let ids = Array.isArray(cardIds) ? uniqueCardIds(cardIds) : null;
    if (recovering) {
      // The cache may be stale for cards outside this caller's scope, so
      // recovery widens the read. It widens to the projects the service can
      // still act on, never to the whole board: production carried 2,386 cards
      // of which the archived majority is never scheduled, and the failure that
      // triggers recovery is usually a Gateway already under load. Observed on V
      // at 03:00 on 2026-09-17, where a cards.list timeout was answered with a
      // 2,386-card scan.
      // After a reconnect or a failed mutation it widens only to the cards that
      // could have moved: on V on 2026-11-29 the unarchived projects held about
      // 30,000 cards, nearly all long done, and re-reading them after a Gateway
      // restart held its main thread for 34.8 s while messages waited.
      const scope = this.recoveryCardIds?.({ scope: recovery.scope });
      ids = Array.isArray(scope) ? uniqueCardIds([...(ids ?? []), ...recovery.cardIds, ...scope]) : null;
    }
    if (ids?.length === 0) {
      if (recovering && this.recovery === recovery) this.recovery = null;
      return [];
    }
    const started = this.now();
    // A scoped read is still one response. The startup and recovery scope is
    // every card of every unarchived project, and on V on 2026-09-24 that one
    // response outgrew the Gateway client's 25 MiB frame limit: every pass
    // closed the socket with 1006 and the scheduler stood still for six hours.
    // Reading the scope in bounded requests keeps each frame small however many
    // projects a mature board holds.
    const chunks = ids ? chunk(ids, this.readChunkSize) : [null];
    const cards = [];
    if (recovering) this.recoveryInFlight = recovery;
    try {
      for (const [index, cardIds] of chunks.entries()) {
        // Yield the Gateway between requests so a long read never runs back to back.
        if (index > 0 && this.readPauseMs > 0) await this.sleep(this.readPauseMs);
        const result = await this.call("workboard.cards.list", { boardId: this.board, ...(cardIds ? { cardIds } : {}) });
        cards.push(...(result.cards ?? []));
      }
    } finally {
      if (recovering && this.recoveryInFlight === recovery) this.recoveryInFlight = null;
    }
    // A request made while this read ran is still pending.
    if (recovering && this.recovery === recovery) this.recovery = null;
    // Every board read is an observable event so acceptance can prove that
    // no hot path lists the whole board.
    if (this.logBoardReads) {
      console.error(JSON.stringify({ event: "board.read", scope: ids ? "ids" : "board", requested: ids?.length ?? null, returned: cards.length, requests: chunks.length, ms: Math.round(this.now() - started), recovering, recoveryScope: recovering ? recovery.scope : null }));
    }
    return cards;
  }

  async applyPlan(actions, { cards = null, dryRun = false } = {}) {
    const knownCards = cards ? [...cards] : await this.listCards();
    const results = [];
    for (const action of actions) {
      const result = await this.applyAction(action, { dryRun, cards: knownCards });
      results.push(result);
      if (result.card && !knownCards.some((card) => card.id === result.card.id)) knownCards.push(result.card);
    }
    return results;
  }

  async applyAction(action, { dryRun = false, cards = null } = {}) {
    const marker = gatewayIdempotencyLabel(action.idempotencyKey);
    const existing = (cards ?? await this.listCards()).find((card) =>
      (card.labels ?? []).includes(marker),
    );
    if (existing) return { action, card: existing, status: "reused" };

    const card = action.card ?? approvalCard(action);
    const payload = {
      boardId: this.board,
      title: card.title,
      status: card.status ?? "ready",
      priority: card.priority ?? "normal",
      agentId: card.assignedAgent ?? undefined,
      labels: [...new Set([...(card.labels ?? []), marker])],
      maxRetries: card.automation?.maxAttempts ?? undefined,
      maxRuntimeSeconds: card.automation?.maxRuntimeSeconds ?? undefined,
      notes: card.notes ?? null,
      parents: card.parents ?? undefined,
      scheduledAt: card.scheduledAt ?? undefined,
      skills: card.automation?.skills ?? undefined,
      metadata: {
        automation: {
          ...(card.automation ?? {}),
          boardId: this.board,
          idempotencyKey: nativeActionKey(action.idempotencyKey),
        },
      },
    };
    if (dryRun) return { action, payload, status: "planned" };
    const recovery = this.recovery;
    try {
      const result = await this.call("workboard.cards.create", payload);
      return { action, card: result.card, status: "created" };
    } catch (error) {
      if (!payload.parents?.length || !CARD_LINK_LIMIT_ERROR.test(error?.message ?? "")) throw error;
      // The board keeps at most 50 dependency links on a card, and a parent
      // gains one per child. On V (2026-11-04) DL-1104-11 had 80 items: the
      // plan card took 50 brief cards and the 51st was refused on every pass.
      // Parents only draw lineage (Night Shift creates a card once its
      // dependencies are done), so the card is created without the full ones.
      // The board rolled the refused create back, so no recovery read is due.
      this.recovery = recovery;
      const full = new Set((await this.listCards({ cardIds: payload.parents }))
        .filter((parent) => dependencyLinkCount(parent) >= WORKBOARD_CARD_LINKS_LIMIT)
        .map((parent) => parent.id));
      const unlinked = full.size ? payload.parents.filter((id) => full.has(id)) : payload.parents;
      const parents = payload.parents.filter((id) => !unlinked.includes(id));
      const result = await this.call("workboard.cards.create", {
        ...payload,
        parents: parents.length ? parents : undefined,
        metadata: { ...payload.metadata, automation: { ...payload.metadata.automation, unlinkedParents: unlinked } },
      });
      return { action, card: result.card, status: "created" };
    }
  }

  async moveCard(id, status, position) {
    const result = await this.call("workboard.cards.move", { id, position, status });
    return result.card;
  }

  async updateCard(id, patch) {
    const result = await this.call("workboard.cards.update", { id, patch });
    return result.card;
  }

  // The native board refuses to dispatch a card whose failureCount exceeds its
  // maxRetries, and releasing it does not clear the count. A retried card that
  // had already failed past that budget sat in ready, never started, and went
  // back to blocked on the next repair pass. Reassign is the board's own reset.
  async resetCardFailures(id, reason) {
    const result = await this.call("workboard.cards.reassign", {
      id,
      resetFailures: true,
      ...(reason ? { reason } : {}),
    });
    return result.card;
  }

  async releaseCard(id, status) {
    const result = await this.call("workboard.cards.release", { id, status });
    return result.card;
  }

  // model: the provider/model Night Shift's own setting names for these cards
  // (agent-model.mjs). Without it the cards run on the Gateway's default model
  // and the request is the same as before the setting existed.
  async dispatch(maxStarts = 1, { cardIds, cards = null, model = null } = {}) {
    let scopedCardIds = uniqueCardIds(cardIds);
    if (scopedCardIds.length === 0) {
      throw new Error("Night Shift dispatch requires an explicit non-empty card scope");
    }
    if (!Number.isSafeInteger(maxStarts) || maxStarts < 1) throw new Error("maxStarts must be a positive integer");
    const admission = this.dispatchAdmission;
    const check = (n) => admission ? admission.check(n) : n;
    let pinFailures = [];
    const defer = (retryAfterMs = null) => ({ deferred: true, retryAfterMs, started: [], startFailures: pinFailures });
    const permitted = check(Math.min(maxStarts, scopedCardIds.length));
    if (!permitted) return defer();
    const budget = this.reserveStartBudget(permitted);
    if (budget.starts === 0) return defer(budget.retryAfterMs);
    if (model) {
      ({ cardIds: scopedCardIds, failures: pinFailures } = await this.pinSessionModel({
        cardIds: scopedCardIds, cards, model, starts: budget.starts,
      }));
      if (scopedCardIds.length === 0) {
        if (!pinFailures.length) return defer();
        return { deferred: false, retryAfterMs: null, started: [], startFailures: pinFailures };
      }
    }
    const limit = check(Math.min(budget.starts, scopedCardIds.length));
    if (!limit) return defer();
    if (!admission) return this.dispatchScoped(scopedCardIds, limit, pinFailures);

    // Workboard still chooses the eligible card within the project. Wait
    // for its receipt and remove that card before checking the next send.
    const started = [];
    const startFailures = [...pinFailures];
    while (started.length < limit && scopedCardIds.length && check(1)) {
      const result = await this.dispatchScoped(scopedCardIds, 1, []);
      if (result.deferred) break;
      started.push(...result.started);
      startFailures.push(...result.startFailures);
      if (result.startFailures.length || !result.started.length) {
        return { deferred: false, retryAfterMs: null, started, startFailures };
      }
      scopedCardIds = scopedCardIds.filter(id => id !== result.started[0].cardId);
    }
    return { deferred: started.length === 0, retryAfterMs: null, started, startFailures };
  }

  async dispatchScoped(scopedCardIds, maxStarts, pinFailures) {
    const admission = this.dispatchAdmission;
    const params = { boardId: this.board, cardIds: scopedCardIds, maxStarts };
    let reservation, result;
    const beforeSend = admission && (() => {
      reservation = admission.reserve(params.maxStarts);
      if (!reservation) return false;
      params.maxStarts = reservation.starts;
      return true;
    });
    try {
      result = await this.call("workboard.cards.dispatchWithOptions", params, beforeSend);
      if (result === RPC_DEFERRED) return { deferred: true, retryAfterMs: null, started: [], startFailures: pinFailures };
      const allowed = new Set(scopedCardIds);
      if (admission && (!Array.isArray(result.started) || result.started.length > params.maxStarts)) {
        throw new Error("Invalid native dispatch start count");
      }
      for (const entry of result.started ?? []) {
        if (!allowed.delete(entry.cardId) || !entry.sessionKey || !entry.runId) {
          throw new Error("Native scoped dispatch returned a card outside the requested scope or missing Session evidence");
        }
      }
      reservation?.settle(result.started.length);
    } catch (error) {
      // A timeout or invalid receipt is not evidence that nothing started.
      // Retain the full charge and reconcile these cards before trying again.
      if (reservation) {
        reservation.settle(null);
        this.requestRecovery("changed", { cardIds: scopedCardIds });
      }
      throw error;
    }
    return {
      ...result,
      deferred: false,
      retryAfterMs: null,
      started: result.started ?? [],
      startFailures: [...pinFailures, ...(result.startFailures ?? [])],
    };
  }

  // Pins the model on the session of each card the board may start in this
  // dispatch, and narrows the scope to those cards so none starts unpinned.
  // The board starts at most `starts` cards and tries at most twice as many
  // (dispatcher.ts maxAttempts), in its own start order, so only those are
  // pinned: a project with 80 ready cards pins a few per pass, not 80.
  //
  // The Workboard's batch dispatch takes no model (only its single-card start
  // does, and only for that run). sessions.patch is the Gateway's per-session
  // selection, the one /model makes, and it stays for every later turn.
  async pinSessionModel({ cardIds, cards, model, starts }) {
    await this.assertSessionScopedModelSelection();
    const known = new Map((cards ?? []).map((card) => [card.id, card]));
    const missing = cardIds.filter((id) => !known.has(id));
    if (missing.length) for (const card of await this.listCards({ cardIds: missing })) known.set(card.id, card);
    const ordered = cardIds.map((id) => known.get(id)).filter(Boolean).toSorted(workboardStartOrder);
    const pinned = [];
    const failures = [];
    for (const card of ordered.slice(0, starts * 2)) {
      const key = workboardSessionKeyForCard(card);
      if (this.pinnedSessionModels.get(key) === model) {
        pinned.push(card.id);
        continue;
      }
      try {
        const result = await this.call("sessions.patch", { key, model },
          this.dispatchAdmission && (() => this.dispatchAdmission.check(1) > 0));
        if (result === RPC_DEFERRED) break;
        this.pinnedSessionModels.set(key, model);
        pinned.push(card.id);
      } catch (error) {
        this.pinnedSessionModels.delete(key);
        failures.push({ cardId: card.id, title: card.title, error: `Night Shift model ${model} could not be set on the card's session: ${error?.message ?? error}` });
      }
    }
    return { cardIds: pinned, failures };
  }

  // With the Gateway's default modelSelectionScope ("effective"), a model an
  // admin client selects on a session is also written to the agent's or the
  // global default model. Night Shift connects as an admin, so pinning there
  // would move V's own default to Night Shift's model. Refuse unless selections
  // stay on the session, as V configures it.
  async assertSessionScopedModelSelection() {
    if (!this.configPath) throw new Error("OPENCLAW_CONFIG_PATH is required to set Night Shift's model");
    const config = JSON.parse(await readFile(this.configPath, "utf8"));
    const scope = config.agents?.defaults?.modelSelectionScope;
    if (scope !== "session") {
      throw new Error(`Night Shift model needs agents.defaults.modelSelectionScope "session" on the Gateway (found ${JSON.stringify(scope ?? null)}); otherwise pinning a card's session would also change the Gateway's default model`);
    }
  }

  reserveStartBudget(requested) {
    const current = this.now();
    if (this.startWindowAt === null || current >= this.startWindowAt + this.startIntervalMs) {
      this.startWindowAt = current;
      this.startsInWindow = 0;
    }
    const available = Math.max(0, this.startBurst - this.startsInWindow);
    const starts = Math.min(requested, available);
    this.startsInWindow += starts;
    return {
      starts,
      retryAfterMs: starts > 0 ? null : Math.max(0, this.startWindowAt + this.startIntervalMs - current),
    };
  }

  async getSession(sessionKey, { limit = 300 } = {}) {
    if (!sessionKey) throw new Error("A native Workboard session key is required");
    return this.call("sessions.get", { key: sessionKey, limit });
  }

  // How the Gateway says one run of a card's Session ended. The Workboard keeps
  // no reason for a blocked attempt; the Gateway's task registry does. Returns
  // null when the Gateway holds no entry for that run.
  async getRunOutcome({ sessionKey, runId }) {
    if (!sessionKey || !runId) return null;
    const result = await this.call("tasks.list", { sessionKey, limit: 20 });
    const task = (result?.tasks ?? []).find((entry) => entry?.runId === runId || entry?.sourceId === runId);
    if (!task) return null;
    return {
      status: task.status ?? null,
      error: task.error ?? null,
      endedAt: task.endedAt ?? null,
      startedAt: task.startedAt ?? null,
      updatedAt: task.updatedAt ?? null,
    };
  }

  async completeCard(id, input = {}) {
    const result = await this.call("workboard.cards.complete", { id, ...input });
    return result.card;
  }

  async blockCard(id, input = {}) {
    const result = await this.call("workboard.cards.block", { id, ...input });
    return result.card;
  }

  async getSkillsStatus(agentId) {
    if (!agentId) throw new Error("An Agent id is required for Skill preflight");
    return this.call("skills.status", { agentId });
  }

  // How long the Gateway's main event loop takes to answer. last-heartbeat
  // returns one value the Gateway keeps in memory (system.ts: state.lastHeartbeat),
  // so its round trip is the wait behind whatever else the loop is doing, and
  // it costs the Gateway nothing. Not `health`: called every 100 ms it took
  // about 35% of the main thread on V (2026-10-06). Not the Worker pool's
  // status: Night Shift's cards run on Codex, not in the pool, and the probe
  // failed closed whenever the pool plugin was off.
  async probeGatewayCapacity() {
    const started = this.now();
    await this.call("last-heartbeat", {});
    return { latencyMs: Math.max(0, this.now() - started) };
  }

  onChange(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  // The Gateway going away and coming back: { type: "shutdown", reason,
  // restartExpectedMs } | { type: "disconnected" } | { type: "connected", bootId }.
  onGatewayLifecycle(listener) {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  get bootId() {
    return this.rpcClient?.bootId ?? null;
  }

  async connect() {
    if (this.runner) return;
    const client = await this.ensureRpcClient();
    await client.ensureConnected();
  }

  async call(method, params, beforeSend) {
    // A failed mutation can leave the local card cache stale, so both transports
    // mark the next read for recovery. Marking only the persistent client left
    // the CLI transport silently inconsistent.
    try {
      return await this.invoke(method, params, beforeSend);
    } catch (error) {
      if (MUTATION_METHOD.test(method)) {
        const target = params?.id ?? params?.cardId;
        this.requestRecovery("changed", { cardIds: typeof target === "string" && target ? [target] : [] });
      }
      throw error;
    }
  }

  async invoke(method, params, beforeSend) {
    if (!this.gatewayUrl) throw new Error("NIGHTSHIFT_GATEWAY_URL is required");
    if (!this.configPath) throw new Error("OPENCLAW_CONFIG_PATH is required");
    if (!this.runner) {
      const client = await this.ensureRpcClient();
      return await client.request(method, params, beforeSend);
    }
    const config = JSON.parse(await readFile(this.configPath, "utf8"));
    const token = config.gateway?.auth?.token;
    if (!token) throw new Error("Gateway auth token is missing from the configured file");
    if (beforeSend && !beforeSend()) return RPC_DEFERRED;
    const args = [
      ...(this.entry ? [this.entry] : []),
      "gateway",
      "call",
      method,
      "--params",
      JSON.stringify(params),
      "--json",
      "--timeout",
      String(this.rpcTimeoutMs),
    ];
    const output = await this.runner(this.command, args, {
      ...this.env,
      OPENCLAW_GATEWAY_TOKEN: token,
      OPENCLAW_GATEWAY_URL: this.gatewayUrl,
    });
    return typeof output === "string" ? JSON.parse(output) : output;
  }

  async ensureRpcClient(token = null) {
    if (this.rpcClient) return this.rpcClient;
    if (!this.rpcClientPromise) this.rpcClientPromise = this.createRpcClient(token).finally(() => { this.rpcClientPromise = null; });
    return this.rpcClientPromise;
  }

  async createRpcClient(token) {
    let resolvedToken = token;
    if (!resolvedToken) {
      if (!this.configPath) throw new Error("OPENCLAW_CONFIG_PATH is required");
      const config = JSON.parse(await readFile(this.configPath, "utf8"));
      resolvedToken = config.gateway?.auth?.token;
    }
    if (!resolvedToken) throw new Error("Gateway auth token is missing from the configured file");
    const gateway = new URL(this.gatewayUrl);
    if (!gatewayEndpointIsPrivate(gateway)) {
      throw new Error("Night Shift Workboard Gateway must use loopback, Tailscale, or secure WebSocket transport");
    }
    const client = this.rpcClientFactory({
      entry: this.entry,
      env: this.env,
      gatewayUrl: this.gatewayUrl,
      requestTimeoutMs: this.rpcTimeoutMs,
      token: resolvedToken,
    });
    this.rpcEventUnsubscribe = client.onEvent((event) => {
      const lifecycle = gatewayLifecycle(event, client.bootId ?? null);
      if (lifecycle) {
        for (const listener of this.lifecycleListeners) {
          try {
            listener(lifecycle);
          } catch {
            // A lifecycle observer must not break the shared connection.
          }
        }
      }
      if (event?.event !== "plugin.workboard.changed" && event?.event !== "nightshift.gateway.reconnected") return;
      if (event.event === "nightshift.gateway.reconnected") this.requestRecovery("changed", { delayMs: this.reconnectRecoveryDelayMs });
      for (const listener of this.changeListeners) {
        try {
          listener(event.payload ?? {});
        } catch {
          // A scheduling observer must not break the shared connection.
        }
      }
    });
    this.rpcClient = client;
    return client;
  }

  get connected() {
    return this.runner ? true : this.rpcClient?.connected === true;
  }

  async close() {
    this.rpcEventUnsubscribe?.();
    this.rpcEventUnsubscribe = null;
    await this.rpcClient?.close?.();
    this.rpcClient = null;
  }
}

function gatewayLifecycle(event, bootId = null) {
  const payload = event?.payload ?? {};
  if (event?.event === "shutdown") {
    return {
      type: "shutdown",
      reason: typeof payload.reason === "string" ? payload.reason : null,
      restartExpectedMs: Number.isFinite(payload.restartExpectedMs) ? payload.restartExpectedMs : null,
    };
  }
  if (event?.event === "gateway.suspension") {
    return payload.phase === "accepting" ? { type: "accepting", bootId } : { type: "suspended", phase: payload.phase ?? null };
  }
  if (event?.event === "nightshift.gateway.disconnected") return { type: "disconnected" };
  if (event?.event === "nightshift.gateway.connected" && payload.bootId) return { type: "connected", bootId: payload.bootId };
  return null;
}

function gatewayEndpointIsPrivate(gateway) {
  if (gateway.protocol === "wss:") return true;
  if (["127.0.0.1", "localhost", "[::1]"].includes(gateway.hostname)) return true;
  const octets = gateway.hostname.split(".").map(Number);
  return gateway.protocol === "ws:"
    && octets.length === 4
    && octets.every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
    && octets[0] === 100
    && octets[1] >= 64
    && octets[1] <= 127;
}

function uniqueCardIds(cardIds) {
  if (!Array.isArray(cardIds)) return [];
  return [...new Set(cardIds
    .filter((id) => typeof id === "string" && id.trim())
    .map((id) => id.trim()))];
}

function dispatchInterval(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 60_000) {
    throw new Error("startIntervalMs must be an integer between 0 and 60000");
  }
  return parsed;
}

function dispatchBurst(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 36) {
    throw new Error("startBurst must be an integer between 1 and 36");
  }
  return parsed;
}

// The native board's limit and refusal (`appendLinkPreservingDependencies`).
export const WORKBOARD_CARD_LINKS_LIMIT = 50;
const CARD_LINK_LIMIT_ERROR = /card link limit reached/i;

function dependencyLinkCount(card) {
  return (card.metadata?.links ?? []).filter((link) => link.type === "parent" || link.type === "child").length;
}

const MUTATION_METHOD = /^workboard\.cards\.(create|dispatchWithOptions|complete|block|release|move|update|reassign)$/;

function readChunk(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_000) {
    throw new Error("readChunkSize must be an integer between 1 and 2000");
  }
  return parsed;
}

function boundedMs(value, name, max) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) {
    throw new Error(`${name} must be an integer between 0 and ${max}`);
  }
  return parsed;
}

function chunk(values, size) {
  const chunks = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

function positiveTimeout(value) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1_000 || parsed > 120_000) {
    throw new Error("rpcTimeoutMs must be an integer between 1000 and 120000");
  }
  return parsed;
}

export function gatewayIdempotencyLabel(key) {
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 20);
  return `nightshift-action:${digest}`;
}

function approvalCard(action) {
  return {
    title: `${action.instanceId}｜${action.contentItemId ? `${action.contentItemId}｜` : ""}审批 ${action.stageId}`,
    status: "review",
    labels: [
      `instance:${action.instanceId}`,
      `stage:${action.stageId}`,
      ...(action.contentItemId ? [`content-item:${action.contentItemId}`] : []),
      "nightshift:approval",
    ],
    automation: { approval: action.approval, contentItemId: action.contentItemId ?? null, instanceId: action.instanceId, stageId: action.stageId },
  };
}

export function gatewayRpcFailureDetail(error, token) {
  let detail = String(error?.stderr ?? "").trim();
  try {
    const payload = JSON.parse(String(error?.stdout ?? ""));
    if (payload.ok === false && typeof payload.error?.message === "string") detail = payload.error.message;
  } catch { /* Older CLI versions report errors on stderr. */ }
  if (typeof token === "string" && token) detail = detail.replaceAll(token, "[redacted]");
  return detail.slice(0, 2000);
}
