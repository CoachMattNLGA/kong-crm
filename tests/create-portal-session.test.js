// tests/create-portal-session.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPortalSessionHandler, normalizeSiteUrl } = require('../api/_lib/create-portal-session-handler');
const exportedHandler = require('../api/create-portal-session');

const BASE_ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
  STRIPE_SECRET_KEY: 'sk_test_kong_dummy',
  SITE_URL: 'https://kongbynlga.com/',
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
  };
}

function createMockAdmin(options = {}) {
  const calls = {
    getUserTokens: [],
    athleteAccountAuthUserIds: [],
    athleteQueryIds: [],
  };

  const admin = {
    auth: {
      async getUser(token) {
        calls.getUserTokens.push(token);
        if (options.getUserError) {
          return { data: { user: null }, error: options.getUserError };
        }
        return {
          data: { user: options.user !== undefined ? options.user : { id: 'auth-uid-1' } },
          error: null,
        };
      },
    },
    from(table) {
      if (table === 'athlete_accounts') {
        return {
          select() {
            return {
              eq(_col, authUserId) {
                calls.athleteAccountAuthUserIds.push(authUserId);
                return {
                  async maybeSingle() {
                    if (options.linkError) {
                      return { data: null, error: options.linkError };
                    }
                    return {
                      data:
                        options.athleteAccount !== undefined
                          ? options.athleteAccount
                          : { id: 'link-1', athlete_id: 'ath-uid-1' },
                      error: null,
                    };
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
              eq(_col, athleteId) {
                calls.athleteQueryIds.push(athleteId);
                return {
                  async maybeSingle() {
                    if (options.athleteError) {
                      return { data: null, error: options.athleteError };
                    }
                    return {
                      data:
                        options.athlete !== undefined
                          ? options.athlete
                          : { id: 'ath-uid-1', stripe_customer_id: 'cus_kong_123' },
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return { admin, calls };
}

test('api/create-portal-session exports a handler function', () => {
  assert.equal(typeof exportedHandler, 'function');
  assert.equal(normalizeSiteUrl('https://kongbynlga.com///'), 'https://kongbynlga.com');
});

test('rejects non-POST with 405 and Allow header', async () => {
  const handler = createPortalSessionHandler({ getEnv: () => BASE_ENV });
  const req = { method: 'GET', headers: {} };
  const res = createFakeRes();

  await handler(req, res);

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, 'POST');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('returns 500 when required env vars are missing or SITE_URL is invalid', async () => {
  for (const overrides of [
    { SUPABASE_URL: '' },
    { SUPABASE_SERVICE_ROLE_KEY: '' },
    { STRIPE_SECRET_KEY: '' },
    { SITE_URL: '' },
    { SITE_URL: 'kongbynlga.com' },
  ]) {
    const handler = createPortalSessionHandler({
      getEnv: () => ({ ...BASE_ENV, ...overrides }),
    });
    const res = createFakeRes();
    await handler({ method: 'POST', headers: { authorization: 'Bearer jwt' } }, res);
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.error, 'SERVER_MISCONFIGURED');
  }
});

test('returns 401 when Authorization header is missing, malformed, or JWT is invalid', async () => {
  const mock = createMockAdmin({ getUserError: { message: 'jwt expired' } });
  const handler = createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  for (const authHeader of [undefined, '', 'Basic abc', 'Bearer   ']) {
    const res = createFakeRes();
    await handler({ method: 'POST', headers: authHeader !== undefined ? { authorization: authHeader } : {} }, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'UNAUTHORIZED');
  }

  const resExpired = createFakeRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer expired.jwt.token' } }, resExpired);
  assert.equal(resExpired.statusCode, 401);
  assert.deepEqual(mock.calls.getUserTokens, ['expired.jwt.token']);
});

test('returns 403 when caller is a coach without an athlete_accounts link', async () => {
  const mock = createMockAdmin({ athleteAccount: null });
  const handler = createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
  });

  const res = createFakeRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer coach.jwt' } }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'ATHLETE_ONLY');
});

test('returns 500 when athlete_accounts or athletes DB lookup fails', async () => {
  const linkErrMock = createMockAdmin({ linkError: { message: 'db down' } });
  const res1 = createFakeRes();
  await createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => linkErrMock.admin,
  })({ method: 'POST', headers: { authorization: 'Bearer valid.jwt' } }, res1);
  assert.equal(res1.statusCode, 500);

  const athErrMock = createMockAdmin({ athleteError: { message: 'db down' } });
  const res2 = createFakeRes();
  await createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => athErrMock.admin,
  })({ method: 'POST', headers: { authorization: 'Bearer valid.jwt' } }, res2);
  assert.equal(res2.statusCode, 500);
});

test('returns 409 NO_STRIPE_CUSTOMER when athlete has no stripe_customer_id and ignores spoofed body IDs', async () => {
  const mock = createMockAdmin({
    athlete: { id: 'ath-uid-1', stripe_customer_id: '   ' },
  });
  let stripeCalled = false;

  const handler = createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    createStripeClient: () => ({
      billingPortal: {
        sessions: {
          async create() {
            stripeCalled = true;
            return { url: 'https://billing.stripe.com/session/nope' };
          },
        },
      },
    }),
  });

  const res = createFakeRes();
  await handler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer athlete.jwt' },
      body: {
        athleteId: 'someone-else',
        stripeCustomerId: 'cus_attacker',
      },
    },
    res
  );

  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'NO_STRIPE_CUSTOMER');
  assert.equal(res.body.error, 'NO_STRIPE_CUSTOMER');
  assert.equal(stripeCalled, false);
  assert.deepEqual(mock.calls.athleteQueryIds, ['ath-uid-1']);
});

test('returns 200 { url } with normalized return_url and optional portal configuration id', async () => {
  const portalCalls = [];
  const mock = createMockAdmin();

  const stripeFactory = () => ({
    billingPortal: {
      sessions: {
        async create(params) {
          portalCalls.push(params);
          return { url: 'https://billing.stripe.com/p/session/test_123' };
        },
      },
    },
  });

  // Without optional configuration ID
  const handlerDefault = createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    createStripeClient: stripeFactory,
  });
  const res1 = createFakeRes();
  await handlerDefault(
    {
      method: 'POST',
      headers: { authorization: 'Bearer athlete.jwt' },
      body: { athleteId: 'ignored-id' },
    },
    res1
  );

  assert.equal(res1.statusCode, 200);
  assert.deepEqual(res1.body, { url: 'https://billing.stripe.com/p/session/test_123' });
  assert.deepEqual(portalCalls[0], {
    customer: 'cus_kong_123',
    return_url: 'https://kongbynlga.com/billing-return',
  });
  assert.equal(mock.calls.athleteQueryIds[0], 'ath-uid-1');

  // With optional configuration ID
  const handlerConfigured = createPortalSessionHandler({
    getEnv: () => ({ ...BASE_ENV, STRIPE_PORTAL_CONFIGURATION_ID: 'bpc_test_cfg' }),
    createSupabaseClient: () => mock.admin,
    createStripeClient: stripeFactory,
  });
  const res2 = createFakeRes();
  await handlerConfigured({ method: 'POST', headers: { authorization: 'Bearer athlete.jwt' } }, res2);

  assert.equal(res2.statusCode, 200);
  assert.deepEqual(portalCalls[1], {
    customer: 'cus_kong_123',
    return_url: 'https://kongbynlga.com/billing-return',
    configuration: 'bpc_test_cfg',
  });
});

test('returns 500 when Stripe billingPortal.sessions.create throws', async () => {
  const mock = createMockAdmin();
  const handler = createPortalSessionHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    createStripeClient: () => ({
      billingPortal: {
        sessions: {
          async create() {
            throw new Error('No such customer: cus_kong_123');
          },
        },
      },
    }),
  });

  const res = createFakeRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer athlete.jwt' } }, res);

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'PORTAL_CREATE_FAILED');
  assert.doesNotMatch(JSON.stringify(res.body), /No such customer/);
});

test('vercel.json rewrites /billing-return before catch-all and billing-return.html deep-links to app', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'vercel.json'), 'utf8'));
  const rewrites = vercelConfig.rewrites || [];
  const billingIndex = rewrites.findIndex((r) => r.source === '/billing-return');
  const catchAllIndex = rewrites.findIndex((r) => r.source === '/(.*)');

  assert.notEqual(billingIndex, -1);
  assert.notEqual(catchAllIndex, -1);
  assert.ok(billingIndex < catchAllIndex, '/billing-return must precede catch-all rewrite');

  const html = fs.readFileSync(path.join(repoRoot, 'billing-return.html'), 'utf8');
  assert.match(html, /kong:\/\/\(tabs\)\/profile/);
  assert.match(html, /Return to KONG/);
});
