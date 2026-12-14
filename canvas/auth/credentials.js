/**
 * Canvas username/password login: the same form a browser submits.
 *
 *   1. GET  /login                  where this school signs in
 *   2. GET  /login/canvas           the form, for its CSRF token and cookies
 *   3. POST /login/canvas           302 on success, the form again on failure
 *
 * The `canvas_session` cookie this leaves in the jar is accepted by the REST API
 * exactly like a bearer token, so every data function works unchanged.
 *
 * It only works where Canvas itself checks the password (its own accounts, or
 * LDAP). Schools that hand sign-in to Google, Microsoft, ClassLink or another
 * provider never show Canvas a password, so those users need an access token;
 * the error says so rather than blaming their password.
 */

import { AuthenticationError, APIError, ValidationError } from '../../core/errors.js';
import { ERROR_MESSAGES } from '../config/constants.js';
import { formatLink } from './token.js';

/** Statuses are read here, and redirects are the answer, so neither is automatic. */
const RAW = { maxRedirects: 0, validateStatus: () => true };
const CANVAS_FORM = 'login/canvas';

function decodeHtml(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Where a redirect points, as an absolute URL, or null. */
function redirectTarget(response, from) {
  const location = response?.headers?.location;
  if (!location || response.status < 300 || response.status >= 400) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

/** The CSRF token of the password form on this page, or null if it has no such form. */
function passwordFormToken(html) {
  if (typeof html !== 'string' || !html.includes('pseudonym_session[password]')) return null;
  // The page also carries a "forgot password" form with a token of its own.
  const form = html
    .split(/<form\b/i)
    .find((part) => part.split(/<\/form>/i)[0].includes('pseudonym_session[password]'));
  const input = form?.match(/<input\b[^>]*name="authenticity_token"[^>]*>/i)?.[0];
  const token = input?.match(/value="([^"]*)"/i)?.[1];
  return token ? decodeHtml(token) : null;
}

async function credentialsAuth(session, loginData, progressTracker) {
  const link = formatLink(loginData.link);
  const { username, password } = loginData;
  if (!link) throw new ValidationError('link is required for credentials login');
  if (!username || !password) throw new ValidationError('username and password are required');

  progressTracker?.update?.(8, 'Opening Canvas');
  const origin = new URL(link).origin;
  const start = redirectTarget(await session.get(`${link}login`, RAW), link);
  // LDAP schools use the same form at a different address. Anything else means
  // another site handles sign-in, though Canvas's own form may still exist.
  const usesOwnForm = start?.origin === origin && /^\/login\/(canvas|ldap)\b/.test(start.pathname);
  const formUrl = usesOwnForm ? `${origin}${start.pathname}` : link + CANVAS_FORM;

  const page = await session.get(formUrl, RAW);
  if (page.status >= 500) throw new APIError(`Canvas is unavailable (${page.status})`, 502);
  const csrf = passwordFormToken(page.data);
  if (!csrf) throw new AuthenticationError(ERROR_MESSAGES.NEEDS_TOKEN);

  progressTracker?.update?.(14, 'Signing in');
  const result = await session.post(
    formUrl,
    {
      utf8: '✓',
      authenticity_token: csrf,
      redirect_to_ssl: '1',
      'pseudonym_session[unique_id]': username,
      'pseudonym_session[password]': password,
      'pseudonym_session[remember_me]': '0',
    },
    { ...RAW, headers: { Referer: formUrl, Origin: origin } }
  );
  if (result.status >= 500) throw new APIError(`Canvas is unavailable (${result.status})`, 502);

  const landed = redirectTarget(result, formUrl);
  if (landed && /^\/login\/otp\b/.test(landed.pathname)) {
    throw new AuthenticationError(ERROR_MESSAGES.TWO_FACTOR);
  }
  // Success leaves the sign-in pages; a wrong password stays on them.
  if (!landed || landed.pathname.startsWith('/login')) {
    if (/too many (failed )?(login )?attempts/i.test(String(result.data))) {
      throw new AuthenticationError(ERROR_MESSAGES.TOO_MANY_ATTEMPTS);
    }
    throw new AuthenticationError(
      usesOwnForm ? ERROR_MESSAGES.INVALID_LOGIN : ERROR_MESSAGES.NEEDS_TOKEN
    );
  }

  return { session, link, username };
}

export { credentialsAuth, passwordFormToken };
