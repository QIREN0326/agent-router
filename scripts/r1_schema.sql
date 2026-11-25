-- R1 三表 DDL（基于 S02 基线 + S0 并表新增列：claims 五态 / 双锁列）
CREATE TABLE IF NOT EXISTS router_tickets (
  id              BIGSERIAL PRIMARY KEY,
  idempotency_key TEXT        NOT NULL UNIQUE,
  task_id         TEXT        NOT NULL,
  title           TEXT        NOT NULL,
  spec            TEXT        NOT NULL DEFAULT '',
  assignee        TEXT        NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending',
  claim_state     TEXT        NOT NULL DEFAULT 'UNCLAIMED',
  checkout_run_id TEXT,
  execution_run_id TEXT,
  version         INTEGER     NOT NULL DEFAULT 0,
  lease_owner     TEXT,
  lease_expires_at TIMESTAMPTZ,
  blocked_by      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  isolated        BOOLEAN     NOT NULL DEFAULT false,
  result          TEXT,
  artifacts       JSONB       NOT NULL DEFAULT '[]'::jsonb,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by      TEXT,
  started_at      TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS router_tickets_status_idx ON router_tickets (status);
CREATE INDEX IF NOT EXISTS router_tickets_lease_idx  ON router_tickets (lease_expires_at);
CREATE INDEX IF NOT EXISTS router_tickets_claim_idx  ON router_tickets (claim_state);

CREATE TABLE IF NOT EXISTS router_task_events (
  seq        BIGSERIAL PRIMARY KEY,
  ticket_id  BIGINT REFERENCES router_tickets(id) ON DELETE CASCADE,
  event_type TEXT        NOT NULL,
  actor      TEXT,
  payload    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS router_task_events_ticket_idx ON router_task_events (ticket_id, seq);

CREATE TABLE IF NOT EXISTS router_messages (
  id         BIGSERIAL PRIMARY KEY,
  ticket_id  BIGINT REFERENCES router_tickets(id) ON DELETE SET NULL,
  from_agent TEXT        NOT NULL,
  to_agent   TEXT        NOT NULL,
  severity   TEXT        NOT NULL DEFAULT 'minor' CHECK (severity IN ('major', 'minor')),
  content    TEXT        NOT NULL,
  read       BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS router_messages_inbox_idx ON router_messages (to_agent, read, id);
