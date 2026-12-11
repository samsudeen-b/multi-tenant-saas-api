import { billingTransaction, freeProjectLimit, HttpError, lockOrganization, proProjectLimit, requireMembership } from './store.ts';
import type { Connection, Database } from './store.ts';
import type { StripeBilling } from './stripe.ts';

type BillingRow = {
  stripe_customer_id: string;
  checkout_attempt_id: string | null;
  checkout_expires_at: Date | null;
  stripe_checkout_session_id: string | null;
};

async function requireOwner(connection: Connection, userId: string, orgId: string, deadline: number) {
  const membership = await requireMembership(connection, userId, orgId);
  if (membership.role !== 'owner') throw new HttpError(403, 'Billing requires an owner');
  await lockOrganization(connection, orgId, deadline);
}

async function readBilling(connection: Connection, orgId: string) {
  const { rows: [billing] } = await connection.query<BillingRow>(
    `SELECT stripe_customer_id, checkout_attempt_id, checkout_expires_at, stripe_checkout_session_id
     FROM organization_billing WHERE organization_id = $1`, [orgId],
  );
  return billing;
}

function requireStripe(stripe: StripeBilling | undefined) {
  if (!stripe) throw new HttpError(503, 'Stripe billing is unavailable');
  return stripe;
}

// Callers hold the organization lock from before the Stripe read through the database commit.
async function reconcile(connection: Connection, stripe: StripeBilling, orgId: string, customerId: string) {
  const state = await stripe.subscriptions(customerId, orgId);
  if (state.subscription) {
    await connection.query(
      `UPDATE organization_billing SET stripe_subscription_id = $2, subscription_status = $3
       WHERE organization_id = $1 AND (stripe_subscription_id, subscription_status) IS DISTINCT FROM ($2::text, $3::text)`,
      [orgId, state.subscription.id, state.subscription.status],
    );
  } else {
    await connection.query(`UPDATE organization_billing SET stripe_subscription_id = NULL, subscription_status = NULL
      WHERE organization_id = $1 AND stripe_subscription_id IS NOT NULL`, [orgId]);
  }
  return state;
}

export function billingOperations(database: Database, stripe: StripeBilling | undefined) {
  async function state(connection: Connection, orgId: string) {
    const billing = await readBilling(connection, orgId);
    const verified = billing && await reconcile(connection, requireStripe(stripe), orgId, billing.stripe_customer_id);
    return { pro: verified?.hasPro ?? false, status: verified?.subscription?.status ?? 'none' as const };
  }

  return {
    async hasPro(connection: Connection, orgId: string) {
      return (await state(connection, orgId)).pro;
    },

    status(userId: string, orgId: string) {
      return billingTransaction(database, async (connection, deadline) => {
        await requireOwner(connection, userId, orgId, deadline);
        const { pro, status } = await state(connection, orgId);
        return { plan: pro ? 'pro' : 'free', subscription_status: status, project_limit: pro ? proProjectLimit : freeProjectLimit };
      });
    },

    async checkout(userId: string, orgId: string) {
      const attempt = await billingTransaction(database, async (connection, deadline) => {
        await requireOwner(connection, userId, orgId, deadline);
        const provider = requireStripe(stripe);
        const billing = await readBilling(connection, orgId);
        if (billing) {
          const current = await reconcile(connection, provider, orgId, billing.stripe_customer_id);
          const resumable = !current.hasOngoingSubscription ||
            (current.subscription?.status === 'incomplete' && billing.stripe_checkout_session_id);
          if (resumable && billing.checkout_expires_at && billing.checkout_expires_at.getTime() > Date.now()) {
            return billing.checkout_attempt_id;
          }
          if (current.hasOngoingSubscription) return null;
        } else {
          const customerId = await provider.createCustomer(orgId);
          await connection.query('INSERT INTO organization_billing (organization_id, stripe_customer_id) VALUES ($1, $2)',
            [orgId, customerId]);
        }
        // Persist the attempt before creating a session so a lost Stripe response can be retried with the same key.
        const { rows: [{ checkout_attempt_id }] } = await connection.query<{ checkout_attempt_id: string }>(
          `UPDATE organization_billing SET checkout_attempt_id = gen_random_uuid(), stripe_checkout_session_id = NULL,
           checkout_expires_at = date_trunc('second', clock_timestamp()) + interval '2 hours'
           WHERE organization_id = $1 RETURNING checkout_attempt_id`, [orgId],
        );
        return checkout_attempt_id;
      });
      if (!attempt) throw new HttpError(409, 'Organization already has a Stripe subscription');

      const url = await billingTransaction(database, async (connection, deadline) => {
        await requireOwner(connection, userId, orgId, deadline);
        const provider = requireStripe(stripe);
        const billing = await readBilling(connection, orgId);
        const expiresAt = billing?.checkout_expires_at?.getTime() ?? 0;
        if (billing?.checkout_attempt_id !== attempt || expiresAt <= Date.now()) throw new HttpError(409, 'Checkout attempt expired');
        const customerId = billing.stripe_customer_id;
        const existing = billing.stripe_checkout_session_id;
        if (!existing && expiresAt - Date.now() < 35 * 60_000) {
          throw new HttpError(409, 'Checkout attempt is expiring. Retry after it expires.');
        }
        const session = existing ? await provider.readSession(existing, customerId, attempt) :
          await provider.createSession(orgId, customerId, attempt, expiresAt / 1000);
        if (!existing) {
          await connection.query('UPDATE organization_billing SET stripe_checkout_session_id = $2 WHERE organization_id = $1',
            [orgId, session.id]);
        }
        // An idempotent create can return the original snapshot after the session has already completed.
        const current = existing ? session : await provider.readSession(session.id, customerId, attempt);
        return current.status === 'open' ? current.url : null;
      });
      if (!url) throw new HttpError(409, 'Checkout session is no longer open');
      return { url };
    },

    webhook(rawBody: Buffer, signature: string) {
      const provider = requireStripe(stripe);
      const event = provider.verifyEvent(rawBody, signature);
      return billingTransaction(database, async (connection, deadline) => {
        // Acquire the organization lock before the event insert can wait on another delivery.
        const { rows: [billing] } = event.customerId
          ? await connection.query<{ organization_id: string }>(
            'SELECT organization_id FROM organization_billing WHERE stripe_customer_id = $1', [event.customerId],
          ) : { rows: [] };
        if (billing) await lockOrganization(connection, billing.organization_id, deadline);
        const { rows } = await connection.query(
          'INSERT INTO stripe_processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id', [event.id],
        );
        if (!rows.length || !billing || !event.customerId) return;
        // The event identifies the customer. Its subscription snapshot can be stale.
        await reconcile(connection, provider, billing.organization_id, event.customerId);
      });
    },
  };
}
