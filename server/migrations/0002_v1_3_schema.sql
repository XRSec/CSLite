-- v1.3.x schema additions synced with server/src/db/schema.ts.
-- Idempotent for both fresh and pre-existing D1 / SQLite databases.
CREATE INDEX IF NOT EXISTS idx_commands_created_at ON commands (created_at);
CREATE INDEX IF NOT EXISTS idx_execution_results_created_at ON execution_results (created_at);
CREATE INDEX IF NOT EXISTS idx_device_logs_ts ON device_logs (timestamp);
CREATE INDEX IF NOT EXISTS idx_device_logs_type_ts ON device_logs (type, timestamp);
CREATE TABLE IF NOT EXISTS system_settings (key_name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS device_groups (device_id TEXT NOT NULL, group_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (device_id, group_id));
CREATE INDEX IF NOT EXISTS idx_device_groups_group_id ON device_groups (group_id);
CREATE TABLE IF NOT EXISTS auth_codes (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, user_id INTEGER NOT NULL, totp_secret TEXT NOT NULL, api_key_secret TEXT NOT NULL, remaining_uses INTEGER NOT NULL DEFAULT 5, max_uses INTEGER NOT NULL DEFAULT 5, failed_attempts INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_auth_codes_device_id ON auth_codes (device_id);
CREATE INDEX IF NOT EXISTS idx_auth_codes_expires_at ON auth_codes (expires_at);
CREATE TABLE IF NOT EXISTS device_upgrade_skips (device_id TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, PRIMARY KEY (device_id, version, sha256));
