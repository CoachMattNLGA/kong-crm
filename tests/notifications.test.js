// tests/notifications.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildCheckInMessage,
  buildOverduePaymentMessage,
  buildRsvpReminderMessage,
  sendExpoPushMessages,
} = require('../api/_lib/push');
const { createNotifyCheckInHandler } = require('../api/_lib/notify-checkin-handler');
const { createKioskHandler } = require('../api/_lib/kiosk-handler');
const { createCronNotificationsHandler } = require('../api/_lib/cron-notifications-handler');

const BASE_ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
  EXPO_ACCESS_TOKEN: 'expo_test_access_token',
  INTERNAL_NOTIFY_SECRET: 'internal_secret_at_least_16_chars',
  CRON_SECRET: 'cron_secret_at_least_16_chars_xyz',
  KIOSK_CODE: 'kiosk_secret_code_at_least_24_chars',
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

function createPushMockAdmin(options = {}) {
  const calls = {
    getUserTokens: [],
    rpcs: [],
    finalized: [],
  };

  const admin = {
    auth: {
      async getUser(token) {
        calls.getUserTokens.push(token);
        if (options.getUserError) {
          return { data: { user: null }, error: options.getUserError };
        }
        return {
          data: { user: options.user !== undefined ? options.user : { id: 'auth-ath-1' } },
          error: null,
        };
      },
    },
    from(table) {
      if (table === 'athlete_accounts') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    if (options.linkError) {
                      return { data: null, error: options.linkError };
                    }
                    return {
                      data:
                        options.athleteAccount !== undefined
                          ? options.athleteAccount
                          : { id: 'link-1', athlete_id: '11111111-1111-4111-8111-111111111111' },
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
    async rpc(fnName, params) {
      calls.rpcs.push({ fnName, params });

      if (fnName === 'claim_checkin_notification') {
        if (options.claimCheckinError) {
          return { data: null, error: options.claimCheckinError };
        }
        const rows =
          typeof options.claimCheckinFn === 'function'
            ? options.claimCheckinFn(params)
            : options.checkinClaims || [];
        return { data: rows, error: null };
      }

      if (fnName === 'claim_due_rsvp_reminders') {
        if (options.claimRsvpError) {
          return { data: null, error: options.claimRsvpError };
        }
        const rows =
          typeof options.claimRsvpFn === 'function'
            ? options.claimRsvpFn()
            : options.rsvpClaims || [];
        return { data: rows, error: null };
      }

      if (fnName === 'claim_due_overdue_reminders') {
        if (options.claimOverdueError) {
          return { data: null, error: options.claimOverdueError };
        }
        const rows =
          typeof options.claimOverdueFn === 'function'
            ? options.claimOverdueFn()
            : options.overdueClaims || [];
        return { data: rows, error: null };
      }

      if (fnName === 'finalize_notification_delivery') {
        calls.finalized.push(params);
        if (options.finalizeError) {
          return { data: null, error: options.finalizeError };
        }
        return {
          data: [
            {
              delivery_id: params.p_delivery_id,
              status: params.p_status,
              disabled_token_count: Array.isArray(params.p_invalid_tokens)
                ? params.p_invalid_tokens.length
                : 0,
            },
          ],
          error: null,
        };
      }

      if (fnName === 'kiosk_check_in') {
        if (options.kioskCheckInError) {
          return { data: null, error: options.kioskCheckInError };
        }
        return {
          data: [
            options.kioskCheckInRow || {
              first_name: 'Nia',
              already_checked_in: false,
            },
          ],
          error: null,
        };
      }

      if (fnName === 'kiosk_roster') {
        return { data: [], error: null };
      }

      throw new Error(`Unexpected RPC: ${fnName}`);
    },
  };

  return { admin, calls };
}

test('privacy-safe lock-screen builders use generic copy and exact app routes', () => {
  const checkin = buildCheckInMessage('ExponentPushToken[aaa]');
  assert.equal(checkin.title, 'KONG');
  assert.equal(checkin.body, "You're checked in for today's training.");
  assert.deepEqual(checkin.data, { type: 'checkin_confirmation', route: '/(tabs)' });
  assert.equal(checkin.channelId, 'default');

  const rsvp = buildRsvpReminderMessage('ExponentPushToken[bbb]', 'evt-uuid-1');
  assert.equal(rsvp.title, 'Event tomorrow');
  assert.equal(rsvp.body, 'You have a gym event tomorrow. Open KONG for details.');
  assert.deepEqual(rsvp.data, {
    type: 'event_rsvp_reminder',
    route: '/(tabs)/events',
    eventId: 'evt-uuid-1',
  });
  assert.equal(rsvp.channelId, 'reminders');

  const overdue = buildOverduePaymentMessage('ExponentPushToken[ccc]');
  assert.equal(overdue.title, 'Membership update needed');
  assert.equal(overdue.body, 'Please review your membership payment details in KONG.');
  assert.deepEqual(overdue.data, { type: 'overdue_payment', route: '/(tabs)/profile' });
  assert.doesNotMatch(overdue.body, /\$|failed|card/i);
});

test('sendExpoPushMessages chunks >100 messages, sends Expo token, and parses DeviceNotRegistered', async () => {
  const fetchCalls = [];
  const messages = Array.from({ length: 150 }, (_, idx) => ({
    deliveryId: `del-${idx}`,
    token: `ExponentPushToken[tok_${idx}]`,
    message: buildCheckInMessage(`ExponentPushToken[tok_${idx}]`),
  }));

  const fakeFetch = async (url, init) => {
    const parsed = JSON.parse(init.body);
    fetchCalls.push({ url, headers: init.headers, count: parsed.length });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          data: parsed.map((_, i) =>
            fetchCalls.length === 2 && i === 0
              ? {
                  status: 'error',
                  message: 'Not registered',
                  details: { error: 'DeviceNotRegistered' },
                }
              : { status: 'ok', id: `ticket-${fetchCalls.length}-${i}` }
          ),
        };
      },
    };
  };

  const results = await sendExpoPushMessages(messages, {
    fetchImpl: fakeFetch,
    expoAccessToken: 'expo_secret_token',
  });

  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0].count, 100);
  assert.equal(fetchCalls[1].count, 50);
  assert.equal(fetchCalls[0].headers.Authorization, 'Bearer expo_secret_token');
  assert.equal(results.length, 150);
  assert.equal(results[100].ok, false);
  assert.equal(results[100].invalidToken, true);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].ticketId, 'ticket-1-0');
});

test('notify-checkin authenticates mobile athlete JWT, ignores body athlete_id, and dedupes', async () => {
  let claimCall = 0;
  const fetchCalls = [];
  const mock = createPushMockAdmin({
    claimCheckinFn: () => {
      claimCall += 1;
      if (claimCall === 1) {
        return [
          {
            delivery_id: 'del-checkin-1',
            tokens: ['ExponentPushToken[good_1]', 'ExponentPushToken[dead_2]'],
          },
        ];
      }
      return [];
    },
  });

  const handler = createNotifyCheckInHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    fetchImpl: async (_url, init) => {
      fetchCalls.push(JSON.parse(init.body));
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            data: [
              { status: 'ok', id: 'ticket-good-1' },
              {
                status: 'error',
                message: 'Device unregistered',
                details: { error: 'DeviceNotRegistered' },
              },
            ],
          };
        },
      };
    },
  });

  // First call: claims + sends + marks sent + disables dead_2
  const res1 = createFakeRes();
  await handler(
    {
      method: 'POST',
      headers: { authorization: 'Bearer athlete.jwt' },
      body: { athlete_id: '99999999-9999-4999-8999-999999999999' },
    },
    res1
  );

  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.claimed, true);
  assert.equal(res1.body.sent, 1);
  assert.equal(res1.body.disabledTokens, 1);
  assert.equal(mock.calls.rpcs[0].params.p_athlete_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(mock.calls.rpcs[0].params.p_gym_date, null);
  assert.equal(mock.calls.finalized[0].p_status, 'sent');
  assert.deepEqual(mock.calls.finalized[0].p_invalid_tokens, ['ExponentPushToken[dead_2]']);

  // Second call same day: claim returns [] -> 0 Expo requests
  const res2 = createFakeRes();
  await handler({ method: 'POST', headers: { authorization: 'Bearer athlete.jwt' }, body: {} }, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.claimed, false);
  assert.equal(fetchCalls.length, 1);
});

test('notify-checkin enforces coach 403, missing auth 401, and internal webhook secret', async () => {
  // Coach rejected with 403
  const coachMock = createPushMockAdmin({ athleteAccount: null });
  const coachRes = createFakeRes();
  await createNotifyCheckInHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => coachMock.admin,
  })({ method: 'POST', headers: { authorization: 'Bearer coach.jwt' }, body: {} }, coachRes);
  assert.equal(coachRes.statusCode, 403);

  // Invalid internal secret -> 401
  const badSecretRes = createFakeRes();
  await createNotifyCheckInHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => coachMock.admin,
  })(
    {
      method: 'POST',
      headers: { 'x-internal-secret': 'wrong-secret' },
      body: { record: { athlete_id: '22222222-2222-4222-8222-222222222222' } },
    },
    badSecretRes
  );
  assert.equal(badSecretRes.statusCode, 401);

  // Valid internal DB webhook INSERT triggers coach-logged check-in notification
  const webhookMock = createPushMockAdmin({
    checkinClaims: [{ delivery_id: 'del-coach-1', tokens: ['ExponentPushToken[coach_ath]'] }],
  });
  const okWebhookRes = createFakeRes();
  await createNotifyCheckInHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => webhookMock.admin,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { data: [{ status: 'ok', id: 'ticket-coach-1' }] };
      },
    }),
  })(
    {
      method: 'POST',
      headers: { 'x-internal-secret': BASE_ENV.INTERNAL_NOTIFY_SECRET },
      body: {
        type: 'INSERT',
        table: 'attendance_records',
        record: {
          athlete_id: '22222222-2222-4222-8222-222222222222',
          gym_date: '2026-12-06',
          source: 'coach',
        },
      },
    },
    okWebhookRes
  );

  assert.equal(okWebhookRes.statusCode, 200);
  assert.equal(okWebhookRes.body.sent, 1);
  assert.equal(webhookMock.calls.rpcs[0].params.p_athlete_id, '22222222-2222-4222-8222-222222222222');
  assert.equal(webhookMock.calls.rpcs[0].params.p_gym_date, '2026-12-06');
});

test('kiosk check_in sends push only when !already_checked_in and stays non-blocking on push error', async () => {
  const athleteUuid = '11111111-1111-4111-8111-111111111111';
  const notifiedIds = [];

  // 1. Fresh check-in even when push helper throws -> kiosk still returns 200!
  const freshMock = createPushMockAdmin({
    kioskCheckInRow: { first_name: 'Nia', already_checked_in: false },
  });
  const kioskThrowHandler = createKioskHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => freshMock.admin,
    delay: async () => {},
    sendCheckInNotification: async (_admin, id) => {
      notifiedIds.push(id);
      throw new Error('Expo outage');
    },
  });

  const resFresh = createFakeRes();
  await kioskThrowHandler(
    {
      method: 'POST',
      headers: { 'x-kiosk-code': BASE_ENV.KIOSK_CODE },
      body: { action: 'check_in', athlete_id: athleteUuid },
    },
    resFresh
  );

  assert.equal(resFresh.statusCode, 200);
  assert.deepEqual(resFresh.body, { first_name: 'Nia', already_checked_in: false });
  assert.deepEqual(notifiedIds, [athleteUuid]);

  // 2. Duplicate kiosk tap (already_checked_in: true) -> notify helper not called
  const repeatMock = createPushMockAdmin({
    kioskCheckInRow: { first_name: 'Nia', already_checked_in: true },
  });
  let repeatNotified = false;
  const resRepeat = createFakeRes();
  await createKioskHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => repeatMock.admin,
    delay: async () => {},
    sendCheckInNotification: async () => {
      repeatNotified = true;
    },
  })(
    {
      method: 'POST',
      headers: { 'x-kiosk-code': BASE_ENV.KIOSK_CODE },
      body: { action: 'check_in', athlete_id: athleteUuid },
    },
    resRepeat
  );

  assert.equal(resRepeat.statusCode, 200);
  assert.equal(resRepeat.body.already_checked_in, true);
  assert.equal(repeatNotified, false);
});

test('cron-notifications enforces POST/CRON_SECRET, dispatches RSVP + overdue batches, and handles network failure', async () => {
  // 405 on GET
  const getRes = createFakeRes();
  await createCronNotificationsHandler({ getEnv: () => BASE_ENV })({ method: 'GET', headers: {} }, getRes);
  assert.equal(getRes.statusCode, 405);

  // 500 when CRON_SECRET missing/short
  const badCfgRes = createFakeRes();
  await createCronNotificationsHandler({
    getEnv: () => ({ ...BASE_ENV, CRON_SECRET: 'short' }),
  })({ method: 'POST', headers: { authorization: 'Bearer short' } }, badCfgRes);
  assert.equal(badCfgRes.statusCode, 500);

  // 401 when bearer token does not match
  const unauthRes = createFakeRes();
  await createCronNotificationsHandler({ getEnv: () => BASE_ENV })(
    { method: 'POST', headers: { authorization: 'Bearer wrong_token_value' } },
    unauthRes
  );
  assert.equal(unauthRes.statusCode, 401);

  // 200 full run: 1 RSVP sent, 1 Overdue failed on Expo HTTP 503
  let callNum = 0;
  const mock = createPushMockAdmin({
    rsvpClaims: [
      {
        delivery_id: 'del-rsvp-1',
        athlete_id: 'ath-1',
        event_id: 'evt-1',
        tokens: ['ExponentPushToken[rsvp_1]'],
      },
    ],
    overdueClaims: [
      {
        delivery_id: 'del-ov-1',
        athlete_id: 'ath-2',
        tokens: ['ExponentPushToken[ov_1]'],
      },
    ],
  });

  const cronRes = createFakeRes();
  await createCronNotificationsHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    fetchImpl: async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { data: [{ status: 'ok', id: 'ticket-rsvp-1' }] };
          },
        };
      }
      return {
        ok: false,
        status: 503,
        async json() {
          return { errors: [{ message: 'Expo service unavailable' }] };
        },
      };
    },
  })(
    {
      method: 'POST',
      headers: { authorization: `Bearer ${BASE_ENV.CRON_SECRET}` },
    },
    cronRes
  );

  assert.equal(cronRes.statusCode, 200);
  assert.deepEqual(cronRes.body, {
    ok: true,
    rsvp: { claimed: 1, sent: 1, failed: 0, disabledTokens: 0 },
    overdue: { claimed: 1, sent: 0, failed: 1, disabledTokens: 0 },
    sent: 1,
    failed: 1,
    disabledTokens: 0,
  });
  assert.equal(mock.calls.finalized[0].p_status, 'sent');
  assert.equal(mock.calls.finalized[1].p_status, 'failed');
  assert.match(mock.calls.finalized[1].p_error, /Expo service unavailable/);
});

test('cron-notifications handles partial claim failure without dropping claimed RSVP deliveries', async () => {
  const mock = createPushMockAdmin({
    rsvpClaims: [
      {
        delivery_id: 'del-rsvp-partial',
        athlete_id: 'ath-1',
        event_id: 'evt-1',
        tokens: ['ExponentPushToken[rsvp_partial]'],
      },
    ],
    claimOverdueError: { message: 'overdue query failed' },
  });

  const res = createFakeRes();
  await createCronNotificationsHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => mock.admin,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { data: [{ status: 'ok', id: 'ticket-partial-1' }] };
      },
    }),
  })(
    {
      method: 'POST',
      headers: { authorization: `Bearer ${BASE_ENV.CRON_SECRET}` },
    },
    res
  );

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, 'PARTIAL_CLAIM_FAILURE');
  assert.equal(res.body.rsvp.sent, 1);
});

test('GitHub Actions cron workflow targets /api/cron-notifications on hourly schedule', () => {
  const workflowPath = path.resolve(__dirname, '..', '.github', 'workflows', 'notifications-cron.yml');
  const yml = fs.readFileSync(workflowPath, 'utf8');
  assert.match(yml, /cron:\s*'5 \* \* \* \*'/);
  assert.match(yml, /workflow_dispatch:/);
  assert.match(yml, /KONG_API_BASE_URL/);
  assert.match(yml, /CRON_SECRET/);
  assert.match(yml, /\/api\/cron-notifications/);
});
