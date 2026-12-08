// api/_lib/stripe-webhook-handler.js
// Reliable Stripe webhook claim/retry/finalize lifecycle and subscription sync.

const { createClient } = require('@supabase/supabase-js');
const Stripe = require('stripe');
const {
  DEFAULT_GYM_TIMEZONE,
  getStripeId,
  resolveTimeZone,
  sendJson,
  toGymDateString,
} = require('./http');

const MAX_WEBHOOK_ERROR_LEN = 500;

/**
 * Reads the unparsed request body buffer required for Stripe signature verification.
 */
function getRawBody(req) {
  if (Buffer.isBuffer(req.rawBody)) {
    return Promise.resolve(req.rawBody);
  }
  if (Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function unwrapSingleRow(data) {
  if (Array.isArray(data)) {
    return data[0] || null;
  }
  return data && typeof data === 'object' ? data : null;
}

function formatErrorMessage(err) {
  if (err instanceof Error && err.message) {
    return err.message.slice(0, MAX_WEBHOOK_ERROR_LEN);
  }
  if (typeof err === 'string' && err.trim().length > 0) {
    return err.slice(0, MAX_WEBHOOK_ERROR_LEN);
  }
  if (err && typeof err === 'object' && typeof err.message === 'string' && err.message.trim().length > 0) {
    const prefix = typeof err.code === 'string' && err.code ? `${err.code}: ` : '';
    return `${prefix}${err.message}`.slice(0, MAX_WEBHOOK_ERROR_LEN);
  }
  return String(JSON.stringify(err) || 'Unknown webhook error').slice(0, MAX_WEBHOOK_ERROR_LEN);
}

async function getGymTimezone(admin) {
  const { data, error } = await admin
    .from('app_settings')
    .select('value')
    .eq('key', 'gym_timezone')
    .maybeSingle();

  if (error) {
    throw error;
  }

  return resolveTimeZone(data && data.value ? data.value : DEFAULT_GYM_TIMEZONE);
}

async function updateAthleteById(admin, athleteId, patch) {
  const { error } = await admin.from('athletes').update(patch).eq('id', athleteId);
  if (error) {
    throw error;
  }
}

async function findAthleteByCustomerId(admin, customerId) {
  const { data, error } = await admin
    .from('athletes')
    .select('id, payment_status, overdue_since, stripe_subscription_id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();

  if (error) {
    throw error;
  }
  return data || null;
}

function extractSubscriptionPeriodEnd(invoice) {
  const lineItems =
    invoice && invoice.lines && Array.isArray(invoice.lines.data) ? invoice.lines.data : [];
  const subLine =
    lineItems.find(
      (line) =>
        line &&
        (line.type === 'subscription' ||
          Boolean(line.subscription) ||
          Boolean(line.subscription_item) ||
          Boolean(line.parent && line.parent.subscription_item_details))
    ) || lineItems[0];

  if (subLine && subLine.period && typeof subLine.period.end === 'number') {
    return subLine.period.end;
  }
  return null;
}

function extractInvoiceSubscriptionId(invoice) {
  return (
    getStripeId(invoice && invoice.subscription) ||
    getStripeId(
      invoice &&
        invoice.parent &&
        invoice.parent.subscription_details &&
        invoice.parent.subscription_details.subscription
    ) ||
    null
  );
}

function extractSubscriptionCurrentPeriodEnd(subscription) {
  if (subscription && typeof subscription.current_period_end === 'number') {
    return subscription.current_period_end;
  }
  const items =
    subscription && subscription.items && Array.isArray(subscription.items.data)
      ? subscription.items.data
      : [];
  const firstItem = items.find((item) => item && typeof item.current_period_end === 'number');
  return firstItem ? firstItem.current_period_end : null;
}

async function handleCheckoutSessionCompleted(admin, session, gymTimezone, nowSeconds) {
  if (!session || (session.mode && session.mode !== 'subscription')) {
    return;
  }
  if (session.payment_status === 'unpaid') {
    return;
  }

  const athleteId =
    (session.metadata && typeof session.metadata.athlete_id === 'string' && session.metadata.athlete_id) ||
    (typeof session.client_reference_id === 'string' && session.client_reference_id) ||
    null;

  if (!athleteId) {
    return;
  }

  const customerId = getStripeId(session.customer);
  const subscriptionId = getStripeId(session.subscription);
  const paidEpoch = typeof session.created === 'number' ? session.created : nowSeconds();

  const patch = {
    payment_status: 'active',
    last_payment_date: toGymDateString(paidEpoch, gymTimezone),
    overdue_since: null,
  };
  if (customerId) {
    patch.stripe_customer_id = customerId;
  }
  if (subscriptionId) {
    patch.stripe_subscription_id = subscriptionId;
  }

  await updateAthleteById(admin, athleteId, patch);
}

async function handleInvoicePaymentSucceeded(admin, invoice, gymTimezone, nowSeconds) {
  if (!invoice) {
    return;
  }

  const customerId = getStripeId(invoice.customer);
  const subscriptionId = extractInvoiceSubscriptionId(invoice);
  const fallbackAthleteId =
    (invoice.subscription_details &&
      invoice.subscription_details.metadata &&
      invoice.subscription_details.metadata.athlete_id) ||
    (invoice.parent &&
      invoice.parent.subscription_details &&
      invoice.parent.subscription_details.metadata &&
      invoice.parent.subscription_details.metadata.athlete_id) ||
    null;

  const athlete = customerId ? await findAthleteByCustomerId(admin, customerId) : null;
  if (!athlete && !fallbackAthleteId) {
    return;
  }

  const paidEpoch =
    (invoice.status_transitions && typeof invoice.status_transitions.paid_at === 'number'
      ? invoice.status_transitions.paid_at
      : null) ||
    (typeof invoice.created === 'number' ? invoice.created : nowSeconds());

  const periodEnd = extractSubscriptionPeriodEnd(invoice);
  const patch = {
    payment_status: 'active',
    last_payment_date: toGymDateString(paidEpoch, gymTimezone),
    overdue_since: null,
  };

  if (periodEnd !== null) {
    patch.next_payment_due = toGymDateString(periodEnd, gymTimezone);
  }
  if (subscriptionId && (!athlete || !athlete.stripe_subscription_id)) {
    patch.stripe_subscription_id = subscriptionId;
  }
  if (!athlete && fallbackAthleteId) {
    if (customerId) {
      patch.stripe_customer_id = customerId;
    }
    await updateAthleteById(admin, fallbackAthleteId, patch);
    return;
  }

  await updateAthleteById(admin, athlete.id, patch);
}

async function handleInvoicePaymentFailed(admin, invoice, gymTimezone, nowSeconds) {
  if (!invoice) {
    return;
  }

  const customerId = getStripeId(invoice.customer);
  if (!customerId) {
    return;
  }

  const athlete = await findAthleteByCustomerId(admin, customerId);
  if (!athlete) {
    return;
  }

  const subscriptionId = extractInvoiceSubscriptionId(invoice);
  if (
    athlete.stripe_subscription_id &&
    subscriptionId &&
    athlete.stripe_subscription_id !== subscriptionId
  ) {
    return;
  }

  const failedEpoch = typeof invoice.created === 'number' ? invoice.created : nowSeconds();
  const overdueDate = athlete.overdue_since || toGymDateString(failedEpoch, gymTimezone);

  await updateAthleteById(admin, athlete.id, {
    payment_status: 'overdue',
    overdue_since: overdueDate,
  });
}

async function handleSubscriptionUpdated(admin, subscription, gymTimezone, nowSeconds) {
  if (!subscription) {
    return;
  }

  const customerId = getStripeId(subscription.customer);
  const subscriptionId = getStripeId(subscription.id);
  const fallbackAthleteId =
    subscription.metadata && typeof subscription.metadata.athlete_id === 'string'
      ? subscription.metadata.athlete_id
      : null;

  let athlete = customerId ? await findAthleteByCustomerId(admin, customerId) : null;
  if (!athlete && !fallbackAthleteId) {
    return;
  }

  const status = subscription.status;
  const isReactivatingOrActive = status === 'active' || status === 'trialing';

  if (
    athlete &&
    athlete.stripe_subscription_id &&
    subscriptionId &&
    athlete.stripe_subscription_id !== subscriptionId &&
    !isReactivatingOrActive
  ) {
    return;
  }

  let patch = null;
  if (status === 'active' || status === 'trialing') {
    patch = {
      payment_status: 'active',
      overdue_since: null,
    };
  } else if (status === 'past_due' || status === 'unpaid') {
    patch = {
      payment_status: 'overdue',
      overdue_since:
        (athlete && athlete.overdue_since) || toGymDateString(nowSeconds(), gymTimezone),
    };
  } else if (status === 'canceled' || status === 'incomplete_expired') {
    patch = {
      payment_status: 'cancelled',
      overdue_since: null,
    };
  } else {
    // Ignore transient 'incomplete' or unsupported states without clobbering status.
    return;
  }

  if (subscriptionId) {
    patch.stripe_subscription_id = subscriptionId;
  }
  const currentPeriodEnd = extractSubscriptionCurrentPeriodEnd(subscription);
  if (currentPeriodEnd !== null) {
    patch.next_payment_due = toGymDateString(currentPeriodEnd, gymTimezone);
  }

  if (!athlete && fallbackAthleteId) {
    if (customerId) {
      patch.stripe_customer_id = customerId;
    }
    await updateAthleteById(admin, fallbackAthleteId, patch);
    return;
  }

  await updateAthleteById(admin, athlete.id, patch);
}

async function handleSubscriptionDeleted(admin, subscription) {
  if (!subscription) {
    return;
  }

  const customerId = getStripeId(subscription.customer);
  if (!customerId) {
    return;
  }

  const athlete = await findAthleteByCustomerId(admin, customerId);
  if (!athlete) {
    return;
  }

  const subscriptionId = getStripeId(subscription.id);
  if (
    athlete.stripe_subscription_id &&
    subscriptionId &&
    athlete.stripe_subscription_id !== subscriptionId
  ) {
    return;
  }

  await updateAthleteById(admin, athlete.id, {
    payment_status: 'cancelled',
    overdue_since: null,
  });
}

async function dispatchStripeEvent(admin, event, nowSeconds) {
  const needsTimezone =
    event.type === 'checkout.session.completed' ||
    event.type === 'invoice.payment_succeeded' ||
    event.type === 'invoice.payment_failed' ||
    event.type === 'customer.subscription.updated';

  const gymTimezone = needsTimezone ? await getGymTimezone(admin) : DEFAULT_GYM_TIMEZONE;

  switch (event.type) {
    case 'checkout.session.completed':
      await handleCheckoutSessionCompleted(admin, event.data.object, gymTimezone, nowSeconds);
      break;
    case 'invoice.payment_succeeded':
      await handleInvoicePaymentSucceeded(admin, event.data.object, gymTimezone, nowSeconds);
      break;
    case 'invoice.payment_failed':
      await handleInvoicePaymentFailed(admin, event.data.object, gymTimezone, nowSeconds);
      break;
    case 'customer.subscription.updated':
      await handleSubscriptionUpdated(admin, event.data.object, gymTimezone, nowSeconds);
      break;
    case 'customer.subscription.deleted':
      await handleSubscriptionDeleted(admin, event.data.object);
      break;
    default:
      break;
  }
}

/**
 * Builds the Stripe webhook HTTP handler with injectable dependencies for tests.
 */
function createWebhookHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);
  const createSupabaseClient = deps.createSupabaseClient || createClient;
  const createStripeClient = deps.createStripeClient || ((secretKey) => Stripe(secretKey));
  const nowSeconds = deps.nowSeconds || (() => Math.floor(Date.now() / 1000));

  return async function stripeWebhookHandler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const env = getEnv();
    const supabaseUrl = env.SUPABASE_URL;
    const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY;
    const stripeSecretKey = env.STRIPE_SECRET_KEY;
    const webhookSecret = env.STRIPE_WEBHOOK_SECRET;

    if (!supabaseUrl || !serviceRoleKey || !stripeSecretKey || !webhookSecret) {
      sendJson(res, 500, { error: 'Server is missing required environment variables.' });
      return;
    }

    let rawBody;
    try {
      rawBody = await getRawBody(req);
    } catch (err) {
      console.error('Failed to read webhook body:', formatErrorMessage(err));
      sendJson(res, 400, { error: 'Invalid webhook payload.' });
      return;
    }

    const stripe = createStripeClient(stripeSecretKey);
    const signature = req.headers['stripe-signature'];

    let event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch (err) {
      console.error('Webhook signature verification failed:', formatErrorMessage(err));
      sendJson(res, 400, { error: `Webhook Error: ${formatErrorMessage(err)}` });
      return;
    }

    const admin = createSupabaseClient(supabaseUrl, serviceRoleKey);

    const { data: claimData, error: claimErr } = await admin.rpc('claim_stripe_webhook_event', {
      p_event_id: event.id,
    });
    const claimRow = unwrapSingleRow(claimData);

    if (claimErr || !claimRow || typeof claimRow.outcome !== 'string') {
      console.error('claim_stripe_webhook_event failed:', claimErr || 'empty claim response');
      sendJson(res, 500, {
        error: 'Could not claim webhook event.',
        detail: claimErr && claimErr.message ? claimErr.message : undefined,
      });
      return;
    }

    if (claimRow.outcome === 'completed') {
      sendJson(res, 200, { received: true, duplicate: true });
      return;
    }

    if (claimRow.outcome === 'in_progress') {
      sendJson(res, 409, { error: 'Webhook event is currently being processed.' });
      return;
    }

    try {
      await dispatchStripeEvent(admin, event, nowSeconds);

      const { error: finalizeErr } = await admin.rpc('finalize_stripe_webhook_event', {
        p_event_id: event.id,
        p_status: 'completed',
        p_last_error: null,
      });

      if (finalizeErr) {
        throw finalizeErr;
      }

      sendJson(res, 200, { received: true });
    } catch (err) {
      const errorMessage = formatErrorMessage(err);
      console.error('Webhook processing error:', errorMessage);

      try {
        const { error: failUpdateErr } = await admin.rpc('finalize_stripe_webhook_event', {
          p_event_id: event.id,
          p_status: 'failed',
          p_last_error: errorMessage,
        });
        if (failUpdateErr) {
          console.error('finalize_stripe_webhook_event (failed) error:', failUpdateErr.message);
        }
      } catch (finalizeCatchErr) {
        console.error(
          'finalize_stripe_webhook_event (failed) threw:',
          formatErrorMessage(finalizeCatchErr)
        );
      }

      sendJson(res, 500, { error: 'Webhook processing failed.' });
    }
  };
}

module.exports = {
  createWebhookHandler,
  dispatchStripeEvent,
  extractSubscriptionPeriodEnd,
};
