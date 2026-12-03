CREATE TABLE IF NOT EXISTS edge_heartbeat (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  ok BOOLEAN NOT NULL DEFAULT true,
  rooms INT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS edge_heartbeat_ts_idx ON edge_heartbeat(ts DESC);
