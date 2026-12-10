/**
 * Gradiate feedback → Google Sheet.
 *
 * Setup (once):
 *   1. Open the "Gradiate Responses" sheet → Extensions → Apps Script.
 *   2. Replace Code.gs with this file and save.
 *   3. Project Settings → Script properties → add FEEDBACK_SECRET = <a long random string>.
 *   4. Deploy → New deployment → type "Web app".
 *        Execute as: Me    Who has access: Anyone
 *      Copy the Web app URL (ends in /exec).
 *   5. In gradexis-api:
 *        npx wrangler secret put FEEDBACK_SHEET_URL     (paste the /exec URL)
 *        npx wrangler secret put FEEDBACK_SHEET_SECRET  (same string as step 3)
 *
 * After editing this script, use Deploy → Manage deployments → edit → New version,
 * so the /exec URL stays the same.
 *
 * Rows go to the first sheet tab: Username | Name | Rating | Request | Phone.
 */

// The "Gradiate Responses" sheet. Opened by ID so this works whether the script
// is bound to the sheet or is a standalone project.
var SHEET_ID = '1lb-7pt1sdtHIc45pENEKcrw46typwOqXYGajGHGXsLw';

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var secret = PropertiesService.getScriptProperties().getProperty('FEEDBACK_SECRET');
    if (!secret || body.secret !== secret) return reply_({ success: false, message: 'Unauthorized' });

    var lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      var sheet = SpreadsheetApp.openById(SHEET_ID).getSheets()[0];
      sheet.appendRow([
        String(body.username || ''),
        String(body.name || ''),
        Number(body.rating) || '',
        String(body.request || ''),
        String(body.phone || ''),
      ]);
    } finally {
      lock.releaseLock();
    }
    return reply_({ success: true });
  } catch (err) {
    return reply_({ success: false, message: String(err) });
  }
}

function reply_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
