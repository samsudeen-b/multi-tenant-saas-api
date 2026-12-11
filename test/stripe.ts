import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createStripeBilling } from '../src/stripe.ts';

const settings = {
  STRIPE_SECRET_KEY: 'sk_test_fixture',
  STRIPE_WEBHOOK_SECRET: 'whsec_fixture',
  STRIPE_PRO_PRICE_ID: 'price_fixture',
  STRIPE_CHECKOUT_SUCCESS_URL: 'http://127.0.0.1:3000/?checkout=complete',
  STRIPE_CHECKOUT_CANCEL_URL: 'http://127.0.0.1:3000/?checkout=canceled',
};

export const customerId = 'cus_fixture';
export const subscriptionId = 'sub_fixture';
export const checkoutUrl = 'https://checkout.stripe.com/c/pay/cs_test_fixture';

export function signedStripeRequest(body: string, at = Math.floor(Date.now() / 1000)): RequestInit {
  const signature = createHmac('sha256', settings.STRIPE_WEBHOOK_SECRET).update(`${at}.${body}`).digest('hex');
  return { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${at},v1=${signature}` }, body };
}

export function stripeEvent(id: string, type: string, status = 'active', livemode = false, customer = customerId) {
  return JSON.stringify({ id, type, livemode, data: { object: { customer, status, id: subscriptionId } } }, null, 2);
}

export function stripeFixture(orgId: string) {
  const subscription = {
    id: subscriptionId, customer: customerId, livemode: false, status: 'active', pause_collection: null,
    cancel_at: null as number | null,
    latest_invoice: { status: 'paid', livemode: false, customer: customerId }, metadata: { organization_id: orgId },
    items: { has_more: false, data: [{ quantity: 1, current_period_start: Math.floor(Date.now() / 1000) - 3600,
      current_period_end: Math.floor(Date.now() / 1000) + 3600,
      price: { id: settings.STRIPE_PRO_PRICE_ID } }] },
  };
  const fixture = {
    subscription, subscriptions: [] as typeof subscription[], lookup: async () => {},
    customerCreates: 0, checkoutPosts: 0, checkoutKeys: new Set<string>(), subscriptionReads: 0,
    sessionStatus: 'open', failNextCheckout: false,
  };
  let attemptId: string | null = null;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.stripe.com');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer sk_test_fixture');
    const form = new URLSearchParams(init?.body as URLSearchParams | undefined);
    switch (url.pathname) {
      case '/v1/customers':
        fixture.customerCreates++;
        assert.equal(form.get('metadata[organization_id]'), orgId);
        assert.equal(headers.get('idempotency-key'), `organization-customer-${orgId}`);
        return Response.json({ id: customerId, livemode: false, metadata: { organization_id: orgId } });
      case '/v1/prices/price_fixture':
        return Response.json({ id: 'price_fixture', livemode: false, active: true, unit_amount: 1200,
          recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } });
      case '/v1/checkout/sessions': {
        fixture.checkoutPosts++;
        assert.equal(form.get('mode'), 'subscription');
        assert.equal(form.get('customer'), customerId);
        assert.equal(form.get('client_reference_id'), orgId);
        assert.equal(form.get('subscription_data[metadata][organization_id]'), orgId);
        assert.equal(form.get('payment_method_types[0]'), 'card');
        assert.equal(form.get('line_items[0][price]'), 'price_fixture');
        assert.equal(form.get('line_items[0][quantity]'), '1');
        assert.equal(form.get('success_url'), settings.STRIPE_CHECKOUT_SUCCESS_URL);
        assert.equal(form.get('cancel_url'), settings.STRIPE_CHECKOUT_CANCEL_URL);
        assert.ok(Number(form.get('expires_at')) > Date.now() / 1000 + 30 * 60);
        attemptId = form.get('metadata[checkout_attempt_id]');
        const key = headers.get('idempotency-key');
        assert.equal(key, `organization-checkout-${attemptId}`);
        fixture.checkoutKeys.add(key!);
        if (fixture.failNextCheckout) {
          fixture.failNextCheckout = false;
          throw new Error('Checkout request lost its response');
        }
        return Response.json(session('open'));
      }
      case '/v1/checkout/sessions/cs_test_fixture':
        return Response.json(session(fixture.sessionStatus));
      case '/v1/subscriptions':
        fixture.subscriptionReads++;
        assert.equal(url.searchParams.get('customer'), customerId);
        assert.equal(url.searchParams.get('status'), 'all');
        assert.equal(url.searchParams.get('expand[]'), 'data.latest_invoice');
        await fixture.lookup();
        return Response.json({ data: fixture.subscriptions, has_more: false });
      default:
        assert.fail(`Unexpected Stripe request ${init?.method} ${url.pathname}`);
    }
  };
  function session(status: string) {
    return { id: 'cs_test_fixture', customer: customerId, livemode: false, mode: 'subscription', status,
      metadata: { checkout_attempt_id: attemptId }, url: status === 'open' ? checkoutUrl : null };
  }
  return { fixture, stripe: createStripeBilling(settings, transport)! };
}
