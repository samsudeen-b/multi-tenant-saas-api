BEGIN;

CREATE TABLE organization_invitations (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
    invitee_user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    email text NOT NULL CHECK (email <> '' AND email = lower(btrim(email))),
    role organization_role NOT NULL CHECK (role IN ('admin', 'member')),
    invited_by uuid NOT NULL REFERENCES users (id),
    expires_at timestamptz NOT NULL
);

CREATE INDEX organization_invitations_by_expiry ON organization_invitations (expires_at, token_hash);
CREATE INDEX organization_invitations_by_recipient ON organization_invitations (organization_id, invitee_user_id);

COMMIT;
