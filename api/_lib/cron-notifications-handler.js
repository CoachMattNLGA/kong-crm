// api/_lib/cron-notifications-handler.js
// POST /api/cron-notifications — hourly dispatcher for day-before RSVP reminders
// and 7-day-capped overdue payment reminders.

const { createClient } = require('@supabase/supabase-js');
const { extractBearerToken, timingSafeSecretEqual } = require('./auth');
const { sendJson } = require('./http');
const {
  buildOverduePaymentMessage,
  buildRsvpReminderMessage,
  dispatchClaimedDeliveries,
  unwrapRows,
} = require('./push');

const MIN_CRON_SECRET_LEN = 16;

function emptySummary() {
  return { claimed: 0, sent: 0, failed: 0, disabledTokens: 0 };
}

/**
 * Builds the cron notification dispatcher handler with injectable deps for unit tests.
 */
function createCronNotificationsHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);
  const createSupabaseClient = deps.createSupabaseClient || createClient;
  const fetchImpl = deps.fetchImpl;
  const endpoint = deps.endpoint;

  return async function cronNotificationsHandler(req, res) {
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
    const cronSecret = env.CRON_SECRET;

    if (
      !supabaseUrl ||
      !serviceRoleKey ||
      typeof cronSecret !== 'string' ||
      cronSecret.length < MIN_CRON_SECRET_LEN
    ) {
      sendJson(res, 500, {
        error: 'SERVER_MISCONFIGURED',
        message: 'Server is missing required environment variables.',
      });
      return;
    }

    const providedToken = extractBearerToken(req);
    if (!timingSafeSecretEqual(providedToken, cronSecret)) {
      sendJson(res, 401, {
        error: 'UNAUTHORIZED',
        message: 'Invalid or missing cron bearer token.',
      });
      return;
    }

    const admin = createSupabaseClient(supabaseUrl, serviceRoleKey);
    const pushOptions = {
      expoAccessToken: env.EXPO_ACCESS_TOKEN,
      fetchImpl,
      endpoint,
    };

    let rsvpSummary = emptySummary();
    let overdueSummary = emptySummary();
    const claimErrors = [];

    try {
      const { data: rsvpData, error: rsvpErr } = await admin.rpc('claim_due_rsvp_reminders');
      if (rsvpErr) {
        claimErrors.push(`rsvp: ${rsvpErr.message || rsvpErr.code || 'rpc_error'}`);
        console.error('claim_due_rsvp_reminders failed:', rsvpErr.message || rsvpErr.code);
      } else {
        rsvpSummary = await dispatchClaimedDeliveries(
          admin,
          unwrapRows(rsvpData),
          (token, claim) => buildRsvpReminderMessage(token, claim.event_id),
          pushOptions
        );
      }

      const { data: overdueData, error: overdueErr } = await admin.rpc(
        'claim_due_overdue_reminders'
      );
      if (overdueErr) {
        claimErrors.push(`overdue: ${overdueErr.message || overdueErr.code || 'rpc_error'}`);
        console.error('claim_due_overdue_reminders failed:', overdueErr.message || overdueErr.code);
      } else {
        overdueSummary = await dispatchClaimedDeliveries(
          admin,
          unwrapRows(overdueData),
          (token) => buildOverduePaymentMessage(token),
          pushOptions
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'unknown_error');
      console.error('cron-notifications unexpected error:', msg);
      sendJson(res, 500, {
        error: 'SERVER_ERROR',
        message: 'Failed to dispatch scheduled notifications.',
      });
      return;
    }

    const totals = {
      rsvp: rsvpSummary,
      overdue: overdueSummary,
      sent: rsvpSummary.sent + overdueSummary.sent,
      failed: rsvpSummary.failed + overdueSummary.failed,
      disabledTokens: rsvpSummary.disabledTokens + overdueSummary.disabledTokens,
    };

    if (claimErrors.length > 0) {
      sendJson(res, 500, {
        ok: false,
        error: 'PARTIAL_CLAIM_FAILURE',
        ...totals,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      ...totals,
    });
  };
}

module.exports = {
  createCronNotificationsHandler,
};
