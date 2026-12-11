BEGIN;

CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE CHECK (email <> '' AND email = lower(btrim(email))),
    password_hash text NOT NULL
);

CREATE TABLE auth_tokens (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);

CREATE INDEX auth_tokens_by_expiry ON auth_tokens (expires_at, token_hash);

CREATE TYPE organization_role AS ENUM ('owner', 'admin', 'member');

CREATE TABLE organizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
    owner_user_id uuid NOT NULL REFERENCES users (id),
    owner_role organization_role GENERATED ALWAYS AS ('owner'::organization_role) STORED
);

CREATE TABLE memberships (
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id uuid NOT NULL REFERENCES users (id),
    role organization_role NOT NULL,
    PRIMARY KEY (organization_id, user_id),
    UNIQUE (organization_id, user_id, role)
);

CREATE UNIQUE INDEX memberships_one_owner_per_organization
    ON memberships (organization_id) WHERE role = 'owner';

ALTER TABLE organizations ADD CONSTRAINT organizations_require_owner
    FOREIGN KEY (id, owner_user_id, owner_role)
    REFERENCES memberships (organization_id, user_id, role)
    DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION enforce_membership_ownership() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    actor_id uuid := nullif(current_setting('app.user_id', true), '')::uuid;
    membership_org_id uuid;
BEGIN
    IF TG_OP = 'INSERT' THEN
        membership_org_id := NEW.organization_id;
        IF NEW.role = 'owner' AND NEW.user_id = actor_id AND EXISTS (
            SELECT 1 FROM organizations WHERE id = membership_org_id AND owner_user_id = actor_id
        ) THEN
            RETURN NEW;
        END IF;
    ELSE
        membership_org_id := OLD.organization_id;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM memberships
        WHERE organization_id = membership_org_id AND user_id = actor_id AND role = 'owner'
    ) THEN
        RAISE EXCEPTION 'only an organization owner can manage memberships' USING ERRCODE = '42501';
    END IF;

    IF TG_OP = 'UPDATE' AND (NEW.organization_id, NEW.user_id) IS DISTINCT FROM
                            (OLD.organization_id, OLD.user_id) THEN
        RAISE EXCEPTION 'membership identity cannot be changed' USING ERRCODE = '23514';
    END IF;

    IF TG_OP = 'DELETE' THEN
        IF OLD.role = 'owner' THEN
            RAISE EXCEPTION 'the last owner cannot be removed' USING ERRCODE = '23514';
        END IF;
        RETURN OLD;
    END IF;

    IF TG_OP = 'UPDATE' AND OLD.role = 'owner' AND NEW.role <> 'owner' THEN
        RAISE EXCEPTION 'the last owner cannot be demoted' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER memberships_require_owner
    BEFORE INSERT OR UPDATE OR DELETE ON memberships
    FOR EACH ROW EXECUTE FUNCTION enforce_membership_ownership();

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

CREATE TABLE projects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations (id),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
    description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000)
);

CREATE INDEX projects_by_organization ON projects (organization_id, id);

CREATE TABLE organization_billing (
    organization_id uuid PRIMARY KEY REFERENCES organizations (id),
    stripe_customer_id text NOT NULL UNIQUE,
    stripe_subscription_id text UNIQUE,
    subscription_status text,
    checkout_attempt_id uuid,
    checkout_expires_at timestamptz,
    stripe_checkout_session_id text UNIQUE,
    CHECK ((stripe_subscription_id IS NULL) = (subscription_status IS NULL)),
    CHECK ((checkout_attempt_id IS NULL) = (checkout_expires_at IS NULL)),
    CHECK (stripe_checkout_session_id IS NULL OR checkout_attempt_id IS NOT NULL)
);

CREATE TABLE stripe_processed_events (
    event_id text PRIMARY KEY,
    processed_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
