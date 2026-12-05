-- Personal and service tokens (dashboard.md, "Tokens and `torq login`"). Additive only: nothing here touches an
-- existing table, so the device Worker keeps serving while this applies.
--
-- A token is `torq_pat_` or `torq_svc_` and 32 random bytes in base64url; only its SHA-256 is stored, in `hash`. A
-- personal token (`pat`) belongs to a member and has no role of its own: it acts with the member's role at the time of
-- the request, so a removed member's tokens stop working at once. A service token (`svc`) belongs to no one and has
-- the role `viewer` or `releaser`, never `owner`. `revoked_at` ends a token. `last_used_at` is written at most once
-- an hour. `created_by` is the member who made it, kept even when that member is removed.
CREATE TABLE tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('pat','svc')),
  user_id TEXT, role TEXT CHECK (role IN ('viewer','releaser')), label TEXT NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT,
  CHECK ((kind = 'pat' AND user_id IS NOT NULL AND role IS NULL) OR (kind = 'svc' AND user_id IS NULL AND role IS NOT NULL)));
-- A member's own personal tokens, for Settings → Tokens.
CREATE INDEX tokens_user ON tokens (user_id);
