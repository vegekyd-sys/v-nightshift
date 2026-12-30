// Only automatic, coalescible work may wait for the regular capacity poll.
const AUTOMATIC_TRIGGERS = new Set(["workboard.changed", "gateway.capacity", "coalesced"]);

export class WorkboardChangeScheduler {
  constructor({
    debounceMs = 100,
    minRunIntervalMs = 5_000,
    now = Date.now,
    onError = () => {},
    probeWaitMs = () => 0,
    repairIntervalMs = 300_000,
    run,
    setIntervalFn = setInterval,
    setTimeoutFn = setTimeout,
    clearIntervalFn = clearInterval,
    clearTimeoutFn = clearTimeout,
    workboard,
  }) {
    this.debounceMs = debounceMs;
    this.minRunIntervalMs = minRunIntervalMs;
    this.now = now;
    this.onError = onError;
    this.probeWaitMs = probeWaitMs;
    this.probeTimer = null;
    this.repairIntervalMs = repairIntervalMs;
    this.run = run;
    this.setIntervalFn = setIntervalFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearIntervalFn = clearIntervalFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.workboard = workboard;
    this.pending = new Set();
    this.running = false;
    this.stopped = true;
    this.debounceTimer = null;
    this.initialTimer = null;
    this.delayedTimer = null;
    this.delayedAt = null;
    this.repairTimer = null;
    this.unsubscribe = null;
    this.lastRunAt = null;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.workboard.onChange(() => this.enqueue("workboard.changed"));
    this.repairTimer = this.setIntervalFn(() => this.enqueue("repair"), this.repairIntervalMs);
    this.repairTimer.unref?.();
    this.initialTimer = this.setTimeoutFn(() => this.enqueue("startup"), 1_000);
    this.initialTimer.unref?.();
  }

  enqueue(trigger) {
    if (this.stopped) return;
    this.pending.add(trigger);
    if (this.probeTimer) {
      if (!AUTOMATIC_TRIGGERS.has(trigger)) this.probeFinished("preempted");
      return;
    }
    if (this.running || this.debounceTimer) return;
    const intervalDelay = this.lastRunAt === null ? 0 : Math.max(0, this.lastRunAt + this.minRunIntervalMs - this.now());
    this.debounceTimer = this.setTimeoutFn(() => {
      this.debounceTimer = null;
      this.flush().catch(this.onError);
    }, Math.max(this.debounceMs, intervalDelay));
    this.debounceTimer.unref?.();
  }

  enqueueAfter(trigger, delayMs) {
    if (this.stopped) return;
    const dueAt = this.now() + Math.max(0, delayMs);
    if (this.delayedTimer && this.delayedAt <= dueAt) return;
    if (this.delayedTimer) this.clearTimeoutFn(this.delayedTimer);
    this.delayedAt = dueAt;
    this.delayedTimer = this.setTimeoutFn(() => {
      this.delayedTimer = null;
      this.delayedAt = null;
      this.enqueue(trigger);
    }, Math.max(0, delayMs));
    this.delayedTimer.unref?.();
  }

  probeFinished(outcome = "observed") {
    if (!this.probeTimer) return;
    this.clearTimeoutFn(this.probeTimer);
    this.probeTimer = null;
    this.flush(outcome).catch(this.onError);
  }

  async flush(probeWait = null) {
    if (this.stopped || this.running || this.probeTimer || this.pending.size === 0) return;
    const triggers = [...this.pending];
    // A pass with a zero budget would start a full minimum interval. Wait
    // once, before taking any lock or snapshot. A timeout only runs the
    // ordinary checks, and an arriving repair or operator action runs now.
    if (!probeWait && triggers.every((trigger) => AUTOMATIC_TRIGGERS.has(trigger))) {
      const delay = this.probeWaitMs();
      if (delay > 0) {
        const timer = this.setTimeoutFn(() => {
          if (this.probeTimer === timer) this.probeFinished("timeout");
        }, Math.min(delay, 5_000));
        this.probeTimer = timer;
        timer.unref?.();
        return;
      }
    }
    this.running = true;
    this.pending.clear();
    try {
      await this.run({
        trigger: triggers.includes("repair") ? "repair" : triggers.join("+"),
        ...(probeWait ? { probeWait } : {}),
      });
    } finally {
      this.lastRunAt = this.now();
      this.running = false;
      if (this.pending.size > 0) this.enqueue("coalesced");
    }
  }

  stop() {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.probeTimer) this.clearTimeoutFn(this.probeTimer);
    this.probeTimer = null;
    if (this.debounceTimer) this.clearTimeoutFn(this.debounceTimer);
    if (this.initialTimer) this.clearTimeoutFn(this.initialTimer);
    if (this.delayedTimer) this.clearTimeoutFn(this.delayedTimer);
    if (this.repairTimer) this.clearIntervalFn(this.repairTimer);
    this.debounceTimer = null;
    this.initialTimer = null;
    this.delayedTimer = null;
    this.delayedAt = null;
    this.repairTimer = null;
    this.pending.clear();
  }
}
