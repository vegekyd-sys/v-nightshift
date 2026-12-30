// PressureGuard owns the live concurrency ceiling and every yellow/red hold.
// This second limit paces actual new launches independently of card lifetime.
// One serialized pass may span many projects, model pins and socket awaits.
export class DispatchAdmission {
  constructor({ guard, foreground, running, ready, now = Date.now, requireSignals = true }) {
    this.guard = guard;
    this.foreground = foreground;
    this.running = running;
    this.ready = ready;
    this.now = now;
    this.requireSignals = requireSignals;
    this.starts = [];
    this.restored = !foreground;
    this.pendingSince = null;
    this.inspection = null;
    this.rejectPendingProbe = false;
    this.reopenAllowance = null;
    this.lastAt = null;
    this.pass = null;
    this.balance = 0;
    this.quietSince = null;
    this.mode = "hold";
    this.reason = "no-probe";
    this.sent = 0;
    this.started = 0;
    this.acceleratedStarts = 0;
    this.deferredStarts = 0;
    this.unconfirmed = 0;
    this.rechecksHeld = 0;
    this.probeWaits = 0;
    this.probeWaitTimeouts = 0;
    this.alignedStarts = 0;
    this.latencies = [];
    this.probes = 0;
    this.overOneSecond = 0;
  }

  observeGatewayLifecycle(event, before, after) {
    // Host-thaw recovery can try the Gateway's idle check every 30 s.
    // "preparing" -> "accepting" rolls back an inspection on a busy boot.
    // Always revoke this pass. Keep the pressure history behind a closed
    // gate only for that very short case, never through drain or disconnect.
    const at = this.now();
    if (
      event.type === "suspended" &&
      event.phase === "preparing" &&
      before === "up" &&
      after.status === "holding" &&
      after.hold?.fromBootId &&
      !this.inspection &&
      this.mode !== "hold" &&
      this.pendingSince === null
    ) {
      if (this.pass) this.pass.ceiling = 0;
      this.inspection = { at, bootId: after.hold.fromBootId, reopened: null };
      return;
    }
    const check = this.inspection;
    if (
      check &&
      check.reopened === null &&
      event.type === "accepting" &&
      before === "holding" &&
      after.status === "up" &&
      event.bootId === check.bootId &&
      at >= check.at &&
      at - check.at < 500
    ) {
      check.reopened = at;
      return;
    }
    if (check || after.status !== "up" || event.type === "disconnected") this.invalidate("gateway-restart");
  }

  beginProbe() {
    // The service serializes probes. A new one supersedes a previously
    // abandoned call (a Gateway error need not reach observe()).
    this.rejectPendingProbe = false;
    this.pendingSince = this.now();
  }

  invalidate(reason) {
    if (reason === "gateway-restart" && this.pendingSince !== null) this.rejectPendingProbe = true;
    this.inspection = null;
    this.reopenAllowance = null;
    this.balance = 0;
    this.quietSince = null;
    this.mode = "hold";
    this.reason = reason;
    if (this.pass) this.pass.ceiling = 0;
  }

  // Called after each normal capacity probe, never by a health request.
  observe(pressure) {
    const at = this.now();
    const probeBegan = this.pendingSince;
    this.pendingSince = null;
    let gap = this.lastAt === null ? Infinity : at - this.lastAt;
    this.lastAt = at;
    if (Number.isFinite(pressure.lastProbe?.latencyMs)) {
      this.probes++;
      if (pressure.lastProbe.latencyMs > 1000) this.overOneSecond++;
      this.latencies.push(pressure.lastProbe.latencyMs);
      if (this.latencies.length > 180) this.latencies.shift();
    }
    const inspection = this.inspection;
    this.inspection = null;
    this.reopenAllowance = null;
    if (
      this.rejectPendingProbe ||
      (inspection &&
        (inspection.reopened === null || probeBegan === null || probeBegan < inspection.reopened || at < probeBegan))
    ) {
      return this.invalidate("gateway-restart");
    }
    const reason = this.blocker(pressure);
    const deferred = reason === "feishu-deferred";
    if (reason && !deferred) return this.invalidate(reason);
    if (!this.restored) {
      const history = this.foreground.recentStarts();
      if (!history) return this.invalidate("start-history-unavailable");
      this.starts = history;
      this.restored = true;
    }
    if (gap < 0 || gap > this.guard.probeMaxAgeMs) this.invalidate("probe-gap");
    else if (inspection) {
      // Neither the pacing clock nor the quiet clock earns the closed time.
      // The first post-reopen observation can admit at most one launch.
      const closedMs = inspection.reopened - inspection.at;
      gap = Math.max(0, gap - closedMs);
      if (this.quietSince !== null) this.quietSince += closedMs;
      this.reopenAllowance = 1;
    }
    if (deferred) {
      // A confirmed same-session follow-up is still foreground work. After
      // two minutes without fresh arrivals require another quiet minute,
      // then debit one launch per 30 s. Never carry fast credits into it.
      if (this.mode !== "deferred") {
        this.invalidate("feishu-queue");
        this.mode = "deferred";
        this.quietSince = at;
      }
      if (at - this.quietSince < 60_000) return;
      this.balance = this.reason ? 1 : Math.min(1, this.balance + gap / 30_000);
      this.reason = null;
      return;
    }
    if (this.mode === "deferred") this.invalidate("feishu-handoff");
    const quiet = this.hasHeadroom(pressure);
    if (quiet) this.quietSince ??= at;
    else this.quietSince = null;
    const fast = this.quietSince !== null && at - this.quietSince >= 60_000;
    // One initial start (including the guard's one-start recovery). Do not
    // backfill credits across a missed poll, a cooldown or an idle board.
    // Probe completion jitter cancels over a continuous interval. Clamping
    // each positive jitter to 5 s would often turn a 15 s pace into 20 s.
    const earned = this.mode === "hold" ? 0 : gap / (fast ? 10_000 : 15_000);
    this.balance = this.mode === "hold" ? 1 : Math.min(fast ? 2 : 1, this.balance + earned);
    // A downgrade can only shrink an already-open pass. Do not return a
    // second seat later just because one normal pacing interval elapsed.
    if (this.pass?.probeWait && !quiet) this.pass.ceiling = 0;
    else if (this.pass && !fast) this.pass.ceiling = Math.min(1, this.pass.ceiling);
    this.mode = fast ? "fast" : "normal";
    this.reason = null;
  }

  hasHeadroom(pressure) {
    const host = pressure.hostPressure;
    const db = pressure.agentDbPressure;
    return (
      this.foreground &&
      !this.foreground.recentHandoff?.() &&
      host?.enabled &&
      db?.level === "green" &&
      db.foregroundBusy === false &&
      db.slowAdmissions === 0 &&
      host.availableMiB > host.admissionReserveMiB + host.totalMiB * 0.05 &&
      pressure.lastProbe.latencyMs < 500 &&
      pressure.harmCeiling === null
    );
  }

  // Advisory only. A brief same-boot inspection costs the closed time, so
  // even three healthy 5s polls can be just short of one 15s credit. Let
  // the next existing probe decide. No speculative credit or additional RPC.
  probeWaitMs(intervalMs) {
    if (this.pass || !this.ready() || !["normal", "fast"].includes(this.mode)) return 0;
    const { last30s, last5m, reason } = this.limits(this.now());
    if (last30s >= 4 || last5m >= 24) return 0;
    const reopened = reason === "gateway-restart" && this.inspection?.reopened != null;
    if (!reopened && reason !== "start-pacing") return 0;
    const delay = Math.min(intervalMs, 5_000);
    if (this.balance + delay / (this.mode === "fast" ? 10_000 : 15_000) < 1) return 0;
    const pressure = this.guard.snapshot(this.running());
    return pressure.dispatchAllowed && !this.blocker(pressure) && this.hasHeadroom(pressure) ? delay : 0;
  }

  blocker(pressure) {
    const sample = pressure.lastProbe;
    if (!sample || sample.level !== "green" || pressure.holdUntil || pressure.recoveringPressure) return "pressure";
    // An elevated idle baseline can raise the guard's adaptive thresholds.
    // Never accelerate or start above the configured green boundary.
    if (!(sample.latencyMs <= this.guard.greenLatencyMs)) return "gateway-latency-yellow";
    // Measure freshness AFTER the last synchronous SQLite lookup too.
    if (this.requireSignals && !this.foreground) return "feishu-unobserved";
    const foreground = this.foreground?.read();
    if (foreground && foreground !== "feishu-deferred") return foreground;
    const at = this.now();
    const age = at - Date.parse(sample.at);
    if (!(age >= 0 && age <= this.guard.probeMaxAgeMs)) return "stale-probe";
    if (this.pendingSince !== null && at - this.pendingSince >= this.guard.greenLatencyMs) return "late-probe";
    if (this.requireSignals) {
      const db = pressure.agentDbPressure;
      const host = pressure.hostPressure;
      if (db?.level !== "green" || !(at >= Date.parse(db.at) && at - Date.parse(db.at) <= 20_000))
        return "agent-db-unobserved";
      if (
        !host?.enabled ||
        host.blocked ||
        !(at >= Date.parse(host.at) && at - Date.parse(host.at) <= this.guard.probeMaxAgeMs)
      )
        return "host-unobserved";
    }
    if (foreground === "feishu-deferred") {
      const { hostPressure: host, agentDbPressure: db } = pressure;
      if (
        !(
          sample.latencyMs < 500 &&
          pressure.harmCeiling === null &&
          db?.slowAdmissions === 0 &&
          typeof db.foregroundBusy === "boolean" &&
          host?.availableMiB > host.admissionReserveMiB + host.totalMiB * 0.05 &&
          host.ioFullAvg10 < 10 &&
          host.swapOutPagesPerSecond === 0
        )
      )
        return "feishu-queue";
      return foreground;
    }
    return null;
  }

  limits(at) {
    this.starts = this.starts.filter((t) => at - t < 300_000);
    const last30s = this.starts.filter((t) => at - t < 30_000).length;
    const last5m = this.starts.length;
    if (this.inspection) return { last30s, last5m, available: 0, reason: "gateway-restart" };
    const credits = Math.min(this.reopenAllowance ?? 2, Math.floor(this.balance + 1e-9));
    const rollingLimit = this.mode === "deferred" ? 1 : 4;
    const reason =
      this.reason ??
      (last30s >= rollingLimit ? "starts-30s" : last5m >= 24 ? "starts-5m" : credits === 0 ? "start-pacing" : null);
    return { last30s, last5m, available: reason ? 0 : Math.min(credits, rollingLimit - last30s, 24 - last5m), reason };
  }

  beginPass({ probeWait } = {}) {
    if (probeWait) this.probeWaits++;
    if (probeWait === "timeout") this.probeWaitTimeouts++;
    const n = this.running();
    const pressure = this.guard.snapshot(n);
    const ceiling = Math.min(pressure.availableStarts, this.limits(this.now()).available);
    this.pass = { running: n, ceiling, charged: 0, probeWait };
    return { targetMaxActive: pressure.targetMaxActive, availableStarts: this.check(ceiling) };
  }

  endPass() {
    this.pass = null;
  }

  check(requested) {
    if (!this.pass || this.pass.charged >= this.pass.ceiling || requested <= 0) return 0;
    // A dispatch receipt may precede the next board refresh. Never give a
    // second project the first one's seats just because the cache is old.
    const running = Math.max(this.pass.running, this.running());
    this.pass.running = running;
    const pressure = this.guard.snapshot(running);
    let reason = !this.ready() ? "gateway-unavailable" : this.blocker(pressure);
    if (reason === "feishu-deferred" && this.mode === "deferred") reason = null;
    else if (!reason && this.mode === "deferred") reason = "feishu-handoff";
    if (reason) {
      this.rechecksHeld++;
      this.invalidate(reason);
      return 0;
    }
    // An aligned pass started with no budget. Do not use it to add work
    // during a reply or after headroom has declined, even on green.
    if (this.pass.probeWait && !this.hasHeadroom(pressure)) {
      this.rechecksHeld++;
      this.pass.ceiling = 0;
      return 0;
    }
    return Math.min(
      requested,
      this.pass.ceiling - this.pass.charged,
      pressure.availableStarts,
      this.limits(this.now()).available,
    );
  }

  // Called synchronously at the transport boundary. The pass cannot reuse
  // the reservation while awaiting its receipt. A lost reply spends all
  // reserved starts and fences this pass until the next board reconciliation.
  reserve(requested) {
    const starts = this.check(requested);
    if (!starts) return null;
    const pass = this.pass;
    const accelerated = this.mode === "fast";
    const deferred = this.mode === "deferred";
    pass.charged += starts;
    this.sent++;
    return {
      starts,
      settle: (confirmed) => {
        const charged = confirmed ?? starts;
        if (confirmed === null) {
          this.unconfirmed += starts;
          pass.ceiling = 0;
        } else {
          pass.charged -= starts - confirmed;
          this.started += confirmed;
          if (pass.probeWait === "observed") this.alignedStarts += confirmed;
          if (accelerated) this.acceleratedStarts += confirmed;
          if (deferred) this.deferredStarts += confirmed;
        }
        if (charged && this.reopenAllowance !== null) this.reopenAllowance = 0;
        pass.running += charged;
        this.guard.consumeStarts(charged);
        this.balance = Math.max(0, this.balance - charged);
        for (let i = 0; i < charged; i++) this.starts.push(this.now());
      },
    };
  }

  snapshot() {
    const values = this.latencies.toSorted((a, b) => a - b);
    const pct = (p) => values[Math.ceil(p * values.length) - 1] ?? null;
    return {
      mode: this.inspection ? "hold" : this.mode,
      ...this.limits(this.now()),
      sent: this.sent,
      started: this.started,
      acceleratedStarts: this.acceleratedStarts,
      deferredStarts: this.deferredStarts,
      unconfirmed: this.unconfirmed,
      rechecksHeld: this.rechecksHeld,
      probeWaits: this.probeWaits,
      probeWaitTimeouts: this.probeWaitTimeouts,
      alignedStarts: this.alignedStarts,
      gateway: { samples: this.probes, overOneSecond: this.overOneSecond },
      recentGateway: {
        samples: values.length,
        overOneSecond: values.filter((v) => v > 1000).length,
        p50: pct(0.5),
        p95: pct(0.95),
        p99: pct(0.99),
      },
    };
  }
}
