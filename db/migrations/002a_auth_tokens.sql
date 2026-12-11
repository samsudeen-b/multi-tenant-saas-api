BEGIN;

CREATE TABLE auth_tokens (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE INDEX auth_tokens_by_expiry ON auth_tokens (expires_at, token_hash);

COMMIT;
