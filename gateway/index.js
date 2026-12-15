/**
 * API Gateway - Layer 1: Short-Horizon Predictive Router
 *
 * ROUTING_MODE (env default, overridable at runtime via POST /admin/config):
 *   round_robin : cycles worker-1 -> worker-2 -> worker-3 blindly
 *   least_conn  : picks the worker with the fewest in-flight requests
 *   predictive  : every 5 s the gateway sends its own recent traffic history to the
 *                 XGBoost /predict service (background poll - live requests never wait
 *                 on ML). When the forecast for the *next* 5 s window exceeds the burst
 *                 threshold, routing weights shift toward the high-capacity worker-3
 *                 (70%+) and away from worker-1 BEFORE its queue saturates.
 *
 * Shared runtime config lives in Redis key `btp:config` so workers and the reconciler
 * see the same idempotency / chaos / reconciler settings without container restarts.
 */
'use strict';
const express = require('express');
const { Pool: HttpPool } = require('undici');
const Redis = require('ioredis');
const { Pool: PgPool } = require('pg');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '8080', 10);
const WORKERS = (process.env.WORKERS || 'http://worker-1:3000,http://worker-2:3000,http://worker-3:3000')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const WORKER_NAMES = WORKERS.map((u, i) => `worker-${i + 1}`);
const PREDICTOR_URL = process.env.PREDICTOR_URL || 'http://predictor:8000';
const WINDOW_MS = parseInt(process.env.FORECAST_WINDOW_MS || '5000', 10);
const CALM_WEIGHTS = parseWeights(process.env.CALM_WEIGHTS || '0.3333,0.3333,0.3334');
const BURST_WEIGHTS = parseWeights(process.env.BURST_WEIGHTS || '0.05,0.25,0.70');
const PREDICTIVE_POLICY = process.env.PREDICTIVE_POLICY || 'wlc'; // wlc = weighted least-conn, wrr = smooth weighted RR
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.UPSTREAM_TIMEOUT_MS || '15000', 10);

const DEFAULT_CONFIG = {
  routing_mode: process.env.ROUTING_MODE || 'predictive', // round_robin | least_conn | predictive
  idempotency: process.env.IDEMPOTENCY_MODE || 'ledger', // none | cache | ledger
  reconciler: (process.env.ENABLE_RECONCILER || 'true') === 'true',
  chaos_rate: process.env.ENABLE_CHAOS === 'true' ? parseFloat(process.env.CHAOS_RATE || '0.10') : 0,
  forecast_scale: parseFloat(process.env.FORECAST_SCALE || '1'),
  burst_low_rps: parseFloat(process.env.BURST_LOW_RPS || '150'), // weights start shifting here
  burst_high_rps: parseFloat(process.env.BURST_HIGH_RPS || '230'), // fully shifted (70%+ to worker-3) here
};

function parseWeights(s) {
  const w = s.split(',').map(Number);
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

const redis = new Redis(process.env.REDIS_URL || 'redis://redis:6379', { maxRetriesPerRequest: 3 });
const pg = new PgPool({ connectionString: process.env.DATABASE_URL || 'postgres://btp:btp@postgres:5432/btp', max: 5 });

let config = { ...DEFAULT_CONFIG };

async function loadConfig() {
  try {
    const raw = await redis.get('btp:config');
    if (raw) config = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
    else await redis.set('btp:config', JSON.stringify(config));
  } catch (e) {
    console.error('[gateway] config load failed:', e.message);
  }
}

// ---------------------------------------------------------------------------
// Upstream pools + router state
// ---------------------------------------------------------------------------
const pools = WORKERS.map(
  (url) =>
    new HttpPool(url, {
      connections: 512,
      pipelining: 1,
      keepAliveTimeout: 30_000,
      headersTimeout: UPSTREAM_TIMEOUT_MS,
      bodyTimeout: UPSTREAM_TIMEOUT_MS,
    })
);
const inflight = WORKERS.map(() => 0);
const routed = WORKERS.map(() => 0);
const errors = WORKERS.map(() => 0);
let rrCursor = 0;
const wrrCurrent = WORKERS.map(() => 0);

// forecast state
let weights = [...CALM_WEIGHTS];
let history = []; // completed windows: request counts (live units)
let curCount = 0;
let curBytes = 0;
let lastAvgBytes = 0;
let lastTraceTs = null; // NASA trace timestamp seen in payloads (for hour-of-day feature)
let lastForecast = { predicted_rps: 0, predicted_requests_next_window: 0, source: 'none', at: null };
let burstIntensity = 0;
const forecastLog = []; // [{t, actual_rps_prev_window, predicted_rps_next, intensity, weights}]

function pickRoundRobin() {
  const i = rrCursor % WORKERS.length;
  rrCursor = (rrCursor + 1) % WORKERS.length;
  return i;
}

function pickLeastConn() {
  let best = -1;
  let bestVal = Infinity;
  // rotate the start point so ties are broken round-robin
  for (let k = 0; k < WORKERS.length; k++) {
    const i = (rrCursor + k) % WORKERS.length;
    if (inflight[i] < bestVal) {
      bestVal = inflight[i];
      best = i;
    }
  }
  rrCursor = (rrCursor + 1) % WORKERS.length;
  return best;
}

function pickSmoothWeightedRR() {
  // nginx smooth weighted round-robin
  let total = 0;
  let best = 0;
  for (let i = 0; i < WORKERS.length; i++) {
    wrrCurrent[i] += weights[i];
    total += weights[i];
    if (wrrCurrent[i] > wrrCurrent[best]) best = i;
  }
  wrrCurrent[best] -= total;
  return best;
}

function pickWeightedLeastConn() {
  // minimise (in-flight + 1) / weight  -> forecast-driven weights decide how much
  // queue each worker is *allowed* to build relative to the others.
  let best = 0;
  let bestScore = Infinity;
  for (let k = 0; k < WORKERS.length; k++) {
    const i = (rrCursor + k) % WORKERS.length;
    const score = (inflight[i] + 1) / Math.max(weights[i], 1e-6);
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  rrCursor = (rrCursor + 1) % WORKERS.length;
  return best;
}

function pickWorker() {
  switch (config.routing_mode) {
    case 'round_robin':
      return pickRoundRobin();
    case 'least_conn':
      return pickLeastConn();
    case 'predictive':
      return PREDICTIVE_POLICY === 'wrr' ? pickSmoothWeightedRR() : pickWeightedLeastConn();
    default:
      return pickRoundRobin();
  }
}

// ---------------------------------------------------------------------------
// Background forecast loop (every 5 s)
// ---------------------------------------------------------------------------
function traceHour() {
  const d = lastTraceTs ? new Date(lastTraceTs * 1000) : new Date();
  return lastTraceTs ? d.getUTCHours() + d.getUTCMinutes() / 60 : d.getHours() + d.getMinutes() / 60;
}

function applyForecast(predRps) {
  const lo = config.burst_low_rps;
  const hi = Math.max(config.burst_high_rps, lo + 1);
  burstIntensity = Math.min(1, Math.max(0, (predRps - lo) / (hi - lo)));
  weights = CALM_WEIGHTS.map((c, i) => c * (1 - burstIntensity) + BURST_WEIGHTS[i] * burstIntensity);
}

async function forecastTick() {
  // close the current window
  const prevAvgBytes = lastAvgBytes;
  history.push(curCount);
  lastAvgBytes = curCount > 0 ? curBytes / curCount : lastAvgBytes;
  if (history.length > 120) history = history.slice(-120);
  const actualRps = curCount / (WINDOW_MS / 1000);
  curCount = 0;
  curBytes = 0;

  if (config.routing_mode !== 'predictive') return;
  try {
    const res = await fetch(`${PREDICTOR_URL}/predict`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        history: history.slice(-12),
        avg_bytes_prev: prevAvgBytes,
        hour: traceHour(),
        scale: config.forecast_scale || 1,
      }),
      signal: AbortSignal.timeout(1000),
    });
    const f = await res.json();
    lastForecast = { ...f, at: Date.now() };
    delete lastForecast.features;
    applyForecast(f.predicted_rps);
    forecastLog.push({
      t: Date.now(),
      actual_rps_prev_window: actualRps,
      predicted_rps_next: f.predicted_rps,
      intensity: burstIntensity,
      weights: weights.map((w) => +w.toFixed(3)),
    });
    if (forecastLog.length > 2000) forecastLog.shift();
  } catch (e) {
    // predictor unavailable -> fall back to calm weights (degrades to weighted least-conn)
    lastForecast = { ...lastForecast, source: `error: ${e.message}`, at: Date.now() };
  }
}
setInterval(forecastTick, WINDOW_MS);
setInterval(loadConfig, 2000);

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json({ limit: '256kb' }));

app.get('/health', (req, res) => res.json({ ok: true, workers: WORKER_NAMES, mode: config.routing_mode }));

async function proxy(req, res) {
  const i = pickWorker();
  inflight[i]++;
  routed[i]++;
  curCount++;
  const body = req.body || {};
  if (typeof body.bytes === 'number') curBytes += body.bytes;
  if (typeof body.trace_ts === 'number') lastTraceTs = body.trace_ts;
  const headers = { 'content-type': 'application/json' };
  for (const h of ['idempotency-key', 'x-attempt', 'x-request-id']) {
    if (req.headers[h]) headers[h] = req.headers[h];
  }
  try {
    const up = await pools[i].request({
      path: req.originalUrl,
      method: req.method,
      headers,
      body: JSON.stringify(body),
    });
    const text = await up.body.text();
    res.status(up.statusCode);
    res.set('content-type', up.headers['content-type'] || 'application/json');
    res.set('x-routed-worker', WORKER_NAMES[i]);
    res.send(text);
  } catch (e) {
    // worker crashed / reset the connection mid-flight
    errors[i]++;
    res.status(502).set('x-routed-worker', WORKER_NAMES[i]).json({ error: 'UPSTREAM_FAILURE', worker: WORKER_NAMES[i], detail: e.code || e.message });
  } finally {
    inflight[i]--;
  }
}

app.post('/api/reserve', proxy);

// ---- admin / benchmark endpoints -------------------------------------------
app.get('/admin/config', (req, res) => res.json(config));

app.post('/admin/config', async (req, res) => {
  config = { ...config, ...(req.body || {}) };
  await redis.set('btp:config', JSON.stringify(config));
  if (config.routing_mode !== 'predictive') weights = [...CALM_WEIGHTS];
  res.json(config);
});

// seed the forecaster with traffic that preceded the replay slice (so the model has 60 s of context)
app.post('/admin/seed_history', (req, res) => {
  const b = req.body || {};
  if (Array.isArray(b.history)) history = b.history.map(Number).slice(-120);
  if (typeof b.avg_bytes_prev === 'number') lastAvgBytes = b.avg_bytes_prev;
  if (typeof b.trace_ts === 'number') lastTraceTs = b.trace_ts;
  res.json({ ok: true, history_len: history.length });
});

app.post('/admin/reset', async (req, res) => {
  try {
    await pg.query('TRUNCATE ledger_transactions, bookings, dead_letter_queue');
    await redis.flushdb();
    await redis.set('btp:config', JSON.stringify(config));
    history = [];
    curCount = 0;
    curBytes = 0;
    lastTraceTs = null;
    weights = [...CALM_WEIGHTS];
    burstIntensity = 0;
    forecastLog.length = 0;
    for (let i = 0; i < WORKERS.length; i++) {
      routed[i] = 0;
      errors[i] = 0;
      wrrCurrent[i] = 0;
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/admin/router', (req, res) => {
  res.json({
    mode: config.routing_mode,
    policy: PREDICTIVE_POLICY,
    weights: Object.fromEntries(WORKER_NAMES.map((n, i) => [n, +weights[i].toFixed(3)])),
    inflight: Object.fromEntries(WORKER_NAMES.map((n, i) => [n, inflight[i]])),
    routed: Object.fromEntries(WORKER_NAMES.map((n, i) => [n, routed[i]])),
    upstream_errors: Object.fromEntries(WORKER_NAMES.map((n, i) => [n, errors[i]])),
    burst_intensity: burstIntensity,
    last_forecast: lastForecast,
    history_tail: history.slice(-12),
    forecast_log: req.query.log === '1' ? forecastLog : undefined,
  });
});

// consistency audit: duplicates / orphans / reconciliation after a run
app.get('/admin/stats', async (req, res) => {
  const expected = parseInt(req.query.expected || '0', 10);
  try {
    const b = (
      await pg.query(`
      WITH k AS (
        SELECT idempotency_key,
               COUNT(*) AS n_rows,
               COUNT(*) FILTER (WHERE status = 'COMMITTED') AS n_committed,
               COUNT(*) FILTER (WHERE status = 'PENDING')   AS n_pending
        FROM bookings GROUP BY idempotency_key)
      SELECT COUNT(*)::int                                              AS keys_with_rows,
             COUNT(*) FILTER (WHERE n_committed >= 1)::int              AS committed_keys,
             COUNT(*) FILTER (WHERE n_rows >= 2)::int                   AS duplicate_keys,
             COALESCE(SUM(n_rows - 1) FILTER (WHERE n_rows >= 2), 0)::int AS duplicate_extra_rows,
             COUNT(*) FILTER (WHERE n_pending >= 1)::int                AS keys_with_pending_rows,
             COUNT(*) FILTER (WHERE n_committed = 0 AND n_pending >= 1)::int AS pending_only_keys,
             COALESCE(SUM(n_pending), 0)::int                           AS pending_rows,
             COALESCE(SUM(n_rows), 0)::int                              AS total_rows
      FROM k`)
    ).rows[0];
    const l = (
      await pg.query(`
      SELECT COUNT(*)::int AS ledger_rows,
             COUNT(*) FILTER (WHERE status = 'COMMITTED')::int AS ledger_committed,
             COUNT(*) FILTER (WHERE status = 'PENDING')::int   AS ledger_pending,
             COUNT(*) FILTER (WHERE status = 'FAILED')::int    AS ledger_failed,
             COUNT(*) FILTER (WHERE reconciled)::int           AS ledger_reconciled
      FROM ledger_transactions`)
    ).rows[0];
    const dlq = (await pg.query('SELECT COUNT(*)::int AS n FROM dead_letter_queue')).rows[0].n;
    const crashes = parseInt((await redis.get('stats:chaos_crashes')) || '0', 10);
    const reconciledByWorker = parseInt((await redis.get('stats:reconciled')) || '0', 10);
    const ledgerKeys = await pg.query(
      `SELECT COUNT(*)::int AS n FROM ledger_transactions l
       WHERE l.status = 'PENDING'
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.idempotency_key = l.idempotency_key AND b.status='COMMITTED')`
    );

    // Orphaned = logical requests whose half-finished PENDING work was never completed
    //   baselines : PENDING rows left in `bookings` (crashed mid-flight, nobody finishes them)
    //   proposed  : PENDING rows left in the ledger after the reconciler has swept
    const orphanedKeys = b.keys_with_pending_rows + ledgerKeys.rows[0].n;
    const denom = expected > 0 ? expected : Math.max(1, b.keys_with_rows);
    const committedKeys = b.committed_keys;
    res.json({
      expected_logical_requests: expected,
      ...b,
      ...l,
      dead_letter: dlq,
      chaos_crashes: crashes,
      reconciled_total: reconciledByWorker,
      orphaned_keys: orphanedKeys,
      lost_keys: Math.max(0, denom - committedKeys - ledgerKeys.rows[0].n - l.ledger_failed),
      duplicate_pct: (100 * b.duplicate_keys) / denom,
      orphaned_pct: (100 * orphanedKeys) / denom,
      committed_pct: (100 * committedKeys) / denom,
      reconciled_pct_of_crashes: crashes > 0 ? (100 * l.ledger_reconciled) / crashes : null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

(async () => {
  await loadConfig();
  app.listen(PORT, () =>
    console.log(`[gateway] :${PORT} mode=${config.routing_mode} workers=${WORKERS.join(',')} predictor=${PREDICTOR_URL}`)
  );
})();
