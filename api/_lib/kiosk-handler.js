// api/_lib/kiosk-handler.js
// POST /api/kiosk — kiosk roster and check-in endpoint with non-blocking check-in push hook.

const { createClient } = require('@supabase/supabase-js');
const { timingSafeSecretEqual } = require('./auth');
const { isPlainObject, sendJson } = require('./http');
const { sendCheckInNotification } = require('./push');

const MAX_BODY_BYTES = 2048;
const UNAUTHORIZED_DELAY_MS = 700;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bodyTooLarge(req) {
  const rawLength = req.headers['content-length'];

  if (rawLength !== undefined) {
    const length = Number(rawLength);
    if (!Number.isFinite(length) || length < 0 || length > MAX_BODY_BYTES) {
      return true;
    }
  }

  try {
    return Buffer.byteLength(JSON.stringify(req.body || {}), 'utf8') > MAX_BODY_BYTES;
  } catch {
    return true;
  }
}

/**
 * Builds the kiosk endpoint handler with injectable deps for unit tests.
 */
function createKioskHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);
  const createSupabaseClient = deps.createSupabaseClient || createClient;
  const waitMs = deps.delay || delay;
  const notifyCheckIn = deps.sendCheckInNotification || sendCheckInNotification;
  const fetchImpl = deps.fetchImpl;
  const endpoint = deps.endpoint;

  return async function kioskHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      const env = getEnv();
      const kioskCode = env.KIOSK_CODE;
      const supabaseUrl = env.SUPABASE_URL;
      const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;

      if (typeof kioskCode !== 'string' || kioskCode.length < 24) {
        sendJson(res, 500, { error: 'kiosk not configured' });
        return;
      }

      const providedCode =
        typeof req.headers['x-kiosk-code'] === 'string' ? req.headers['x-kiosk-code'] : '';

      if (!timingSafeSecretEqual(providedCode, kioskCode)) {
        await waitMs(UNAUTHORIZED_DELAY_MS);
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }

      if (bodyTooLarge(req)) {
        sendJson(res, 400, { error: 'bad_request' });
        return;
      }

      const body = req.body;
      if (!isPlainObject(body) || typeof body.action !== 'string') {
        sendJson(res, 400, { error: 'bad_request' });
        return;
      }

      if (!supabaseUrl || !serviceRoleKey) {
        console.error('kiosk: missing Supabase environment variables');
        sendJson(res, 500, { error: 'server_error' });
        return;
      }

      const admin = createSupabaseClient(supabaseUrl, serviceRoleKey);

      if (body.action === 'roster') {
        const { data, error } = await admin.rpc('kiosk_roster');

        if (error || !Array.isArray(data)) {
          console.error(
            'kiosk roster failed:',
            error && error.code ? error.code : 'unexpected response'
          );
          sendJson(res, 502, { error: 'server_error' });
          return;
        }

        const athletes = data
          .filter((row) => row && typeof row.athlete_id === 'string')
          .map((row) => ({
            id: row.athlete_id,
            first_name: typeof row.first_name === 'string' ? row.first_name : '',
            last_initial: typeof row.last_initial === 'string' ? row.last_initial : '',
          }));

        sendJson(res, 200, { athletes });
        return;
      }

      if (body.action === 'check_in') {
        if (typeof body.athlete_id !== 'string' || !UUID_RE.test(body.athlete_id)) {
          sendJson(res, 400, { error: 'bad_request' });
          return;
        }

        const { data, error } = await admin.rpc('kiosk_check_in', {
          p_athlete_id: body.athlete_id,
        });

        if (error) {
          const message = typeof error.message === 'string' ? error.message : '';

          if (message.startsWith('ATHLETE_NOT_FOUND')) {
            sendJson(res, 404, { error: 'not_found' });
            return;
          }

          if (message.startsWith('INACTIVE_ATHLETE')) {
            sendJson(res, 403, { error: 'inactive' });
            return;
          }

          if (message.startsWith('OUTSIDE_CHECKIN_WINDOW')) {
            const match = /^OUTSIDE_CHECKIN_WINDOW:\s*(.+?)(?:\s*\([^)]+\))?\s*$/i.exec(message);
            const detail = match && match[1] ? match[1].trim().replace(/\.+$/, '') : '';
            sendJson(res, 403, {
              error: 'outside_window',
              message: detail
                ? `${detail}.`
                : 'Check-in is closed right now. Open Mon–Thu 5:45–7:30 PM · Sun 10:30 AM–12:30 PM.',
            });
            return;
          }

          console.error('kiosk check-in failed:', error.code || 'rpc_error');
          sendJson(res, 502, { error: 'server_error' });
          return;
        }

        let row = null;
        if (Array.isArray(data)) {
          row = data[0];
        } else if (data && typeof data === 'object') {
          row = data;
        }

        if (!row || typeof row.first_name !== 'string') {
          console.error('kiosk check-in failed: unexpected response');
          sendJson(res, 502, { error: 'server_error' });
          return;
        }

        if (row.already_checked_in !== true) {
          try {
            await notifyCheckIn(admin, body.athlete_id, null, {
              expoAccessToken: env.EXPO_ACCESS_TOKEN,
              fetchImpl,
              endpoint,
              timeoutMs: 2500,
            });
          } catch (notifyErr) {
            const msg =
              notifyErr instanceof Error ? notifyErr.message : String(notifyErr || 'unknown');
            console.error('kiosk check-in push failed:', msg);
          }
        }

        sendJson(res, 200, {
          first_name: row.first_name,
          already_checked_in: row.already_checked_in === true,
        });
        return;
      }

      sendJson(res, 400, { error: 'bad_request' });
    } catch (err) {
      console.error('kiosk endpoint error:', err && err.name ? err.name : 'unknown');

      if (!res.headersSent) {
        sendJson(res, 500, { error: 'server_error' });
      }
    }
  };
}

module.exports = {
  createKioskHandler,
};
