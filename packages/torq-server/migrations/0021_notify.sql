-- Notifications (docs/designs/notifications.md, section 1): installs, users, user keys, provider credentials, workflows,
-- triggers, runs, batches, throttles, messages, deliveries, preferences, schedules and webhooks. Only a Docker server
-- writes to these tables. On Cloudflare they stay empty, so one schema number serves both targets.
--
-- Additive only, as dashboard.md requires: new tables and indexes, and no change to an existing table. The `tokens`
-- table is not rebuilt, because its role CHECK allows only `viewer` and `releaser`: a `notifier` token is a `viewer`
-- row there plus a row in `notifier_tokens`. Revoke `notifier` tokens before downgrading Torq, because older code
-- reads them as viewers.

-- One row per app install. A recipient is `u:<user id>` or `i:<install id>`.
CREATE TABLE notify_installs (
  install_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  framework TEXT NOT NULL,
  sdk_version TEXT NOT NULL,
  provider TEXT NOT NULL,
  device_token TEXT,
  -- When the install last registered this token. A 410 from APNs older than this does not delete a newer token.
  token_at TEXT,
  token_kind TEXT NOT NULL DEFAULT 'token',
  apns_environment TEXT,
  -- The SHA-256 of the install secret. The secret itself is never stored.
  secret_hash TEXT NOT NULL,
  -- The first call made with the secret. Until then a registration without one gets a new secret.
  secret_used_at TEXT,
  user_id TEXT,
  permission TEXT NOT NULL,
  locale TEXT,
  timezone TEXT,
  channel TEXT,
  binary_version TEXT,
  -- The binary version's parts zero-padded, so ranges sort as text.
  binary_key TEXT,
  update_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_launch_day TEXT,
  token_error TEXT
);
-- A token that registers under a new install id (a reinstall) replaces the old row.
CREATE UNIQUE INDEX notify_installs_token ON notify_installs (provider, device_token);
CREATE INDEX notify_installs_user ON notify_installs (app_id, user_id);
CREATE INDEX notify_installs_release ON notify_installs (app_id, channel, binary_key);

-- The updates each install's launches reported as failed. The index serves `rolledBack` audiences.
CREATE TABLE notify_install_failures (
  install_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  reported_at TEXT NOT NULL,
  PRIMARY KEY (install_id, update_id)
);
CREATE INDEX notify_install_failures_update ON notify_install_failures (update_id);

CREATE TABLE notify_users (
  app_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  timezone TEXT,
  locale TEXT,
  -- JSON, at most 4 KB, read in templates as `recipient.*`.
  properties TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, user_id)
);

-- The public keys (P-256, SPKI in base64) that verify user tokens. At most two unretired per app.
CREATE TABLE notify_user_keys (
  app_id TEXT NOT NULL,
  kid TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (app_id, kid)
);

-- Provider credentials, sealed with AES-256-GCM under TORQ_SECRETS_KEY (AAD `app_id:provider`).
CREATE TABLE notify_credentials (
  app_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  environment TEXT NOT NULL,
  meta TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_id, provider, environment)
);
-- One row, an encryption of a fixed text, so a changed TORQ_SECRETS_KEY is noticed at start.
CREATE TABLE notify_secrets_check (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE notify_workflows (
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  definition TEXT NOT NULL,
  hash TEXT NOT NULL,
  category TEXT,
  required INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (app_id, key, version)
);
CREATE TABLE notify_workflow_heads (
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (app_id, key)
);

CREATE TABLE notify_triggers (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  workflow_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  idempotency_key TEXT,
  body_hash TEXT,
  data TEXT,
  audience TEXT,
  confirm INTEGER,
  status TEXT NOT NULL,
  -- Why a trigger ended `refused`, such as `audience_grew`.
  reason TEXT,
  resolve_phase TEXT,
  resolve_cursor TEXT,
  resolved_recipients INTEGER NOT NULL DEFAULT 0,
  -- JSON counts: recipients, installs, unknown users, no installs. Never recipient ids.
  counts TEXT,
  cancellation_key TEXT,
  actor TEXT NOT NULL,
  -- The `actor` the request named, which batches list as an activity's actor. NULL when the request named none.
  activity_actor TEXT,
  -- The schedule that wrote this trigger, so deleting the schedule can cancel the runs it already expanded.
  schedule_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX notify_triggers_schedule ON notify_triggers (schedule_id) WHERE schedule_id IS NOT NULL;
CREATE UNIQUE INDEX notify_triggers_idempotency ON notify_triggers (app_id, workflow_key, idempotency_key);
CREATE INDEX notify_triggers_created ON notify_triggers (created_at);
-- The triggers still choosing recipients, so the engine's slice and an erasure read only those.
CREATE INDEX notify_triggers_resolving ON notify_triggers (created_at) WHERE status = 'resolving';

CREATE TABLE notify_runs (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  workflow_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  recipient TEXT NOT NULL,
  installs TEXT,
  state TEXT NOT NULL,
  step INTEGER NOT NULL DEFAULT 0,
  extra TEXT,
  wake_at TEXT,
  cancellation_key TEXT,
  log TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX notify_runs_wake ON notify_runs (state, wake_at);
CREATE INDEX notify_runs_cancellation ON notify_runs (app_id, workflow_key, cancellation_key);
CREATE INDEX notify_runs_created ON notify_runs (created_at);
CREATE INDEX notify_runs_trigger ON notify_runs (trigger_id);
-- Erasure finds a recipient's runs by it.
CREATE INDEX notify_runs_recipient ON notify_runs (app_id, recipient);

CREATE TABLE notify_batches (
  app_id TEXT NOT NULL,
  workflow_key TEXT NOT NULL,
  recipient TEXT NOT NULL,
  batch_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  closes_at TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  -- JSON list of at most 20 activities: the first 10 and the last 10 that joined.
  activities TEXT,
  -- JSON list of `[actor, count]`, every distinct actor in the batch (at most `maxItems`); templates see the first 10.
  actors TEXT,
  PRIMARY KEY (app_id, workflow_key, recipient, batch_key)
);
CREATE INDEX notify_batches_run ON notify_batches (run_id);
CREATE INDEX notify_batches_recipient ON notify_batches (app_id, recipient);

CREATE TABLE notify_throttles (
  app_id TEXT NOT NULL,
  workflow_key TEXT NOT NULL,
  recipient TEXT NOT NULL,
  throttle_key TEXT NOT NULL,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  run_ids TEXT,
  PRIMARY KEY (app_id, workflow_key, recipient, throttle_key, window_start)
);
-- Erasure finds a recipient's rows by the first, retention the old windows by the second.
CREATE INDEX notify_throttles_recipient ON notify_throttles (app_id, recipient);
CREATE INDEX notify_throttles_window ON notify_throttles (window_start);

CREATE TABLE notify_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT,
  app_id TEXT NOT NULL,
  workflow_key TEXT,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  title TEXT,
  body TEXT,
  url TEXT,
  data TEXT,
  -- JSON: how a push is sent (`silent`, `sound`, `badge`, `urgent`, `collapseId`, `ttl`, `channelId`). Null for inbox.
  options TEXT,
  seen_at TEXT,
  read_at TEXT,
  archived_at TEXT,
  interacted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX notify_messages_recipient ON notify_messages (app_id, recipient, channel, created_at);
CREATE INDEX notify_messages_created ON notify_messages (created_at);
-- Retention deletes push and inbox messages on different ages, and a run's page lists its messages.
CREATE INDEX notify_messages_channel_created ON notify_messages (channel, created_at);
CREATE INDEX notify_messages_run ON notify_messages (run_id);

CREATE TABLE notify_deliveries (
  message_id TEXT NOT NULL,
  install_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  provider_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  sent_at TEXT,
  PRIMARY KEY (message_id, install_id)
);

-- Erasing an install deletes the deliveries that name it.
CREATE INDEX notify_deliveries_install ON notify_deliveries (install_id);

-- The deliveries the engine may send now: a partial index, so the table's settled rows are never read.
CREATE INDEX notify_deliveries_due ON notify_deliveries (next_at) WHERE status IN ('queued', 'delivery_attempted');

CREATE TABLE notify_preferences (
  app_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  preferences TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, recipient)
);

CREATE TABLE notify_schedules (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  workflow_key TEXT NOT NULL,
  recipients TEXT NOT NULL,
  data TEXT,
  repeats TEXT,
  scheduled_at TEXT NOT NULL,
  ending_at TEXT,
  next_at TEXT,
  last_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX notify_schedules_next ON notify_schedules (next_at) WHERE next_at IS NOT NULL;
CREATE INDEX notify_schedules_app ON notify_schedules (app_id, workflow_key);

CREATE TABLE notify_webhooks (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_error TEXT,
  last_error_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX notify_webhooks_app ON notify_webhooks (app_id);
-- The webhook outbox: one event per message change, retried on the alert outbox's schedule. `next_at` is when the
-- event is next due (its creation time at first); `sent_at` is set when it was delivered or given up on.
CREATE TABLE notify_events (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  recipient TEXT,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT,
  sent_at TEXT,
  error TEXT
);
CREATE INDEX notify_events_due ON notify_events (next_at) WHERE sent_at IS NULL;
CREATE INDEX notify_events_sent ON notify_events (sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX notify_events_recipient ON notify_events (recipient) WHERE recipient IS NOT NULL;

-- A service token listed here acts as `notifier`, whatever its `tokens.role` says.
CREATE TABLE notifier_tokens (token_id TEXT PRIMARY KEY);
