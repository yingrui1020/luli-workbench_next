import os from 'node:os';
import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

function createEventLoopProbe() {
  try {
    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    return {
      readMs() {
        const p99 = Number(histogram.percentile(99)) / 1e6;
        const max = Number(histogram.max) / 1e6;
        histogram.reset();
        const value = Number.isFinite(p99) && p99 > 0 ? p99 : Number.isFinite(max) ? max : 0;
        return Math.max(0, Math.round(value));
      },
      close() {
        try {
          histogram.disable();
        } catch {}
      },
    };
  } catch {
    return null;
  }
}

function readHostMetrics(eventLoopProbe = null) {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  const load1m = os.loadavg()?.[0] || 0;
  const totalMem = Math.max(1, os.totalmem() || 1);
  let availMem = os.freemem() || 0;
  if (process.platform === 'linux') {
    try {
      const meminfo = readFileSync('/proc/meminfo', 'utf8');
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (match) availMem = Number(match[1]) * 1024;
    } catch {}
  }
  const eventLoopLagMs = eventLoopProbe ? eventLoopProbe.readMs() : 0;
  return {
    cpus,
    load1m,
    loadRatio: load1m / cpus,
    totalMem,
    availMem,
    freeMemRatio: availMem / totalMem,
    eventLoopLagMs,
  };
}

/**
 * AIMD adaptive concurrency controller that preserves the user's configured peak
 * (up to 24 lanes) while automatically throttling on model rate-limits, host
 * CPU/memory pressure, or concurrent heavy collection activity.
 */
export class AdaptiveConcurrencyController {
  constructor({
    clock = () => Date.now(),
    minConcurrency = 2,
    enableHostMetrics = true,
    metricsProvider = readHostMetrics,
    metricsTtlMs = 3000,
    rateCooldownMs = 20_000,
    transientCooldownMs = 8_000,
    rampSuccessThreshold = 3,
    rampIntervalMs = 30_000,
    collectionYieldCap = 6,
  } = {}) {
    this.clock = clock;
    this.minConcurrency = Math.max(1, minConcurrency);
    this.enableHostMetrics = enableHostMetrics;
    this._eventLoopProbe =
      enableHostMetrics && metricsProvider === readHostMetrics ? createEventLoopProbe() : null;
    this.metricsProvider =
      metricsProvider === readHostMetrics
        ? () => readHostMetrics(this._eventLoopProbe)
        : metricsProvider;
    this.metricsTtlMs = metricsTtlMs;
    this.rateCooldownMs = rateCooldownMs;
    this.transientCooldownMs = transientCooldownMs;
    this.rampSuccessThreshold = rampSuccessThreshold;
    this.rampIntervalMs = rampIntervalMs;
    this.collectionYieldCap = collectionYieldCap;
    this.rateTarget = null;
    this.cooldownUntil = 0;
    this.lastStepUpAt = 0;
    this.consecutiveSuccesses = 0;
    this.throttleCount = 0;
    this.lastThrottleReason = null;
    this.lastThrottleAt = 0;
    this.collectionBusy = false;
    this._cachedMetrics = null;
    this._cachedMetricsAt = 0;
  }

  #metrics(now) {
    if (!this.enableHostMetrics) return null;
    if (this._cachedMetrics && now - this._cachedMetricsAt < this.metricsTtlMs) {
      return this._cachedMetrics;
    }
    try {
      this._cachedMetrics = this.metricsProvider();
      this._cachedMetricsAt = now;
    } catch {
      this._cachedMetrics = null;
    }
    return this._cachedMetrics;
  }

  close() {
    this._eventLoopProbe?.close();
    this._eventLoopProbe = null;
  }

  setCollectionBusy(busy) {
    this.collectionBusy = Boolean(busy);
  }

  recordThrottle({ ceiling = 24, isRateLimit = true, reason = '' } = {}) {
    const now = this.clock();
    const max = Math.max(1, Number(ceiling) || 1);
    const floor = Math.min(max, this.minConcurrency);
    const current = this.rateTarget == null ? max : Math.min(max, this.rateTarget);
    const next = isRateLimit
      ? Math.max(floor, Math.floor(current / 2))
      : Math.max(floor, Math.floor(current * 0.75));
    this.rateTarget = next;
    this.consecutiveSuccesses = 0;
    this.throttleCount++;
    this.lastThrottleAt = now;
    this.lastThrottleReason = String(reason || (isRateLimit ? '模型限流' : '连接波动')).slice(
      0,
      200
    );
    const cooldown = isRateLimit ? this.rateCooldownMs : this.transientCooldownMs;
    this.cooldownUntil = Math.max(this.cooldownUntil, now + cooldown);
    return this.snapshot(max);
  }

  recordSuccess(ceiling = 24) {
    const now = this.clock();
    const max = Math.max(1, Number(ceiling) || 1);
    if (this.rateTarget == null || this.rateTarget >= max) {
      this.rateTarget = null;
      return this.snapshot(max);
    }
    if (now < this.cooldownUntil) return this.snapshot(max);
    this.consecutiveSuccesses++;
    if (
      this.consecutiveSuccesses >= this.rampSuccessThreshold ||
      (this.lastStepUpAt > 0 && now - this.lastStepUpAt >= this.rampIntervalMs)
    ) {
      this.rateTarget = Math.min(max, this.rateTarget + 2);
      if (this.rateTarget >= max) this.rateTarget = null;
      this.consecutiveSuccesses = 0;
      this.lastStepUpAt = now;
    }
    return this.snapshot(max);
  }

  effectiveLimit(ceiling) {
    return this.snapshot(ceiling).effective;
  }

  snapshot(ceiling) {
    const now = this.clock();
    const max = Math.max(1, Number(ceiling) || 1);
    const floor = Math.min(max, this.minConcurrency);
    const metrics = this.#metrics(now);
    let hostCap = max;
    let hostReason = null;
    if (metrics) {
      if (metrics.loadRatio >= 2.2 || metrics.freeMemRatio < 0.08) {
        hostCap = Math.max(floor, Math.floor(max * 0.25));
        hostReason = '主机高负载降速';
      } else if (metrics.loadRatio >= 1.5 || metrics.freeMemRatio < 0.14) {
        hostCap = Math.max(floor, Math.floor(max * 0.5));
        hostReason = '主机负载偏高限速';
      }
      const lagMs = Number(metrics.eventLoopLagMs) || 0;
      if (lagMs >= 3000) {
        const lagCap = Math.max(floor, Math.floor(max * 0.45));
        if (lagCap < hostCap) {
          hostCap = lagCap;
          hostReason = '主线程繁忙降速';
        }
      } else if (lagMs >= 1200) {
        const lagCap = Math.max(floor, Math.floor(max * 0.65));
        if (lagCap < hostCap) {
          hostCap = lagCap;
          hostReason = '主线程负载偏高限速';
        }
      }
    }
    const collectionCap = this.collectionBusy
      ? Math.min(max, Math.max(floor, this.collectionYieldCap))
      : max;
    // Slowly recover rateTarget automatically after a long quiet period even without new completions.
    if (
      this.rateTarget != null &&
      now >= this.cooldownUntil &&
      now - Math.max(this.lastThrottleAt, this.lastStepUpAt) >= this.rampIntervalMs * 2
    ) {
      this.rateTarget = Math.min(max, this.rateTarget + 2);
      if (this.rateTarget >= max) this.rateTarget = null;
      this.lastStepUpAt = now;
    }
    const rateCap = this.rateTarget == null ? max : Math.min(max, Math.max(floor, this.rateTarget));
    const effective = Math.max(1, Math.min(max, hostCap, collectionCap, rateCap));
    const cooldownRemainingMs = Math.max(0, this.cooldownUntil - now);
    let mode = 'full';
    let label = '正常全速';
    if (effective < max) {
      if (rateCap <= hostCap && rateCap <= collectionCap && rateCap < max) {
        mode = cooldownRemainingMs > 0 ? 'rate_limited' : 'ramping';
        label = cooldownRemainingMs > 0 ? '感知限流降速' : '限流后平稳回升';
      } else if (hostCap <= collectionCap && hostCap < max) {
        mode = 'host_pressure';
        label = hostReason || '主机负载降速';
      } else if (collectionCap < max) {
        mode = 'collection_yield';
        label = '资料采集中错峰让路';
      }
    }
    return {
      ceiling: max,
      effective,
      rateTarget: rateCap,
      hostCap,
      collectionCap,
      mode,
      label,
      cooldownRemainingMs,
      throttleCount: this.throttleCount,
      lastThrottleReason: this.lastThrottleReason,
      ...(metrics
        ? {
            loadRatio: Number(metrics.loadRatio.toFixed(2)),
            freeMemPct: Math.round(metrics.freeMemRatio * 100),
            ...(metrics.eventLoopLagMs != null
              ? { eventLoopLagMs: Math.round(metrics.eventLoopLagMs) }
              : {}),
          }
        : {}),
    };
  }
}
