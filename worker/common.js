'use strict';
/**
 * Shared helpers for the booking worker and the reconciliation worker.
 */
const crypto = require('crypto');
const Redis = require('ioredis');
const { Pool } = require('pg');

const DEFAULT_CONFIG = {
  routing_mode: process.env.ROUTING_MODE || 'predictive',
  idempotency: process.env.IDEMPOTENCY_MODE || 'ledger', // none | cache | ledger
  reconciler: (process.env.ENABLE_RECONCILER || 'true') === 'true',
  chaos_rate: process.env.ENABLE_CHAOS === 'true' ? parseFloat(process.env.CHAOS_RATE || '0.10') : 0,
};

const redis = new Redis(process.env.REDIS_URL || 'redis://redis:6379', { maxRetriesPerRequest: 3 });
const pg = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://btp:btp@postgres:5432/btp',
  max: parseInt(process.env.PG_POOL_SIZE || '20', 10),
});

let config = { ...DEFAULT_CONFIG };
async function refreshConfig() {
  try {
    const raw = await redis.get('btp:config');
    if (raw) config = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
  } catch (e) {
    /* keep last known config */
  }
  return config;
}
function getConfig() {
  return config;
}
setInterval(refreshConfig, 1000).unref();

/**
 * Simulated booking work. CPU-bound on purpose (chained SHA-256) so that the Docker CPU
 * limits (0.25 / 0.5 / 1.0 cores) translate into genuinely different service capacities.
 */
const CPU_WORK_HASHES = parseInt(process.env.CPU_WORK_HASHES || '2500', 10);
function cpuWork(seed, n = CPU_WORK_HASHES) {
  let h = Buffer.from(String(seed));
  for (let i = 0; i < n; i++) h = crypto.createHash('sha256').update(h).digest();
  return h.toString('hex');
}
const IO_LATENCY_MS = parseInt(process.env.IO_LATENCY_MS || '5', 10); // e.g. a downstream inventory call
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Deterministic chaos decision so every configuration sees the *same* crash set. */
function shouldCrash(key, attempt, rate) {
  if (!rate || rate <= 0) return false;
  const d = crypto.createHash('md5').update(`${key}:${attempt}`).digest();
  return d.readUInt32BE(0) / 2 ** 32 < rate;
}

function bookingRef(hex) {
  return `BK-${hex.slice(0, 12).toUpperCase()}`;
}

module.exports = { redis, pg, refreshConfig, getConfig, cpuWork, sleep, IO_LATENCY_MS, shouldCrash, bookingRef };
