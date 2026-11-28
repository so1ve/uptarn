-- Compact high-frequency monitor runtime state and hourly node_samples
-- to cut D1 rows_written and query volume by ~80% without reducing probe frequency.

CREATE TABLE IF NOT EXISTS monitor_states (
  scope TEXT PRIMARY KEY,
  states_json TEXT NOT NULL DEFAULT '{}'
);

ALTER TABLE nodes ADD COLUMN monitor_states_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE nodes ADD COLUMN recent_samples_json TEXT NOT NULL DEFAULT '[]';

INSERT OR REPLACE INTO monitor_states (scope, states_json)
SELECT
  'hub',
  COALESCE(
    json_group_object(
      id,
      json_object(
        'c', last_checked_at,
        's', last_status,
        'h', last_http_status,
        'l', last_latency_ms,
        'e', last_error,
        'p', json(samples_json),
        'r', json(rollup_json)
      )
    ),
    '{}'
  )
FROM monitors
WHERE probe_from = 'hub'
  AND (last_checked_at IS NOT NULL OR samples_json != '[]' OR rollup_json != '{}');

UPDATE nodes
SET monitor_states_json = COALESCE(
  (
    SELECT json_group_object(
      m.id,
      json_object(
        'c', m.last_checked_at,
        's', m.last_status,
        'h', m.last_http_status,
        'l', m.last_latency_ms,
        'e', m.last_error,
        'p', json(m.samples_json),
        'r', json(m.rollup_json)
      )
    )
    FROM monitors m
    WHERE m.probe_from = 'agent'
      AND m.managed_by_node_id = nodes.id
      AND (m.last_checked_at IS NOT NULL OR m.samples_json != '[]' OR m.rollup_json != '{}')
  ),
  '{}'
);

UPDATE nodes
SET recent_samples_json = COALESCE(
  (
    SELECT json_group_array(json_array(s.ts, json(s.values_json)))
    FROM node_samples s
    WHERE s.node_id = nodes.id
      AND s.ts >= COALESCE(nodes.last_seen_at, 0) - 3600
  ),
  '[]'
);

CREATE TABLE node_samples_v2 (
  node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  values_json TEXT NOT NULL,
  PRIMARY KEY (node_id, ts)
) WITHOUT ROWID;

INSERT INTO node_samples_v2 (node_id, ts, values_json)
SELECT
  node_id,
  (ts / 3600) * 3600,
  json_group_array(json_array(ts, json(values_json)))
FROM (
  SELECT
    s.node_id,
    s.ts,
    s.values_json,
    ROW_NUMBER() OVER (PARTITION BY s.node_id, s.ts / 300 ORDER BY s.ts ASC) AS rn
  FROM node_samples s
  JOIN nodes n ON n.id = s.node_id
  WHERE s.ts < (COALESCE(n.last_seen_at, 0) / 3600) * 3600
)
WHERE rn = 1
GROUP BY node_id, ts / 3600;

DROP TABLE node_samples;
ALTER TABLE node_samples_v2 RENAME TO node_samples;

ALTER TABLE monitors DROP COLUMN last_checked_at;
ALTER TABLE monitors DROP COLUMN last_status;
ALTER TABLE monitors DROP COLUMN last_http_status;
ALTER TABLE monitors DROP COLUMN last_latency_ms;
ALTER TABLE monitors DROP COLUMN last_error;
ALTER TABLE monitors DROP COLUMN samples_json;
ALTER TABLE monitors DROP COLUMN rollup_json;
