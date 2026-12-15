'use strict';
/**
 * Booking / Transaction worker  -  POST /api/reserve
 *
 * Idempotency modes (shared runtime config `btp:config`.idempotency):
 *   none   : baseline - write booking PENDING -> do work -> mark COMMITTED. No dedup at all.
 *   cache  : "basic cache" - Redis SET NX EX 10 lock only, no durable ledger, no reconciler.
 *   ledger : PROPOSED - Redis fast-path + PostgreSQL ledger (PRIMARY KEY on Idempotency-Key),
 *            PENDING -> COMMITTED transition done atomically with the booking insert;
 *            crashed PENDING rows are completed later by reconciler.js.
 *
 * Chaos: with probability chaos_rate the worker "crashes" right after writing PENDING and
 * before COMMITTED. CHAOS_MODE=abort (default) kills the in-flight request by destroying the
 * TCP socket (the request's work is lost exactly like a process crash, but the container keeps
 * serving so Docker restart back-off does not distort latency numbers). CHAOS_MODE=exit really
 * calls process.exit(1) and relies on `restart: always`.
 */
const crypto = require('crypto');
const express = require('express');
const { redis, pg, refreshConfig, getConfig, cpuWork, sleep, IO_LATENCY_MS, shouldCrash, bookingRef } = require('./common');

const PORT = parseInt(process.env.PORT || '3000', 10);
const WORKER_ID = process.env.WORKER_ID || `worker-${process.pid}`;
const CHAOS_MODE = process.env.CHAOS_MODE || 'abort';
const LOCK_TTL_S = parseInt(process.env.IDEMPOTENCY_LOCK_TTL_S || '10', 10);
const RESPONSE_CACHE_TTL_S = parseInt(process.env.RESPONSE_CACHE_TTL_S || '600', 10);

let inflight = 0;
let served = 0;

const app = express();
app.use(express.json({ limit: '256kb' }));

app.get('/health', (req, res) => res.json({ ok: true, worker: WORKER_ID, inflight, served, config: getConfig() }));

async function crash(req) {
  try {
    await redis.incr('stats:chaos_crashes');
  } catch (_) {}
  if (CHAOS_MODE === 'exit') {
    console.error(`[${WORKER_ID}] CHAOS: exiting mid-flight`);
    req.socket.destroy();
    setImmediate(() => process.exit(1));
  } else {
    req.socket.destroy(); // in-flight work dies; client sees a reset connection
  }
}

async function doBookingWork(key, payload) {
  const hex = cpuWork(`${key}:${JSON.stringify(payload)}`);
  if (IO_LATENCY_MS > 0) await sleep(IO_LATENCY_MS);
  return {
    status: 'CONFIRMED',
    booking_ref: bookingRef(hex),
    idempotency_key: key,
    worker: WORKER_ID,
    item: payload.item || 'flight',
    amount: payload.amount || 0,
  };
}

// --------------------------------------------------------------------------------------------
// Baselines: none / cache
// --------------------------------------------------------------------------------------------
async function handlePlain(req, res, key, attempt, payload, cfg) {
  if (cfg.idempotency === 'cache') {
    const ok = await redis.set(`idem:${key}`, WORKER_ID, 'EX', LOCK_TTL_S, 'NX');
    if (!ok) return res.status(409).json({ status: 'DUPLICATE_REJECTED', idempotency_key: key });
  }
  const ins = await pg.query(
    `INSERT INTO bookings (idempotency_key, payload, status, worker_id) VALUES ($1, $2, 'PENDING', $3) RETURNING id`,
    [key, payload, WORKER_ID]
  );
  if (shouldCrash(key, attempt, cfg.chaos_rate)) return crash(req);

  const result = await doBookingWork(key, payload);
  await pg.query(`UPDATE bookings SET status = 'COMMITTED', booking_ref = $2, updated_at = NOW() WHERE id = $1`, [
    ins.rows[0].id,
    result.booking_ref,
  ]);
  return res.status(201).json(result);
}

// --------------------------------------------------------------------------------------------
// Proposed: Redis + PostgreSQL idempotent ledger
// --------------------------------------------------------------------------------------------
async function replyFromLedger(res, key) {
  const r = await pg.query(
    `UPDATE ledger_transactions SET attempt_count = attempt_count + 1
     WHERE idempotency_key = $1 RETURNING status, response`,
    [key]
  );
  if (r.rowCount === 0) return res.status(202).json({ status: 'IN_PROGRESS', idempotency_key: key });
  const row = r.rows[0];
  if (row.status === 'COMMITTED') return res.status(200).json({ ...row.response, replayed: true });
  if (row.status === 'FAILED') return res.status(422).json({ status: 'FAILED', idempotency_key: key });
  // PENDING: either still running elsewhere or orphaned by a crash -> reconciler will finish it
  return res.status(202).json({ status: 'PENDING', idempotency_key: key });
}

async function commitLedger(key, payload, result) {
  // Single atomic CTE: implicit transaction in 1 roundtrip (no pinned pool client).
  const u = await pg.query(
    `WITH u AS (
       UPDATE ledger_transactions
          SET status = 'COMMITTED', response = $2, worker_id = $3, updated_at = NOW()
        WHERE idempotency_key = $1 AND status = 'PENDING'
        RETURNING idempotency_key
     ),
     ins AS (
       INSERT INTO bookings (idempotency_key, booking_ref, payload, status, worker_id, ledger_enforced)
       SELECT $1, $4, $5, 'COMMITTED', $3, TRUE FROM u
       ON CONFLICT (idempotency_key) WHERE ledger_enforced DO NOTHING
     )
     SELECT COUNT(*)::int AS committed FROM u`,
    [key, result, WORKER_ID, result.booking_ref, payload]
  );
  if (u.rows[0].committed === 1) {
    return { committed: true, response: result };
  }
  // someone else (the reconciler) already committed it -> return the stored response
  const r = await pg.query('SELECT response FROM ledger_transactions WHERE idempotency_key = $1', [key]);
  return { committed: false, response: r.rows[0] ? r.rows[0].response : result };
}

async function handleLedger(req, res, key, attempt, payload, cfg) {
  // 1) fast path: response already cached in Redis
  const cached = await redis.get(`resp:${key}`);
  if (cached) return res.status(200).json({ ...JSON.parse(cached), replayed: true });

  // 2) atomic in-flight lock (fast duplicate rejection without touching PostgreSQL)
  const locked = await redis.set(`idem:${key}`, WORKER_ID, 'EX', LOCK_TTL_S, 'NX');
  if (!locked) return replyFromLedger(res, key);

  // 3) durable claim - UNIQUE(idempotency_key) guarantees one ledger row per logical request
  const ins = await pg.query(
    `INSERT INTO ledger_transactions (idempotency_key, booking_payload, status, worker_id)
     VALUES ($1, $2, 'PENDING', $3)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING idempotency_key`,
    [key, payload, WORKER_ID]
  );
  if (ins.rowCount === 0) return replyFromLedger(res, key);

  // 4) chaos: crash after PENDING, before COMMITTED
  if (shouldCrash(key, attempt, cfg.chaos_rate)) return crash(req);

  // 5) business logic + atomic PENDING -> COMMITTED (+ booking insert) transition
  const result = await doBookingWork(key, payload);
  const out = await commitLedger(key, payload, result);
  await redis.set(`resp:${key}`, JSON.stringify(out.response), 'EX', RESPONSE_CACHE_TTL_S);
  return res.status(out.committed ? 201 : 200).json(out.response);
}

app.post('/api/reserve', async (req, res) => {
  const cfg = getConfig();
  const key = String(req.get('idempotency-key') || crypto.randomUUID()).slice(0, 64);
  const attempt = parseInt(req.get('x-attempt') || '1', 10);
  const payload = req.body || {};
  inflight++;
  try {
    if (cfg.idempotency === 'ledger') await handleLedger(req, res, key, attempt, payload, cfg);
    else await handlePlain(req, res, key, attempt, payload, cfg);
    served++;
  } catch (e) {
    console.error(`[${WORKER_ID}] error:`, e.message);
    if (!res.headersSent && !req.socket.destroyed) res.status(500).json({ error: e.message });
  } finally {
    inflight--;
  }
});

(async () => {
  await refreshConfig();
  app.listen(PORT, () => console.log(`[${WORKER_ID}] listening on :${PORT} config=${JSON.stringify(getConfig())}`));
})();
