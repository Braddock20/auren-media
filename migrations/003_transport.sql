-- Transport layer telemetry and benchmark history.
--
-- transport_events records every time the transport policy changed for a room
-- (mesh -> peer-assist -> sfu). This is the audit trail for "which transport
-- carried this stream and why", and it is what the capacity report is built on.
CREATE TABLE IF NOT EXISTS transport_events (
  id BIGSERIAL PRIMARY KEY,
  room_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  reason TEXT,
  room_size INT NOT NULL DEFAULT 0,
  relays INT NOT NULL DEFAULT 0,
  peers INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transport_events_room_idx ON transport_events(room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS transport_events_mode_idx ON transport_events(mode, created_at DESC);

-- benchmark_runs keeps the full JSON of every real-viewer benchmark, so the
-- capacity report can be regenerated from the database instead of from a file
-- that might get lost.
CREATE TABLE IF NOT EXISTS benchmark_runs (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  target TEXT,
  settle_s INT NOT NULL DEFAULT 0,
  rungs INT NOT NULL DEFAULT 0,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS benchmark_runs_ts_idx ON benchmark_runs(ts DESC);
