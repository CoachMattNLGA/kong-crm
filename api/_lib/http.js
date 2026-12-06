// api/_lib/http.js
// Shared HTTP response and formatting helpers for KONG Vercel functions.

const DEFAULT_GYM_TIMEZONE = 'America/New_York';

/**
 * Sends a JSON response with no-store and nosniff security headers.
 */
function sendJson(res, status, payload) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(status).json(payload);
}

/**
 * Returns true when value is a non-null, non-array plain object.
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Extracts a Stripe resource id from either a string id or an expanded object.
 */
function getStripeId(value) {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  if (isPlainObject(value) && typeof value.id === 'string' && value.id.trim().length > 0) {
    return value.id;
  }
  return null;
}

/**
 * Validates an IANA time zone string and falls back to DEFAULT_GYM_TIMEZONE.
 */
function resolveTimeZone(timeZone) {
  const candidate = typeof timeZone === 'string' ? timeZone.trim() : '';
  if (!candidate) {
    return DEFAULT_GYM_TIMEZONE;
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_GYM_TIMEZONE;
  }
}

/**
 * Formats a Unix epoch timestamp (seconds) as YYYY-MM-DD in the gym's time zone.
 */
function toGymDateString(epochSeconds, timeZone = DEFAULT_GYM_TIMEZONE) {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds)) {
    return null;
  }
  const date = new Date(epochSeconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const resolvedZone = resolveTimeZone(timeZone);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: resolvedZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

module.exports = {
  DEFAULT_GYM_TIMEZONE,
  sendJson,
  isPlainObject,
  getStripeId,
  resolveTimeZone,
  toGymDateString,
};
