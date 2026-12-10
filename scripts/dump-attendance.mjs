// Debug helper: logs into HAC, saves the raw attendance page for a month, and
// prints what the parser makes of it. Credentials come from env vars only.
//   $env:HAC_USER='...'; $env:HAC_PASS='...'; node scripts/dump-attendance.mjs dec-2026
import { writeFileSync } from 'node:fs';
import { createSession } from '../core/session.js';
import { credentialsAuth, formatLink } from '../hac/auth/credentials.js';
import { attendance } from '../hac/data/attendance.js';
import * as cheerio from '../core/html.js';

const month = process.argv[2] || 'dec-2026';
const link = formatLink(process.env.HAC_LINK || 'https://homeaccess.katyisd.org/');
const session = createSession();
await credentialsAuth(session, { username: process.env.HAC_USER, password: process.env.HAC_PASS, link }, null);

// Capture every page the scraper fetches so the last one (target month) is saved.
const pages = [];
for (const m of ['get', 'post']) {
  const orig = session[m].bind(session);
  session[m] = async (...a) => { const r = await orig(...a); pages.push(r.data); return r; };
}
const result = await attendance(session, link, { date: month });
writeFileSync('attendance-dump.html', String(pages.at(-1)));
const $ = cheerio.load(String(pages.at(-1)));
const cells = [];
$('.sg-asp-calendar td').each(function () {
  const t = $(this).attr('title'), s = $(this).attr('style');
  if (t || s) cells.push({ text: $(this).text().trim(), title: JSON.stringify(t), style: s, cls: $(this).attr('class') });
});
console.log(JSON.stringify({ parsed: result, rawCells: cells }, null, 2));
