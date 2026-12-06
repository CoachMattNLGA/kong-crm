// api/_lib/create-portal-session-handler.js
// POST /api/create-portal-session — opens Stripe Customer Portal for the authenticated athlete.

const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');
const { requireAthlete } = require('./auth');
const { sendJson } = require('./http');

function normalizeSiteUrl(siteUrl) {
  return String(siteUrl || '').trim().replace(/\/+$/, '');
}

/**
 * Builds the Stripe Billing Portal session endpoint with injectable deps for unit testing.
 */
function createPortalSessionHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);
  const createSupabaseClient = deps.createSupabaseClient || createClient;
  const createStripeClient = deps.createStripeClient || ((secretKey) => Stripe(secretKey));

  return async function createPortalSession(req, res) {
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
    const stripeSecretKey = env.STRIPE_SECRET_KEY;
    const siteUrl = normalizeSiteUrl(env.SITE_URL);
    const portalConfigurationId =
      typeof env.STRIPE_PORTAL_CONFIGURATION_ID === 'string'
        ? env.STRIPE_PORTAL_CONFIGURATION_ID.trim()
        : '';

    if (!supabaseUrl || !serviceRoleKey || !stripeSecretKey || !/^https?:\/\//i.test(siteUrl)) {
      sendJson(res, 500, {
        error: 'SERVER_MISCONFIGURED',
        message: 'Server is missing required environment variables.',
      });
      return;
    }

    const admin = createSupabaseClient(supabaseUrl, serviceRoleKey);
    const auth = await requireAthlete(req, admin);
    if (!auth.ok) {
      sendJson(res, auth.status, auth.payload);
      return;
    }

    // Never trust any athleteId/customerId in request body; load strictly for auth.athleteId.
    const { data: athlete, error: athleteErr } = await admin
      .from('athletes')
      .select('id, stripe_customer_id')
      .eq('id', auth.athleteId)
      .maybeSingle();

    if (athleteErr) {
      console.error('athletes lookup failed:', athleteErr.message || athleteErr.code || 'db_error');
      sendJson(res, 500, {
        error: 'SERVER_ERROR',
        message: 'Could not load billing profile.',
      });
      return;
    }

    const customerId =
      athlete && typeof athlete.stripe_customer_id === 'string'
        ? athlete.stripe_customer_id.trim()
        : '';

    if (!athlete || !customerId) {
      sendJson(res, 409, {
        code: 'NO_STRIPE_CUSTOMER',
        error: 'NO_STRIPE_CUSTOMER',
        message:
          'No Stripe billing profile is linked to your account yet. Contact your coach for a payment link.',
      });
      return;
    }

    try {
      const stripe = createStripeClient(stripeSecretKey);
      const portalParams = {
        customer: customerId,
        return_url: `${siteUrl}/billing-return`,
      };
      if (portalConfigurationId) {
        portalParams.configuration = portalConfigurationId;
      }

      const session = await stripe.billingPortal.sessions.create(portalParams);
      if (!session || typeof session.url !== 'string' || !session.url) {
        sendJson(res, 500, {
          error: 'PORTAL_CREATE_FAILED',
          message: 'Stripe did not return a billing portal URL.',
        });
        return;
      }

      sendJson(res, 200, { url: session.url });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'unknown_error');
      console.error('Stripe billing portal session error:', msg);
      sendJson(res, 500, {
        error: 'PORTAL_CREATE_FAILED',
        message: 'Could not open Stripe billing portal. Please try again.',
      });
    }
  };
}

module.exports = {
  createPortalSessionHandler,
  normalizeSiteUrl,
};
