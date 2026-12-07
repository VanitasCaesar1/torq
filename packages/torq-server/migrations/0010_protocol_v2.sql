-- Protocol v2 (protocol-v2.md): signed launch answers and a framework field. Additive only: nothing here changes how a
-- v1 device is answered, so the device Worker keeps serving while this applies.
--
-- `releases.framework` is the framework a release is for. Only `react-native` (Torq 0.3) is ever stored beside the
-- default, because the manifest leaves `nitro-ui` out. `binaries.signed_answers` is 1 when the first request seen from
-- that binary version carried `statementSeq`, which only a binary with signed answers sends.
--
-- `server_statements` holds each app's latest statement, exactly as uploaded. `statement` is the signed text,
-- `signature` is `<releaseKeyId>.<base64url r||s>`, `key_id` names the server key the statement vouches for, and `seq`
-- is the signer's Unix time in seconds. The server cannot check the signature: it holds no release key. The device does.
ALTER TABLE releases ADD COLUMN framework TEXT NOT NULL DEFAULT 'nitro-ui';
ALTER TABLE binaries ADD COLUMN signed_answers INTEGER NOT NULL DEFAULT 0;
CREATE TABLE server_statements (app_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, key_id TEXT NOT NULL,
  statement TEXT NOT NULL, signature TEXT NOT NULL, uploaded_at TEXT NOT NULL);
