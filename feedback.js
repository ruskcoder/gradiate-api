/**
 * In-app feedback: a star rating plus optional feature requests, appended as a
 * row to a Google Sheet (Username | Name | Rating | Request | Phone).
 *
 * The Worker doesn't talk to the Sheets API itself. The sheet has a small
 * Apps Script web app bound to it (apps-script/feedback-sheet.gs) that appends the
 * row; its deployment URL and a shared secret live in the Worker secrets
 * FEEDBACK_SHEET_URL and FEEDBACK_SHEET_SECRET.
 */

import { env } from './core/env.js';
import { HttpError } from './core/http.js';

const MAX_TEXT = 2000;
const MAX_FIELD = 200;
const MAX_PHONE = 30;

function cleanText(value, max) {
  if (value == null) return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Feedback fields must be text.');
  return value.trim().slice(0, max);
}

/**
 * Validate a feedback body. `rating` is 0.5–5 in half steps (half stars).
 * `phone` is optional: digits, spaces and + ( ) - . only, 7–15 digits.
 * @returns {{ username: string, name: string, rating: number, request: string, phone: string }}
 */
function parseFeedback(body = {}) {
  const rating = Number(body.rating);
  if (!Number.isFinite(rating) || rating < 0.5 || rating > 5 || (rating * 2) % 1 !== 0) {
    throw new HttpError(400, 'rating must be between 0.5 and 5 in half steps.');
  }
  const phone = cleanText(body.phone, MAX_PHONE);
  const digits = phone.replace(/\D/g, '').length;
  if (phone && (!/^[\d\s+().-]+$/.test(phone) || digits < 7 || digits > 15)) {
    throw new HttpError(400, 'Please enter a valid phone number, or leave it blank.');
  }
  return {
    username: cleanText(body.username, MAX_FIELD),
    name: cleanText(body.name, MAX_FIELD),
    rating,
    request: cleanText(body.request, MAX_TEXT),
    phone,
  };
}

/**
 * Sheets treats a cell starting with = + - @ as a formula. Prefix those with an
 * apostrophe so user text always lands as plain text.
 */
function asPlainCell(text) {
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

async function submitFeedback(feedback) {
  const url = env.FEEDBACK_SHEET_URL;
  if (!url) throw new HttpError(503, 'Feedback is not set up yet.');

  // Apps Script answers a POST with a 302 to the script's output; fetch follows
  // it, and the row has already been written by then.
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: env.FEEDBACK_SHEET_SECRET || '',
      username: asPlainCell(feedback.username),
      name: asPlainCell(feedback.name),
      rating: feedback.rating,
      request: asPlainCell(feedback.request),
      // Always text, so Sheets keeps a leading + or 0 instead of reading a number.
      phone: feedback.phone ? `'${feedback.phone}` : '',
    }),
    redirect: 'follow',
  });

  let result = null;
  try {
    result = await response.json();
  } catch {
    // A non-JSON answer is Google's HTML error page.
  }
  if (!response.ok || !result?.success) {
    throw new Error(`Feedback sheet rejected the row (HTTP ${response.status}): ${result?.message || 'no JSON body'}`);
  }
}

export { parseFeedback, submitFeedback };
