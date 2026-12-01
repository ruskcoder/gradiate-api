/**
 * HAC's own username/password login — the one piece core can't do generically,
 * because it's specific to HomeAccessCenter's ASP.NET login form (CSRF token,
 * optional district `select`, the `Welcome to` = failure fingerprint).
 *
 * Also exports the two detectors core needs from every platform:
 *   - `isSessionExpired(html)` — powers transparent auto-relogin
 *   - `checkSessionValidity(response)` — throws inside data functions on a
 *     logged-out page
 * and `formatLink`, HAC's portal-URL normalizer.
 */

import * as cheerio from '../../core/html.js';
import { env } from '../../core/env.js';
import { AuthenticationError, ValidationError, APIError } from '../../core/errors.js';
import { createSessionValidator, streamOrThrow, assertSafeHttpUrl } from '../../core/platform.js';
import { debugLog } from '../../core/debug.js';
import { HAC_ENDPOINTS, ERROR_MESSAGES, LOGGED_OUT_MARKERS } from '../config/constants.js';
import { scanFormFields } from '../data/fastScan.js';

// HAC needs a custom link normalizer (drop a trailing /HomeAccess), so it does
// not use core's defaultFormatLink.
function formatLink(link) {
  if (!link) return undefined;
  link = link.trim();
  link = link.endsWith('/') ? link.slice(0, -1) : link;
  link = link.endsWith('/HomeAccess') ? link.slice(0, -11) : link;
  link = link + '/';
  link = link.startsWith('http') ? link : 'https://' + link;
  return assertSafeHttpUrl(link);
}

// A page is a logged-out page if it still shows HAC's LogOn form. Matched on the
// form's field names (LOGGED_OUT_MARKERS) rather than on page text — see the
// note there for why prose matching silently broke valid logins.
//
// This previously also matched a bare `__RequestVerificationToken`, which HAC
// emits on the authenticated WeekView too, so a live session read as expired and
// the reauth wrapper re-logged-in on every request.
function isLoggedOutPage(html) {
  if (typeof html !== 'string') return false;
  return LOGGED_OUT_MARKERS.some((marker) => html.includes(marker));
}

const isSessionExpired = isLoggedOutPage;

/**
 * Pull HAC's own reason off a re-rendered LogOn page (ASP.NET's validation
 * summary). It distinguishes a wrong password from an account that is locked or
 * disabled, which is worth passing through instead of flattening every failure
 * to "Invalid username or password".
 */
function portalLoginError(html) {
  try {
    const text = cheerio.load(html)('.validation-summary-errors').text().trim();
    return text ? text.replace(/\s+/g, ' ') : null;
  } catch {
    return null;
  }
}

// Same signal, response-shaped: throws inside data functions on a logged-out page.
const checkSessionValidity = createSessionValidator(LOGGED_OUT_MARKERS);

function isTestCredentials(username, password) {
  return username === env.TESTUSER && password === env.TESTPSSWD;
}

function getProductionCredentials() {
  return { username: env.USERNAME, password: env.PASSWORD };
}

const LOGIN_FORM_ACTION = /Account\/LogOn/i;

/** scanFormFields' DOM fallback: the named, submittable fields of the LogOn form. */
function domFormFields($) {
  let form = $('form').filter((_, el) => LOGIN_FORM_ACTION.test($(el).attr('action') || '')).first();
  if (!form.length) form = $('form').first();
  const fields = [];
  form.find('input[name], select[name]').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (el.tagName === 'select') {
      const option = $el.find('option[selected]').first().length ? $el.find('option[selected]').first() : $el.find('option').first();
      if (option.length) fields.push([name, option.attr('value') ?? option.text()]);
      return;
    }
    const type = ($el.attr('type') || 'text').toLowerCase();
    if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) return;
    if ((type === 'checkbox' || type === 'radio') && $el.attr('checked') === undefined) return;
    fields.push([name, $el.attr('value') ?? (type === 'checkbox' || type === 'radio' ? 'on' : '')]);
  });
  return fields;
}

// The LogOn form's fields as Katy ISD's portal rendered them (Dec 2026). Only
// a fallback: credentialsAuth posts back whatever the live form contains, so a
// field HAC adds later is sent without a code change. Missing `Type` and
// `LocalLogin` made HAC answer every *correct* password with a 500.
function createLoginData(username = '', password = '', token = '') {
  return {
    '__RequestVerificationToken': token,
    'Type': 'Normal',
    'LocalLogin': 'False',
    'SiteCode': '',
    'SCKTY00328510CustomEnabled': true,
    'SCKTY00436568CustomEnabled': true,
    'Database': 10,
    'VerificationOption': 'UsernamePassword',
    'LogOnDetails.UserName': username,
    'tempUN': '',
    'tempPW': '',
    'LogOnDetails.Password': password,
  };
}

/**
 * Inspect a HAC portal's LogOn page and report the district `<select>` a few
 * shared portals expose (one HAC host can front multiple districts, each a
 * `Database` option). The client calls this before showing the credentials form
 * so it can render a district picker only when one is actually needed.
 *
 * Returns `{ multiple, districts: [{ name, value }] }`. A portal with no select
 * (or a single option) reports `multiple: false` and the client just logs in.
 */
async function listDistricts(session, rawLink) {
  const link = formatLink(rawLink);
  if (!link) throw new ValidationError('link is required to list districts');

  const { data } = await session.get(`${link}${HAC_ENDPOINTS.LOGIN}`);
  const $ = cheerio.load(data);

  const districts = [];
  $('select').first().find('option').each(function () {
    const name = $(this).text().trim();
    const value = $(this).attr('value');
    if (name && value !== undefined) districts.push({ name, value });
  });

  return { multiple: districts.length > 1, districts };
}

/**
 * core's credentialsAuth contract: (session, loginData, progressTracker)
 *   -> { session, username } on success
 *   -> undefined if a streaming error was already sent.
 */
async function credentialsAuth(session, loginData, progressTracker) {
  let { username, password, district } = loginData;
  const link = formatLink(loginData.link);

  if (!link) throw new ValidationError('link is required for credentials login');
  if (!username || !password) {
    throw new ValidationError('username and password are required for credentials login');
  }

  if (isTestCredentials(username, password)) {
    const prod = getProductionCredentials();
    username = prod.username;
    password = prod.password;
  }

  const loginUrl = `${link}${HAC_ENDPOINTS.LOGIN}`;

  try {
    const { data: loginPage } = await session.get(loginUrl);
    // Post back the live form's own fields (hidden ones included), as a browser
    // would, over the hard-coded defaults. The fast scanner covers the usual page;
    // a district pick, a form with a <select>, or a non-string body needs a DOM.
    const scanned = !district && typeof loginPage === 'string'
      ? scanFormFields(loginPage, LOGIN_FORM_ACTION)
      : null;
    const $ = scanned ? null : cheerio.load(loginPage);
    const pageFields = scanned || domFormFields($);
    const hacLoginData = {
      ...createLoginData(),
      ...Object.fromEntries(pageFields),
      'LogOnDetails.UserName': username,
      'LogOnDetails.Password': password,
    };
    const token = hacLoginData['__RequestVerificationToken'];
    session.setVerificationToken(token);

    if (district && $('select').html()) {
      let found = false;
      $('select').find('option').each(function () {
        if ($(this).text().toLowerCase().trim() === district.toLowerCase().trim()) {
          hacLoginData.Database = $(this).attr('value');
          found = true;
          return false;
        }
      });
      if (!found) return streamOrThrow(progressTracker, 401, ERROR_MESSAGES.DISTRICT_NOT_FOUND);
    }

    const loginResult = await session.post(loginUrl, hacLoginData);

    // A successful HAC login redirects away from the LogOn view (the session follows
    // it); a rejected one re-renders that same view with an error summary. So
    // the question is only ever "are we still looking at the login form?".
    if (isLoggedOutPage(loginResult.data)) {
      debugLog('hac:login', 'rejected — still on the LogOn form', {
        landed: loginResult.request?.res?.responseUrl,
      });
      return streamOrThrow(
        progressTracker,
        401,
        portalLoginError(loginResult.data) || ERROR_MESSAGES.INVALID_USERNAME_PASSWORD
      );
    }
    debugLog('hac:login', 'accepted', { landed: loginResult.request?.res?.responseUrl });

    session.hacData = loginResult.data; // splash HTML, read by data/info.js for district
    session.setLastValidationTime(Date.now());
    return { session, username };
  } catch (error) {
    if (error instanceof AuthenticationError) {
      return streamOrThrow(progressTracker, error.status || 401, error.message);
    }
    if (progressTracker && progressTracker.streaming) {
      progressTracker.error(500, `Login failed: ${error.message}`);
      return undefined;
    }
    throw new APIError(`Login failed: ${error.message}`);
  }
}

export {
  formatLink,
  isSessionExpired,
  checkSessionValidity,
  credentialsAuth,
  listDistricts,
  isTestCredentials,
  getProductionCredentials,
  createLoginData,
};
