-- Device deletion tombstones for explicit agent uninstall signaling.
-- Idempotent for both fresh and pre-existing D1 / SQLite databases.
CREATE TABLE IF NOT EXISTS device_deletion_tombstones (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, agent_id TEXT, api_key_hash TEXT, deleted_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_device_tombstones_device_id ON device_deletion_tombstones (device_id);
CREATE INDEX IF NOT EXISTS idx_device_tombstones_agent_id ON device_deletion_tombstones (agent_id);
CREATE INDEX IF NOT EXISTS idx_device_tombstones_api_key_hash ON device_deletion_tombstones (api_key_hash);
CREATE INDEX IF NOT EXISTS idx_device_tombstones_expires_at ON device_deletion_tombstones (expires_at);
