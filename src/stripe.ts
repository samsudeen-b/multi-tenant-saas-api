import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './store.ts';

const subscriptionStatuses = [
  'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused',
] as const;

export type SubscriptionStatus = typeof subscriptionStatuses[number];

export const stripeWebhookEvents = new Set([
  'checkout.session.completed',
  'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
  'customer.subscription.paused', 'customer.subscription.resumed',
  'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required',
  'invoice.voided', 'invoice.marked_uncollectible',
]);

type StripeObject = Record<string, unknown>;

function object(value: unknown): StripeObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StripeObject : {};
}

function stripeId(value: unknown, prefix: string): value is string {
  return typeof value === 'string' && value.startsWith(prefix) && /^[a-zA-Z0-9_]+$/.test(value);
}

function unavailable(): never {
  throw new HttpError(503, 'Stripe billing verification is unavailable. Please retry.');
}

function redirectUrl(value: string | undefined) {
  const url = value ? new URL(value) : undefined;
  if (!url || url.username || url.password || (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('Set Stripe Checkout return URLs to HTTPS or loopback HTTP');
  }
  return value!;
}

export function createStripeBilling(env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  const {
    STRIPE_SECRET_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecret, STRIPE_PRO_PRICE_ID: priceId,
    STRIPE_CHECKOUT_SUCCESS_URL: success, STRIPE_CHECKOUT_CANCEL_URL: cancel,
  } = env;
  if ([secretKey, webhookSecret, priceId, success, cancel].every((value) => value === undefined)) return;
  if (!secretKey || !/^sk_test_[a-zA-Z0-9]+$/.test(secretKey)) throw new Error('Set STRIPE_SECRET_KEY to a Stripe test secret key');
  if (!webhookSecret || !/^whsec_[a-zA-Z0-9]+$/.test(webhookSecret)) throw new Error('Set STRIPE_WEBHOOK_SECRET');
  if (!stripeId(priceId, 'price_')) throw new Error('Set STRIPE_PRO_PRICE_ID to a Stripe test Price ID');
  const successUrl = redirectUrl(success);
  const cancelUrl = redirectUrl(cancel);

  async function api(path: string, form?: Record<string, string>, idempotencyKey?: string,
    signal = AbortSignal.timeout(5_000)): Promise<StripeObject> {
    const headers = new Headers({ authorization: `Bearer ${secretKey}`, 'stripe-version': '2025-03-31.basil' });
    if (idempotencyKey) headers.set('idempotency-key', idempotencyKey);
    try {
      const response = await request(`https://api.stripe.com/v1/${path}`, {
        method: form ? 'POST' : 'GET', headers, body: form ? new URLSearchParams(form) : undefined,
        redirect: 'error', signal,
      });
      if (response.ok) return object(await response.json());
    } catch {
      // Stripe response details may contain account information.
    }
    return unavailable();
  }

  function readSession(session: StripeObject, customerId: string, attemptId: string) {
    if (session.livemode !== false || !stripeId(session.id, 'cs_test_') || session.customer !== customerId ||
        session.mode !== 'subscription' || object(session.metadata).checkout_attempt_id !== attemptId) unavailable();
    const status = session.status;
    if (status !== 'open' && status !== 'expired' && status !== 'complete') unavailable();
    const url = typeof session.url === 'string' && session.url.startsWith('https://checkout.stripe.com/') ? session.url : null;
    if (status === 'open' && !url) unavailable();
    return { id: session.id, status, url };
  }

  return {
    async createCustomer(orgId: string) {
      const customer = await api('customers', { 'metadata[organization_id]': orgId }, `organization-customer-${orgId}`);
      if (customer.livemode !== false || !stripeId(customer.id, 'cus_') ||
          object(customer.metadata).organization_id !== orgId) unavailable();
      return customer.id;
    },

    async createSession(orgId: string, customerId: string, attemptId: string, expiresAt: number) {
      const price = await api(`prices/${priceId}`);
      const recurring = object(price.recurring);
      if (price.id !== priceId || price.livemode !== false || price.active !== true ||
          typeof price.unit_amount !== 'number' || price.unit_amount <= 0 || recurring.interval !== 'month' ||
          recurring.interval_count !== 1 || recurring.usage_type !== 'licensed') unavailable();
      const session = await api('checkout/sessions', {
        mode: 'subscription', customer: customerId, client_reference_id: orgId,
        'metadata[checkout_attempt_id]': attemptId, 'subscription_data[metadata][organization_id]': orgId,
        'line_items[0][price]': priceId, 'line_items[0][quantity]': '1', 'payment_method_types[0]': 'card',
        success_url: successUrl, cancel_url: cancelUrl, expires_at: String(expiresAt),
      }, `organization-checkout-${attemptId}`);
      return readSession(session, customerId, attemptId);
    },

    async readSession(sessionId: string, customerId: string, attemptId: string) {
      if (!stripeId(sessionId, 'cs_test_')) unavailable();
      const session = readSession(await api(`checkout/sessions/${sessionId}`), customerId, attemptId);
      if (session.id !== sessionId) unavailable();
      return session;
    },

    async subscriptions(customerId: string, orgId: string) {
      const params = new URLSearchParams({ customer: customerId, status: 'all', limit: '100', 'expand[]': 'data.latest_invoice' });
      const signal = AbortSignal.timeout(5_000);
      function readSubscription(entry: unknown) {
        const subscription = object(entry);
        const { id, status } = subscription;
        if (subscription.customer !== customerId || subscription.livemode !== false || !stripeId(id, 'sub_') ||
            !subscriptionStatuses.includes(status as SubscriptionStatus)) unavailable();
        const items = object(subscription.items);
        const item = Array.isArray(items.data) && items.data.length === 1 && items.has_more === false ? object(items.data[0]) : {};
        const invoice = object(subscription.latest_invoice);
        const startsAt = typeof item.current_period_start === 'number' ? item.current_period_start : Infinity;
        const periodEnd = typeof item.current_period_end === 'number' ? item.current_period_end : 0;
        const endsAt = typeof subscription.cancel_at === 'number' ? Math.min(periodEnd, subscription.cancel_at) : periodEnd;
        const eligible = object(subscription.metadata).organization_id === orgId &&
          status === 'active' && subscription.pause_collection === null && invoice.status === 'paid' &&
          invoice.livemode === false && invoice.customer === customerId && item.quantity === 1 &&
          object(item.price).id === priceId;
        return { id, status: status as SubscriptionStatus, eligible, startsAt, endsAt };
      }

      let newest: ReturnType<typeof readSubscription> | undefined;
      let ongoing: ReturnType<typeof readSubscription> | undefined;
      let ongoingCount = 0;
      const cursors = new Set<string>();
      while (true) {
        const list = await api(`subscriptions?${params}`, undefined, undefined, signal);
        if (!Array.isArray(list.data) || typeof list.has_more !== 'boolean') unavailable();
        const page = list.data.map(readSubscription);
        newest ??= page[0];
        for (const subscription of page) {
          if (subscription.status === 'canceled' || subscription.status === 'incomplete_expired') continue;
          ongoing ??= subscription;
          ongoingCount++;
        }
        if (!list.has_more) break;
        const cursor = page.at(-1)?.id;
        if (!cursor || cursors.has(cursor)) unavailable();
        cursors.add(cursor);
        params.set('starting_after', cursor);
      }
      const now = Date.now() / 1000;
      return {
        subscription: ongoing ?? newest,
        hasOngoingSubscription: ongoingCount > 0,
        hasPro: ongoingCount === 1 && !!ongoing?.eligible && ongoing.startsAt <= now && ongoing.endsAt > now,
      };
    },

    verifyEvent(rawBody: Buffer, signature: string) {
      const parts = signature.split(',').map((part) => part.trim());
      const timestamps = parts.filter((part) => /^t=\d+$/.test(part));
      const timestamp = timestamps[0]?.slice(2);
      const invalid = new HttpError(400, 'Invalid Stripe webhook signature');
      if (timestamps.length !== 1 || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw invalid;
      const digest = createHmac('sha256', webhookSecret!).update(`${timestamp}.`).update(rawBody).digest();
      const valid = parts.some((part) => /^v1=[a-f0-9]{64}$/i.test(part) &&
        timingSafeEqual(digest, Buffer.from(part.slice(3), 'hex')));
      if (!valid) throw invalid;

      let event: StripeObject;
      try {
        event = object(JSON.parse(rawBody.toString('utf8')));
      } catch {
        throw new HttpError(400, 'Invalid Stripe event');
      }
      if (!stripeId(event.id, 'evt_') || typeof event.type !== 'string' || event.livemode !== false) {
        throw new HttpError(400, 'Expected a Stripe test-mode event');
      }
      const customer = object(object(event.data).object).customer;
      return { id: event.id, customerId: stripeWebhookEvents.has(event.type) && stripeId(customer, 'cus_') ? customer : null };
    },
  };
}

export type StripeBilling = NonNullable<ReturnType<typeof createStripeBilling>>;
