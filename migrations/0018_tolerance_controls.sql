-- Per-monitor consecutive failure threshold override (NULL inherits global setting)
-- and tracking whether a node's grace_secs is managed by its agent config.
ALTER TABLE monitors ADD COLUMN failure_threshold INTEGER;
ALTER TABLE nodes ADD COLUMN grace_managed INTEGER NOT NULL DEFAULT 0;
