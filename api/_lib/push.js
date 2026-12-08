// api/_lib/push.js
// Privacy-safe Expo push message builders, batch sender, and Supabase delivery lifecycle.

const EXPO_PUSH_ENDPOINT = 'https://exp.push.host/api/v2/push/send';
const EXPO_BATCH_SIZE = 100;
const DEFAULT_EXPO_TIMEOUT_MS = 10000;

function unwrapRows(data) {
  if (Array.isArray(data)) {
    return data.filter((row) => row && typeof row === 'object');
  }
  if (data && typeof data === 'object') {
    return [data];
  }
  return [];
}

function buildCheckInMessage(token) {
  return {
    to: token,
    sound: 'default',
    channelId: 'default',
    priority: 'high',
    title: 'KONG',
    body: "You're checked in for today's training.",
    data: {
      type: 'checkin_confirmation',
      route: '/(tabs)',
    },
  };
}

function buildRsvpReminderMessage(token, eventId) {
  const data = {
    type: 'event_rsvp_reminder',
    route: '/(tabs)/events',
  };
  if (typeof eventId === 'string' && eventId.trim().length > 0) {
    data.eventId = eventId;
  }
  return {
    to: token,
    sound: 'default',
    channelId: 'reminders',
    priority: 'high',
    title: 'Event tomorrow',
    body: 'You have a gym event tomorrow. Open KONG for details.',
    data,
  };
}

function buildOverduePaymentMessage(token) {
  return {
    to: token,
    sound: 'default',
    channelId: 'reminders',
    priority: 'high',
    title: 'Membership update needed',
    body: 'Please review your membership payment details in KONG.',
    data: {
      type: 'overdue_payment',
      route: '/(tabs)/profile',
    },
  };
}

function chunkArray(items, chunkSize) {
  const chunks = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Dispatches Expo push messages in <= 100-message chunks.
 * Accepts tagged entries { deliveryId, token, message } or raw message objects.
 * Never throws; returns per-ticket outcomes mapped back to index/deliveryId.
 */
async function sendExpoPushMessages(entries, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const endpoint = options.endpoint || EXPO_PUSH_ENDPOINT;
  const batchSize = options.batchSize || EXPO_BATCH_SIZE;
  const timeoutMs = options.timeoutMs || DEFAULT_EXPO_TIMEOUT_MS;
  const expoAccessToken =
    typeof options.expoAccessToken === 'string' ? options.expoAccessToken.trim() : '';

  const normalized = (Array.isArray(entries) ? entries : [])
    .map((entry) => {
      if (entry && entry.message && typeof entry.message === 'object') {
        return entry;
      }
      if (entry && typeof entry === 'object' && typeof entry.to === 'string') {
        return { deliveryId: null, token: entry.to, message: entry };
      }
      return null;
    })
    .filter((item) => item && item.message && typeof item.message.to === 'string' && item.message.to.trim());

  const results = [];
  if (normalized.length === 0) {
    return results;
  }

  const headers = {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip, deflate',
    'Content-Type': 'application/json',
  };
  if (expoAccessToken) {
    headers.Authorization = `Bearer ${expoAccessToken}`;
  }

  const batches = chunkArray(normalized, batchSize);
  for (const batch of batches) {
    const payload = batch.map((item) => item.message);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      let json = null;
      try {
        json = await response.json();
      } catch {
        json = null;
      }

      if (!response.ok) {
        const apiErrMsg =
          json && Array.isArray(json.errors) && json.errors[0] && json.errors[0].message
            ? json.errors[0].message
            : `Expo Push API HTTP ${response.status}`;
        for (const item of batch) {
          results.push({
            deliveryId: item.deliveryId,
            token: item.token,
            ok: false,
            ticketId: null,
            invalidToken: false,
            error: apiErrMsg,
          });
        }
        continue;
      }

      const tickets = json && Array.isArray(json.data) ? json.data : [];
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i];
        const ticket = tickets[i];

        if (ticket && ticket.status === 'ok') {
          results.push({
            deliveryId: item.deliveryId,
            token: item.token,
            ok: true,
            ticketId: typeof ticket.id === 'string' ? ticket.id : null,
            invalidToken: false,
            error: null,
          });
        } else {
          const detailCode =
            ticket && ticket.details && typeof ticket.details.error === 'string'
              ? ticket.details.error
              : null;
          const errorText =
            (ticket && typeof ticket.message === 'string' && ticket.message) ||
            detailCode ||
            'Expo ticket error';

          results.push({
            deliveryId: item.deliveryId,
            token: item.token,
            ok: false,
            ticketId: null,
            invalidToken: detailCode === 'DeviceNotRegistered',
            error: errorText,
          });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'Expo request failed');
      for (const item of batch) {
        results.push({
          deliveryId: item.deliveryId,
          token: item.token,
          ok: false,
          ticketId: null,
          invalidToken: false,
          error: message,
        });
      }
    }
  }

  return results;
}

/**
 * Groups Expo per-token results by deliveryId, builds messages in <=100 batches,
 * and finalizes each notification_deliveries row + disables invalid tokens.
 */
async function dispatchClaimedDeliveries(admin, claims, buildMessageForClaim, options = {}) {
  const validClaims = unwrapRows(claims).filter(
    (claim) => typeof claim.delivery_id === 'string' && Array.isArray(claim.tokens) && claim.tokens.length > 0
  );

  const summary = {
    claimed: validClaims.length,
    sent: 0,
    failed: 0,
    disabledTokens: 0,
  };

  if (validClaims.length === 0) {
    return summary;
  }

  const outbound = [];
  for (const claim of validClaims) {
    for (const token of claim.tokens) {
      if (typeof token === 'string' && token.trim().length > 0) {
        outbound.push({
          deliveryId: claim.delivery_id,
          token,
          message: buildMessageForClaim(token, claim),
        });
      }
    }
  }

  const results = await sendExpoPushMessages(outbound, options);
  const byDelivery = new Map();
  for (const claim of validClaims) {
    byDelivery.set(claim.delivery_id, {
      okCount: 0,
      ticketIds: [],
      invalidTokens: new Set(),
      errors: [],
    });
  }

  for (const res of results) {
    const bucket = byDelivery.get(res.deliveryId);
    if (!bucket) continue;
    if (res.ok) {
      bucket.okCount += 1;
      if (res.ticketId) {
        bucket.ticketIds.push(res.ticketId);
      }
    } else {
      if (res.invalidToken && res.token) {
        bucket.invalidTokens.add(res.token);
      }
      if (res.error) {
        bucket.errors.push(res.error);
      }
    }
  }

  for (const claim of validClaims) {
    const bucket = byDelivery.get(claim.delivery_id);
    const finalStatus = bucket.okCount > 0 ? 'sent' : 'failed';
    const invalidTokens = Array.from(bucket.invalidTokens);
    const errorDetail =
      finalStatus === 'failed'
        ? (bucket.errors.join('; ') || 'No push tickets accepted').slice(0, 500)
        : null;

    if (finalStatus === 'sent') {
      summary.sent += 1;
    } else {
      summary.failed += 1;
    }

    const { data: finData, error: finErr } = await admin.rpc('finalize_notification_delivery', {
      p_delivery_id: claim.delivery_id,
      p_status: finalStatus,
      p_ticket_ids: bucket.ticketIds,
      p_error: errorDetail,
      p_invalid_tokens: invalidTokens,
    });

    const finRows = unwrapRows(finData);
    const dbDisabledCount =
      finRows[0] && typeof finRows[0].disabled_token_count === 'number'
        ? finRows[0].disabled_token_count
        : invalidTokens.length;
    summary.disabledTokens += dbDisabledCount;

    if (finErr) {
      console.error(
        'finalize_notification_delivery failed:',
        claim.delivery_id,
        finErr.message || finErr.code || 'db_error'
      );
    }
  }

  return summary;
}

/**
 * Claims at most one daily check-in confirmation push and sends/finalizes it.
 */
async function sendCheckInNotification(admin, athleteId, gymDate = null, options = {}) {
  if (!athleteId) {
    return { claimed: false, sent: 0, failed: 0, disabledTokens: 0 };
  }

  const { data, error } = await admin.rpc('claim_checkin_notification', {
    p_athlete_id: athleteId,
    p_gym_date: gymDate ?? null,
  });

  if (error) {
    throw error;
  }

  const claims = unwrapRows(data);
  if (claims.length === 0) {
    return { claimed: false, sent: 0, failed: 0, disabledTokens: 0 };
  }

  const expoAccessToken =
    options.expoAccessToken !== undefined ? options.expoAccessToken : process.env.EXPO_ACCESS_TOKEN;

  const summary = await dispatchClaimedDeliveries(
    admin,
    claims,
    (token) => buildCheckInMessage(token),
    {
      expoAccessToken,
      fetchImpl: options.fetchImpl,
      endpoint: options.endpoint,
      timeoutMs: options.timeoutMs || 3500,
    }
  );

  return {
    claimed: true,
    sent: summary.sent,
    failed: summary.failed,
    disabledTokens: summary.disabledTokens,
  };
}

module.exports = {
  EXPO_PUSH_ENDPOINT,
  EXPO_BATCH_SIZE,
  unwrapRows,
  buildCheckInMessage,
  buildRsvpReminderMessage,
  buildOverduePaymentMessage,
  chunkArray,
  sendExpoPushMessages,
  dispatchClaimedDeliveries,
  sendCheckInNotification,
};
