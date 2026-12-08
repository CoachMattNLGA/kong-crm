// api/_lib/auth.js
// Shared authentication helpers for KONG serverless endpoints.

const crypto = require('crypto');

/**
 * Compares two secrets in constant time using SHA-256 digests.
 */
function timingSafeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || expected.length === 0) {
    return false;
  }
  const providedHash = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}

/**
 * Extracts a Bearer token from the Authorization header, if present.
 */
function extractBearerToken(req) {
  const headers = (req && req.headers) || {};
  const rawHeader = headers.authorization || headers.Authorization || '';
  if (typeof rawHeader !== 'string') {
    return null;
  }
  const match = rawHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return null;
  }
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

/**
 * Verifies the caller's Supabase JWT and ensures they are linked in athlete_accounts.
 * Returns either { ok: true, user, athleteId } or { ok: false, status, payload }.
 */
async function requireAthlete(req, admin) {
  const token = extractBearerToken(req);
  if (!token) {
    return {
      ok: false,
      status: 401,
      payload: {
        error: 'UNAUTHORIZED',
        message: 'Missing Authorization header.',
      },
    };
  }

  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData || !userData.user) {
    return {
      ok: false,
      status: 401,
      payload: {
        error: 'UNAUTHORIZED',
        message: 'Invalid or expired session.',
      },
    };
  }

  const { data: link, error: linkErr } = await admin
    .from('athlete_accounts')
    .select('id, athlete_id')
    .eq('auth_user_id', userData.user.id)
    .maybeSingle();

  if (linkErr) {
    console.error('athlete_accounts lookup failed:', linkErr.message || linkErr.code || 'db_error');
    return {
      ok: false,
      status: 500,
      payload: {
        error: 'SERVER_ERROR',
        message: 'Could not verify athlete account.',
      },
    };
  }

  if (!link || typeof link.athlete_id !== 'string' || !link.athlete_id) {
    return {
      ok: false,
      status: 403,
      payload: {
        error: 'ATHLETE_ONLY',
        message: 'This endpoint is for athletes only.',
      },
    };
  }

  return {
    ok: true,
    user: userData.user,
    athleteId: link.athlete_id,
  };
}

module.exports = {
  extractBearerToken,
  requireAthlete,
  timingSafeSecretEqual,
};
