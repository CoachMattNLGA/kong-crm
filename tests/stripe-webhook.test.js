// tests/stripe-webhook.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const Stripe = require('stripe');
const { createWebhookHandler } = require('../api/_lib/stripe-webhook-handler');
const { toGymDateString } = require('../api/_lib/http');
const exportedWebhookHandler = require('../api/stripe-webhook');

const TEST_WEBHOOK_SECRET = 'whsec_test_secret_kong_v2_1234567890';
const BASE_ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
  STRIPE_SECRET_KEY: 'sk_test_kong_dummy',
  STRIPE_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
};

function createFakeRes() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

function createSignedRequest(eventPayload, secret = TEST_WEBHOOK_SECRET) {
  const payloadString = JSON.stringify(eventPayload);
  const stripe = Stripe(BASE_ENV.STRIPE_SECRET_KEY);
  const signature = stripe.webhooks.generateTestHeaderString({
    payload: payloadString,
    secret,
  });

  const stream = Readable.from([Buffer.from(payloadString, 'utf8')]);
  stream.method = 'POST';
  stream.headers = { 'stripe-signature': signature };
  return stream;
}

/**
 * In-memory Supabase admin stub modeling stripe_webhook_events, app_settings,
 * and athletes plus optional failure injection.
 */
function createMockSupabase(initialState = {}) {
  const state = {
    gymTimezone: initialState.gymTimezone || 'America/New_York',
    athletes: structuredClone(initialState.athletes || []),
    webhookEvents: new Map(Object.entries(initialState.webhookEvents || {})),
    failNextAthleteUpdateError: initialState.failNextAthleteUpdateError || null,
    failClaimError: initialState.failClaimError || null,
    failFinalizeError: initialState.failFinalizeError || null,
    rpcCalls: [],
    athleteUpdates: [],
  };

  const admin = {
    async rpc(fnName, params) {
      state.rpcCalls.push({ fnName, params });

      if (fnName === 'claim_stripe_webhook_event') {
        if (state.failClaimError) {
          return { data: null, error: state.failClaimError };
        }
        const eventId = params.p_event_id;
        const existing = state.webhookEvents.get(eventId);
        if (!existing) {
          state.webhookEvents.set(eventId, {
            event_id: eventId,
            status: 'processing',
            attempts: 1,
            last_error: null,
          });
          return { data: [{ outcome: 'claimed', attempts: 1 }], error: null };
        }
        if (existing.status === 'completed') {
          return { data: [{ outcome: 'completed', attempts: existing.attempts }], error: null };
        }
        if (existing.status === 'failed' || existing.stale) {
          existing.status = 'processing';
          existing.attempts += 1;
          existing.last_error = null;
          existing.stale = false;
          return { data: [{ outcome: 'claimed', attempts: existing.attempts }], error: null };
        }
        return { data: [{ outcome: 'in_progress', attempts: existing.attempts }], error: null };
      }

      if (fnName === 'finalize_stripe_webhook_event') {
        if (state.failFinalizeError) {
          return { data: null, error: state.failFinalizeError };
        }
        const row = state.webhookEvents.get(params.p_event_id);
        if (!row) {
          return { data: null, error: { message: 'WEBHOOK_EVENT_NOT_FOUND' } };
        }
        row.status = params.p_status;
        row.last_error = params.p_status === 'failed' ? String(params.p_last_error || '').slice(0, 500) : null;
        return { data: [row], error: null };
      }

      throw new Error(`Unexpected RPC: ${fnName}`);
    },

    from(table) {
      if (table === 'app_settings') {
        return {
          select() {
            return {
              eq(_col, key) {
                return {
                  async maybeSingle() {
                    if (key === 'gym_timezone' && state.gymTimezone) {
                      return { data: { value: state.gymTimezone }, error: null };
                    }
                    return { data: null, error: null };
                  },
                };
              },
            };
          },
        };
      }

      if (table === 'athletes') {
        return {
          select() {
            return {
              eq(col, val) {
                return {
                  async maybeSingle() {
                    const match = state.athletes.find((a) => a[col] === val) || null;
                    return { data: match ? { ...match } : null, error: null };
                  },
                };
              },
            };
          },
          update(patch) {
            return {
              async eq(col, val) {
                state.athleteUpdates.push({ col, val, patch: { ...patch } });
                if (state.failNextAthleteUpdateError) {
                  const err = state.failNextAthleteUpdateError;
                  state.failNextAthleteUpdateError = null;
                  return { data: null, error: err };
                }
                for (const athlete of state.athletes) {
                  if (athlete[col] === val) {
                    Object.assign(athlete, patch);
                  }
                }
                return { data: null, error: null };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return { admin, state };
}

test('api/stripe-webhook exports raw body parser disabled config', () => {
  assert.equal(typeof exportedWebhookHandler, 'function');
  assert.deepEqual(exportedWebhookHandler.config, { api: { bodyParser: false } });
});

test('toGymDateString converts UTC timestamps near midnight to America/New_York date', () => {
  // 2026-07-15T02:00:00Z is 2026-07-14 22:00 EDT in New York.
  const epoch = Math.floor(Date.parse('2026-07-15T02:00:00Z') / 1000);
  assert.equal(toGymDateString(epoch, 'America/New_York'), '2026-07-14');
});

test('rejects non-POST with 405 and Allow header', async () => {
  const handler = createWebhookHandler({ getEnv: () => BASE_ENV });
  const req = Readable.from([]);
  req.method = 'GET';
  req.headers = {};
  const res = createFakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'POST');
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('returns 500 when required environment variables are missing', async () => {
  const handler = createWebhookHandler({
    getEnv: () => ({ ...BASE_ENV, STRIPE_WEBHOOK_SECRET: '' }),
  });
  const req = createSignedRequest({ id: 'evt_missing_env', type: 'ping', data: { object: {} } });
  const res = createFakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 500);
  assert.match(res.body.error, /missing required environment/i);
});

test('rejects invalid Stripe signature with 400 and never calls Supabase', async () => {
  const mock = createMockSupabase();
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const req = createSignedRequest({ id: 'evt_bad_sig', type: 'ping', data: { object: {} } }, 'whsec_wrong_secret');
  const res = createFakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(mock.state.rpcCalls.length, 0);
});

test('returns 500 if claim_stripe_webhook_event fails', async () => {
  const mock = createMockSupabase({
    failClaimError: { message: 'database unavailable' },
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const req = createSignedRequest({ id: 'evt_claim_err', type: 'ping', data: { object: {} } });
  const res = createFakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'Could not claim webhook event.');
});

test('retries failed webhook delivery and dedupes completed delivery', async () => {
  const athlete = {
    id: 'ath-1',
    stripe_customer_id: 'cus_1',
    stripe_subscription_id: 'sub_1',
    payment_status: 'active',
    overdue_since: null,
  };
  const mock = createMockSupabase({
    athletes: [athlete],
    failNextAthleteUpdateError: { message: 'simulated transient DB timeout' },
  });
  const fixedNow = Math.floor(Date.parse('2026-07-15T02:00:00Z') / 1000);
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    nowSeconds: () => fixedNow,
  });

  const event = {
    id: 'evt_retry_1',
    type: 'invoice.payment_failed',
    data: {
      object: {
        customer: 'cus_1',
        subscription: 'sub_1',
        created: fixedNow,
      },
    },
  };

  // Attempt 1: DB update fails -> marks 'failed' and returns 500 so Stripe retries.
  const res1 = createFakeRes();
  await handler(createSignedRequest(event), res1);
  assert.equal(res1.statusCode, 500);
  assert.equal(mock.state.webhookEvents.get('evt_retry_1').status, 'failed');
  assert.match(mock.state.webhookEvents.get('evt_retry_1').last_error, /transient DB timeout/);
  assert.equal(mock.state.athletes[0].payment_status, 'active');

  // Attempt 2: Stripe retries same event id -> re-claims (attempts=2), updates athlete, marks 'completed'.
  const res2 = createFakeRes();
  await handler(createSignedRequest(event), res2);
  assert.equal(res2.statusCode, 200);
  assert.deepEqual(res2.body, { received: true });
  assert.equal(mock.state.webhookEvents.get('evt_retry_1').status, 'completed');
  assert.equal(mock.state.webhookEvents.get('evt_retry_1').attempts, 2);
  assert.equal(mock.state.athletes[0].payment_status, 'overdue');
  assert.equal(mock.state.athletes[0].overdue_since, '2026-07-14');

  // Attempt 3: duplicate delivery of completed event -> returns 200 duplicate without updating athletes.
  const updatesBeforeDup = mock.state.athleteUpdates.length;
  const res3 = createFakeRes();
  await handler(createSignedRequest(event), res3);
  assert.equal(res3.statusCode, 200);
  assert.deepEqual(res3.body, { received: true, duplicate: true });
  assert.equal(mock.state.athleteUpdates.length, updatesBeforeDup);
});

test('returns 409 when event is actively in_progress elsewhere without overwriting status', async () => {
  const mock = createMockSupabase({
    webhookEvents: {
      evt_inflight: { event_id: 'evt_inflight', status: 'processing', attempts: 1, stale: false },
    },
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const res = createFakeRes();
  await handler(createSignedRequest({ id: 'evt_inflight', type: 'ping', data: { object: {} } }), res);

  assert.equal(res.statusCode, 409);
  assert.equal(mock.state.webhookEvents.get('evt_inflight').status, 'processing');
});

test('checkout.session.completed links customer/sub via client_reference_id fallback and clears overdue_since', async () => {
  const mock = createMockSupabase({
    athletes: [
      {
        id: 'ath-checkout',
        stripe_customer_id: null,
        stripe_subscription_id: null,
        payment_status: 'overdue',
        overdue_since: '2026-11-01',
      },
    ],
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const createdEpoch = Math.floor(Date.parse('2026-12-06T15:00:00Z') / 1000);
  const res = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      data: {
        object: {
          mode: 'subscription',
          payment_status: 'paid',
          client_reference_id: 'ath-checkout',
          customer: 'cus_new',
          subscription: 'sub_new',
          created: createdEpoch,
        },
      },
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(mock.state.athletes[0].stripe_customer_id, 'cus_new');
  assert.equal(mock.state.athletes[0].stripe_subscription_id, 'sub_new');
  assert.equal(mock.state.athletes[0].payment_status, 'active');
  assert.equal(mock.state.athletes[0].last_payment_date, '2026-12-06');
  assert.equal(mock.state.athletes[0].overdue_since, null);
});

test('invoice.payment_succeeded selects subscription line period.end and clears overdue_since', async () => {
  const mock = createMockSupabase({
    athletes: [
      {
        id: 'ath-2',
        stripe_customer_id: 'cus_2',
        stripe_subscription_id: 'sub_2',
        payment_status: 'overdue',
        overdue_since: '2026-11-10',
      },
    ],
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const paidAt = Math.floor(Date.parse('2026-12-06T18:00:00Z') / 1000);
  const prorationEnd = Math.floor(Date.parse('2026-12-06T18:00:00Z') / 1000);
  const subEnd = Math.floor(Date.parse('2027-01-06T18:00:00Z') / 1000);

  const res = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_inv_ok',
      type: 'invoice.payment_succeeded',
      data: {
        object: {
          customer: 'cus_2',
          subscription: 'sub_2',
          status_transitions: { paid_at: paidAt },
          lines: {
            data: [
              { type: 'invoiceitem', period: { end: prorationEnd } },
              { type: 'subscription', subscription: 'sub_2', period: { end: subEnd } },
            ],
          },
        },
      },
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'active');
  assert.equal(mock.state.athletes[0].last_payment_date, '2026-12-06');
  assert.equal(mock.state.athletes[0].next_payment_due, '2027-01-06');
  assert.equal(mock.state.athletes[0].overdue_since, null);
});

test('invoice.payment_failed preserves earliest overdue_since across repeat failures', async () => {
  const mock = createMockSupabase({
    athletes: [
      {
        id: 'ath-3',
        stripe_customer_id: 'cus_3',
        stripe_subscription_id: 'sub_3',
        payment_status: 'overdue',
        overdue_since: '2026-11-28',
      },
    ],
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const res = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_inv_fail_2',
      type: 'invoice.payment_failed',
      data: {
        object: {
          customer: 'cus_3',
          subscription: 'sub_3',
          created: Math.floor(Date.parse('2026-12-06T18:00:00Z') / 1000),
        },
      },
    }),
    res
  );

  assert.equal(res.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'overdue');
  assert.equal(mock.state.athletes[0].overdue_since, '2026-11-28');
});

test('customer.subscription.updated handles past_due -> active, canceled, and ignores stale sub IDs', async () => {
  const mock = createMockSupabase({
    athletes: [
      {
        id: 'ath-4',
        stripe_customer_id: 'cus_4',
        stripe_subscription_id: 'sub_current',
        payment_status: 'active',
        overdue_since: null,
        next_payment_due: '2026-12-10',
      },
    ],
  });
  const nowSec = Math.floor(Date.parse('2026-12-06T16:00:00Z') / 1000);
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    nowSeconds: () => nowSec,
  });

  // 1. Stale subscription canceled -> ignored
  const resStale = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_stale',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_old',
          customer: 'cus_4',
          status: 'canceled',
          current_period_end: Math.floor(Date.parse('2026-11-10T16:00:00Z') / 1000),
        },
      },
    }),
    resStale
  );
  assert.equal(resStale.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'active');

  // 2. Current subscription -> past_due sets overdue & overdue_since
  const resPastDue = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_past_due',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_current',
          customer: 'cus_4',
          status: 'past_due',
          current_period_end: Math.floor(Date.parse('2026-12-10T16:00:00Z') / 1000),
        },
      },
    }),
    resPastDue
  );
  assert.equal(resPastDue.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'overdue');
  assert.equal(mock.state.athletes[0].overdue_since, '2026-12-06');

  // 3. Current subscription -> active after card update clears overdue_since & advances period end
  const resRecovered = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_active',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_current',
          customer: 'cus_4',
          status: 'active',
          items: {
            data: [{ current_period_end: Math.floor(Date.parse('2027-01-10T16:00:00Z') / 1000) }],
          },
        },
      },
    }),
    resRecovered
  );
  assert.equal(resRecovered.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'active');
  assert.equal(mock.state.athletes[0].overdue_since, null);
  assert.equal(mock.state.athletes[0].next_payment_due, '2027-01-10');

  // 4. Current subscription -> canceled sets cancelled & clears overdue_since
  const resCanceled = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_canceled',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_current',
          customer: 'cus_4',
          status: 'canceled',
        },
      },
    }),
    resCanceled
  );
  assert.equal(resCanceled.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'cancelled');
  assert.equal(mock.state.athletes[0].overdue_since, null);

  // 5. Incomplete status -> ignored without overwriting membership state
  const resIncomplete = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_incomplete',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_new_attempt',
          customer: 'cus_4',
          status: 'incomplete',
        },
      },
    }),
    resIncomplete
  );
  assert.equal(resIncomplete.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'cancelled');

  // 6. New subscription becoming active replaces stale sub_current and sets active
  const resNewSub = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_sub_new_active',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_new_attempt',
          customer: 'cus_4',
          status: 'trialing',
          current_period_end: Math.floor(Date.parse('2027-02-01T16:00:00Z') / 1000),
        },
      },
    }),
    resNewSub
  );
  assert.equal(resNewSub.statusCode, 200);
  assert.equal(mock.state.athletes[0].stripe_subscription_id, 'sub_new_attempt');
  assert.equal(mock.state.athletes[0].payment_status, 'active');
  assert.equal(mock.state.athletes[0].next_payment_due, '2027-02-01');
});

test('customer.subscription.deleted guards against stale subscription IDs', async () => {
  const mock = createMockSupabase({
    athletes: [
      {
        id: 'ath-5',
        stripe_customer_id: 'cus_5',
        stripe_subscription_id: 'sub_live',
        payment_status: 'active',
        overdue_since: '2026-12-01',
      },
    ],
  });
  const handler = createWebhookHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  // Stale sub deleted -> skipped
  const resStale = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_del_stale',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_previous', customer: 'cus_5' } },
    }),
    resStale
  );
  assert.equal(resStale.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'active');

  // Live sub deleted -> cancelled & overdue_since cleared
  const resLive = createFakeRes();
  await handler(
    createSignedRequest({
      id: 'evt_del_live',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_live', customer: 'cus_5' } },
    }),
    resLive
  );
  assert.equal(resLive.statusCode, 200);
  assert.equal(mock.state.athletes[0].payment_status, 'cancelled');
  assert.equal(mock.state.athletes[0].overdue_since, null);
});
