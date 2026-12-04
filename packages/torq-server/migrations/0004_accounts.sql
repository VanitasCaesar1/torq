-- Accounts, audit and settings for the console. Additive only: nothing here touches an existing table, so the
-- device Worker keeps serving while this applies.
--
-- The first four tables are the built-in sign-in's (dashboard.md, "The fallback"), used until the auth spike picks a
-- library. Ids are text, and times are ISO 8601 strings in UTC, like the rest of the schema.
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
-- `id` is the credential id in base64url.
CREATE TABLE passkeys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key BLOB NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT, created_at TEXT NOT NULL, last_used_at TEXT);
-- The cookie holds 32 random bytes; the table keeps only their SHA-256.
CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL,
  refreshed_at TEXT NOT NULL);
-- Single-use WebAuthn challenges, tied to a claim or invite token hash when there is one.
CREATE TABLE auth_challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, token_hash TEXT, expires_at TEXT NOT NULL);

CREATE TABLE members (user_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('viewer','releaser','owner')),
  created_at TEXT NOT NULL);
CREATE TABLE claims (token_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL CHECK (purpose IN ('owner','recover')),
  expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE invites (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('viewer','releaser','owner')), created_by TEXT NOT NULL,
  expires_at TEXT NOT NULL, used_at TEXT, used_by TEXT);
-- detail is JSON.
CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT, detail TEXT);
-- A release's audit rows, for its page's Audit panel and its chart events.
CREATE INDEX audit_target ON audit (target, id);
-- Defaults live in code, so a missing row means the default and nothing is seeded here.
-- Keys: name, retention_days, last_prune_day, email_from, feedback_daily_reports, feedback_daily_bytes.
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE project_settings (app_id TEXT PRIMARY KEY, name TEXT, feedback_enabled INTEGER NOT NULL DEFAULT 0);
