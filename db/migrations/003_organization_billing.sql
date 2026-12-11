BEGIN;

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
