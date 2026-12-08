'use strict';

class BoundedRateLimiter {
  constructor({ maxBuckets = 10000, sweepIntervalMs = 60000 } = {}) {
    this.maxBuckets = maxBuckets;
    this.buckets = new Map();
    this.timer = setInterval(() => this.sweep(), sweepIntervalMs);
    this.timer.unref();
  }

  check(key, limit, windowMs, now = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && this.buckets.size >= this.maxBuckets) {
        // Evict oldest key to keep memory strictly bounded.
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      return { allowed: false, retryAfterSec, remaining: 0 };
    }
    bucket.count += 1;
    return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, limit - bucket.count) };
  }

  sweep(now = Date.now()) {
    for (const [k, b] of this.buckets) {
      if (b.resetAt <= now) this.buckets.delete(k);
    }
  }

  close() {
    clearInterval(this.timer);
    this.buckets.clear();
  }
}

module.exports = { BoundedRateLimiter };
