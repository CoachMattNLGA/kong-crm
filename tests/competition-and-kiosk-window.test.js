// tests/competition-and-kiosk-window.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createKioskHandler } = require('../api/_lib/kiosk-handler');

const BASE_ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
  EXPO_ACCESS_TOKEN: 'expo_test_access_token',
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

test('kiosk handler returns 403 outside_window with schedule copy and skips push notifications', async () => {
  let pushCalled = false;
  const handler = createKioskHandler({
    getEnv: () => BASE_ENV,
    sendCheckInNotification: async () => {
      pushCalled = true;
    },
    createSupabaseClient: () => ({
      async rpc(fnName) {
        assert.equal(fnName, 'kiosk_check_in');
        return {
          data: null,
          error: {
            code: 'P0001',
            message:
              'OUTSIDE_CHECKIN_WINDOW: Check-in is only open Mon–Thu 5:45–7:30 PM · Sun 10:30 AM–12:30 PM (America/New_York)',
          },
        };
      },
    }),
  });

  const res = createFakeRes();
  await handler(
    {
      method: 'POST',
      headers: { 'x-kiosk-code': BASE_ENV.KIOSK_CODE },
      body: {
        action: 'check_in',
        athlete_id: '11111111-1111-4111-8111-111111111111',
      },
    },
    res
  );

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'outside_window');
  assert.equal(
    res.body.message,
    'Check-in is only open Mon–Thu 5:45–7:30 PM · Sun 10:30 AM–12:30 PM.'
  );
  assert.equal(pushCalled, false);
});

test('kiosk handler uses fallback message when OUTSIDE_CHECKIN_WINDOW has no suffix detail', async () => {
  const handler = createKioskHandler({
    getEnv: () => BASE_ENV,
    createSupabaseClient: () => ({
      async rpc() {
        return {
          data: null,
          error: { code: 'P0001', message: 'OUTSIDE_CHECKIN_WINDOW' },
        };
      },
    }),
  });

  const res = createFakeRes();
  await handler(
    {
      method: 'POST',
      headers: { 'x-kiosk-code': BASE_ENV.KIOSK_CODE },
      body: {
        action: 'check_in',
        athlete_id: '11111111-1111-4111-8111-111111111111',
      },
    },
    res
  );

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error, 'outside_window');
  assert.match(res.body.message, /Mon–Thu 5:45–7:30 PM/);
});

test('client JS files parse cleanly and wire competition edit, division suggestions, and kiosk outside_window', () => {
  const root = path.resolve(__dirname, '..');
  const appJs = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const supabaseJs = fs.readFileSync(path.join(root, 'supabase.js'), 'utf8');
  const kioskJs = fs.readFileSync(path.join(root, 'kiosk.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(root, 'styles.css'), 'utf8');

  assert.doesNotThrow(() => new vm.Script(appJs, { filename: 'app.js' }));
  assert.doesNotThrow(() => new vm.Script(supabaseJs, { filename: 'supabase.js' }));
  assert.doesNotThrow(() => new vm.Script(kioskJs, { filename: 'kiosk.js' }));

  assert.match(supabaseJs, /async function dbUpdateComp\(c\)/);
  assert.match(appJs, /Adult NOGI \/ Male \/ M50 \/ Intermediate \/ Under 210lbs/);
  assert.match(appJs, /data-edit-comp/);
  assert.match(appJs, /dbUpdateComp\(updatedComp\)/);
  assert.match(indexHtml, /id="comp-division-suggestions"/);
  assert.match(indexHtml, /<div class="th-row ct7">/);
  assert.match(stylesCss, /\.ct7\s*\{/);
  assert.match(kioskJs, /data\.error === 'outside_window'/);
});
