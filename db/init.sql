-- Layer 2: Idempotent Ledger schema
-- The ledger is the source of truth for the proposed system: one row per Idempotency-Key
-- (PRIMARY KEY = UNIQUE constraint), lifecycle PENDING -> COMMITTED (or FAILED -> DLQ).
CREATE TABLE IF NOT EXISTS ledger_transactions (
    idempotency_key    VARCHAR(64) PRIMARY KEY,
    booking_payload    JSONB       NOT NULL,
    status             VARCHAR(20) NOT NULL CHECK (status IN ('PENDING', 'COMMITTED', 'FAILED')),
    worker_id          VARCHAR(32),
    attempt_count      INT         DEFAULT 1,
    response           JSONB,
    reconciled         BOOLEAN     NOT NULL DEFAULT FALSE,
    reconcile_attempts INT         NOT NULL DEFAULT 0,
    created_at         TIMESTAMP   DEFAULT NOW(),
    updated_at         TIMESTAMP   DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ledger_pending ON ledger_transactions (status, updated_at);

-- Business side effect: the actual booking/transaction record.
-- Baselines (no ledger) write here directly: PENDING first, then COMMITTED. A retry or a
-- mid-flight crash therefore produces duplicate rows / orphaned PENDING rows.
-- Under the ledger, a booking is only inserted atomically with the PENDING->COMMITTED
-- transition, and the partial unique index makes a second booking for the same key impossible.
CREATE TABLE IF NOT EXISTS bookings (
    id               BIGSERIAL   PRIMARY KEY,
    idempotency_key  VARCHAR(64) NOT NULL,
    booking_ref      VARCHAR(40),
    payload          JSONB       NOT NULL,
    status           VARCHAR(20) NOT NULL,
    worker_id        VARCHAR(32),
    ledger_enforced  BOOLEAN     NOT NULL DEFAULT FALSE,
    created_at       TIMESTAMP   DEFAULT NOW(),
    updated_at       TIMESTAMP   DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_bookings_key ON bookings (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_ledger_once ON bookings (idempotency_key) WHERE ledger_enforced;

-- Requests the reconciler could not complete after 3 attempts.
CREATE TABLE IF NOT EXISTS dead_letter_queue (
    idempotency_key  VARCHAR(64) PRIMARY KEY,
    booking_payload  JSONB       NOT NULL,
    reason           TEXT,
    attempts         INT,
    created_at       TIMESTAMP   DEFAULT NOW()
);
