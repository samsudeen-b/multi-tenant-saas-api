DO $check$
DECLARE
    required record;
    relation oid;
    column_name text;
    permission text;
BEGIN
    FOR required IN
        SELECT * FROM (VALUES
            ('users', 'id email password_hash', 'SELECT INSERT UPDATE'),
            ('auth_tokens', 'token_hash user_id expires_at', 'SELECT INSERT UPDATE DELETE'),
            ('organizations', 'id name owner_user_id owner_role', 'SELECT INSERT UPDATE'),
            ('memberships', 'organization_id user_id role', 'SELECT INSERT UPDATE DELETE'),
            ('organization_invitations', 'token_hash organization_id invitee_user_id email role invited_by expires_at',
                'SELECT INSERT UPDATE DELETE'),
            ('projects', 'id organization_id name description', 'SELECT INSERT'),
            ('organization_billing', 'organization_id stripe_customer_id stripe_subscription_id subscription_status checkout_attempt_id checkout_expires_at stripe_checkout_session_id',
                'SELECT INSERT UPDATE'),
            ('stripe_processed_events', 'event_id processed_at', 'SELECT INSERT')
        ) AS contract(table_name, columns, permissions)
    LOOP
        SELECT c.oid INTO relation
        FROM pg_catalog.pg_class AS c
        JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = required.table_name AND c.relkind = 'r';

        IF relation IS NULL THEN
            RAISE EXCEPTION 'Missing staging table %', required.table_name;
        END IF;

        FOREACH column_name IN ARRAY string_to_array(required.columns, ' ') LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                WHERE attrelid = relation AND attname = column_name AND attnum > 0 AND NOT attisdropped) THEN
                RAISE EXCEPTION 'Missing staging column %.%', required.table_name, column_name;
            END IF;
        END LOOP;

        FOREACH permission IN ARRAY string_to_array(required.permissions, ' ') LOOP
            IF NOT has_table_privilege(current_user, relation, permission) THEN
                RAISE EXCEPTION 'Missing staging runtime privilege % on %', permission, required.table_name;
            END IF;
        END LOOP;
    END LOOP;
END
$check$;
