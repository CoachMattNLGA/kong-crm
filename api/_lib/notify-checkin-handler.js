// api/_lib/notify-checkin-handler.js
// POST /api/notify-checkin — sends a deduplicated check-in confirmation push
// for either the authenticated mobile athlete or an internal attendance_records DB webhook.

const { createClient } = require('@supabase/supabase-js');
const { requireAthlete, timingSafeSecretEqual } = require('./auth');
const { isPlainObject, sendJson } = require('./http');
const { sendCheckInNotification } = require('./push');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_INTERNAL_SECRET_LEN = 16;

function getHeader(req, lowerName) {
  const headers = (req && req.headers) || {};
  const direct = headers[lowerName];
  if (typeof direct === 'string') return direct;
  const matchKey = Object.keys(headers).find((k) => k.toLowerCase() === lowerName);
  return matchKey && typeof headers[matchKey] === 'string' ? headers[matchKey] : null;
}

/**
 * Builds the /api/notify-checkin handler with injectable deps for unit tests.
 */
function createNotifyCheckInHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);
  const createSupabaseClient = deps.createSupabaseClient || createClient;
  const fetchImpl = deps.fetchImpl;
  const endpoint = deps.endpoint;

  return async function notifyCheckInHandler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, {
        error: 'METHOD_NOT_ALLOWED',
        message: 'Method not allowed.',
      });
      return;
    }

    const env = getEnv();
    const supabaseUrl = env.SUPABASE_URL;
    const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceRoleKey) {
      sendJson(res, 500, {
        error: 'SERVER_MISCONFIGURED',
        message: 'Server is missing required environment variables.',
      });
      return;
    }

    const admin = createSupabaseClient(supabaseUrl, serviceRoleKey);
    const pushOptions = {
      expoAccessToken: env.EXPO_ACCESS_TOKEN,
      fetchImpl,
      endpoint,
    };

    const providedInternalSecret = getHeader(req, 'x-internal-secret');
    if (providedInternalSecret !== null) {
      const expectedSecret = env.INTERNAL_NOTIFY_SECRET;
      if (
        typeof expectedSecret !== 'string' ||
        expectedSecret.length < MIN_INTERNAL_SECRET_LEN
      ) {
        sendJson(res, 500, {
          error: 'SERVER_MISCONFIGURED',
          message: 'Internal notification secret is not configured.',
        });
        return;
      }

      if (!timingSafeSecretEqual(providedInternalSecret, expectedSecret)) {
        sendJson(res, 401, {
          error: 'UNAUTHORIZED',
          message: 'Invalid internal notification secret.',
        });
        return;
      }

      const body = req.body;
      if (!isPlainObject(body)) {
        sendJson(res, 400, {
          error: 'BAD_REQUEST',
          message: 'Request body must be a JSON object.',
        });
        return;
      }

      if (
        (typeof body.type === 'string' && body.type.toUpperCase() !== 'INSERT') ||
        (typeof body.table === 'string' && body.table !== 'attendance_records')
      ) {
        sendJson(res, 200, { ok: true, skipped: true });
        return;
      }

      const record = isPlainObject(body.record) ? body.record : body;
      const athleteId =
        record && typeof record.athlete_id === 'string' ? record.athlete_id.trim() : '';

      if (!UUID_RE.test(athleteId)) {
        sendJson(res, 400, {
          error: 'BAD_REQUEST',
          message: 'Valid athlete_id is required.',
        });
        return;
      }

      let gymDate = null;
      if (record.gym_date !== undefined && record.gym_date !== null) {
        if (typeof record.gym_date !== 'string' || !DATE_RE.test(record.gym_date.trim())) {
          sendJson(res, 400, {
            error: 'BAD_REQUEST',
            message: 'gym_date must be YYYY-MM-DD when provided.',
          });
          return;
        }
        gymDate = record.gym_date.trim();
      }

      try {
        const result = await sendCheckInNotification(admin, athleteId, gymDate, pushOptions);
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || 'unknown_error');
        console.error('notify-checkin internal error:', msg);
        sendJson(res, 500, {
          error: 'SERVER_ERROR',
          message: 'Could not process check-in notification.',
        });
      }
      return;
    }

    // Authenticated athlete path (never reads athlete_id from req.body).
    const auth = await requireAthlete(req, admin);
    if (!auth.ok) {
      sendJson(res, auth.status, auth.payload);
      return;
    }

    try {
      const result = await sendCheckInNotification(admin, auth.athleteId, null, pushOptions);
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'unknown_error');
      console.error('notify-checkin athlete error:', msg);
      sendJson(res, 500, {
        error: 'SERVER_ERROR',
        message: 'Could not process check-in notification.',
      });
    }
  };
}

module.exports = {
  createNotifyCheckInHandler,
};
