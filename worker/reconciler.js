'use strict';
/**
 * Asynchronous Reconciliation Worker (Layer 2)
 *
 * Every RECONCILE_INTERVAL_MS (3 s) it sweeps ledger rows that are still PENDING and have not
 * been touched for STALE_AFTER_S (4 s) - i.e. work orphaned by a worker that crashed between
 * PENDING and COMMITTED - and completes them idempotently:
 *
 *   BEGIN
 *     SELECT ... FOR UPDATE SKIP LOCKED      -- never races a live worker or a second reconciler
 *     re-execute booking logic
 *     INSERT booking ON CONFLICT DO NOTHING  -- partial UNIQUE index => at most one booking/key
 *     UPDATE ledger SET status='COMMITTED', reconciled=TRUE
 *   COMMIT
 *
 * After MAX_RECONCILE_ATTEMPTS (3) failures the row is marked FAILED and copied to
 * dead_letter_queue for manual inspection.
 */
const { redis, pg, refreshConfig, getConfig, cpuWork, bookingRef } = require('./common');

const INTERVAL_MS = parseInt(process.env.RECONCILE_INTERVAL_MS || '3000', 10);
const STALE_AFTER_S = parseInt(process.env.STALE_AFTER_S || '4', 10);
const BATCH = parseInt(process.env.RECONCILE_BATCH || '500', 10);
const MAX_ATTEMPTS = parseInt(process.env.MAX_RECONCILE_ATTEMPTS || '3', 10);
const FAIL_RATE = parseFloat(process.env.RECONCILE_FAIL_RATE || '0'); // to demo the DLQ path
const ID = 'reconciler';

let running = false;

async function reconcileOne(client, row) {
  if (FAIL_RATE > 0 && Math.random() < FAIL_RATE) throw new Error('simulated downstream failure');
  const payload = row.booking_payload;
  const hex = cpuWork(`${row.idempotency_key}:${JSON.stringify(payload)}`);
  const result = {
    status: 'CONFIRMED',
    booking_ref: bookingRef(hex),
    idempotency_key: row.idempotency_key,
    worker: ID,
    item: payload.item || 'flight',
    amount: payload.amount || 0,
    reconciled: true,
  };
  await client.query(
    `INSERT INTO bookings (idempotency_key, booking_ref, payload, status, worker_id, ledger_enforced)
     VALUES ($1, $2, $3, 'COMMITTED', $4, TRUE)
     ON CONFLICT (idempotency_key) WHERE ledger_enforced DO NOTHING`,
    [row.idempotency_key, result.booking_ref, payload, ID]
  );
  await client.query(
    `UPDATE ledger_transactions
       SET status = 'COMMITTED', response = $2, reconciled = TRUE,
           reconcile_attempts = reconcile_attempts + 1, updated_at = NOW()
     WHERE idempotency_key = $1`,
    [row.idempotency_key, result]
  );
  return result;
}

async function sweep() {
  if (running) return;
  const cfg = getConfig();
  if (!cfg.reconciler || cfg.idempotency !== 'ledger') return;
  running = true;
  const t0 = Date.now();
  let ok = 0;
  let failed = 0;
  let dlq = 0;
  try {
    const client = await pg.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `SELECT idempotency_key, booking_payload, reconcile_attempts
           FROM ledger_transactions
          WHERE status = 'PENDING' AND updated_at < NOW() - make_interval(secs => $1::double precision)
          ORDER BY updated_at
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [STALE_AFTER_S, BATCH]
      );
      for (const row of rows) {
        await client.query('SAVEPOINT r');
        try {
          await reconcileOne(client, row);
          await client.query('RELEASE SAVEPOINT r');
          ok++;
        } catch (e) {
          await client.query('ROLLBACK TO SAVEPOINT r');
          failed++;
          const attempts = row.reconcile_attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            await client.query(
              `INSERT INTO dead_letter_queue (idempotency_key, booking_payload, reason, attempts)
               VALUES ($1, $2, $3, $4) ON CONFLICT (idempotency_key) DO NOTHING`,
              [row.idempotency_key, row.booking_payload, e.message, attempts]
            );
            await client.query(
              `UPDATE ledger_transactions SET status = 'FAILED', reconcile_attempts = $2, updated_at = NOW()
               WHERE idempotency_key = $1`,
              [row.idempotency_key, attempts]
            );
            dlq++;
          } else {
            // bump attempts but keep updated_at so it is retried on the next sweep
            await client.query(
              `UPDATE ledger_transactions SET reconcile_attempts = $2 WHERE idempotency_key = $1`,
              [row.idempotency_key, attempts]
            );
          }
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    if (ok) {
      await redis.incrby('stats:reconciled', ok);
    }
    if (ok || failed) {
      console.log(`[reconciler] sweep: reconciled=${ok} failed=${failed} dlq=${dlq} in ${Date.now() - t0}ms`);
    }
  } catch (e) {
    console.error('[reconciler] sweep error:', e.message);
  } finally {
    running = false;
  }
}

(async () => {
  await refreshConfig();
  console.log(`[reconciler] every ${INTERVAL_MS}ms, stale after ${STALE_AFTER_S}s, max attempts ${MAX_ATTEMPTS}`);
  setInterval(sweep, INTERVAL_MS);
})();
