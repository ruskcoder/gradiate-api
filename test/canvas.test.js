import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../index.js';
import { detectUnits, currentUnit } from '../canvas/data/_units.js';
import { buildDetail, droppedIds } from '../canvas/data/_gradebook.js';
import { formatLink } from '../canvas/auth/token.js';

const DAY = 86400000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString();

let nextId = 1;
/** One assignment; `score` null means ungraded. */
const work = (due, score = null, possible = 100, extra = {}, submission = {}) => ({
  id: nextId++,
  name: `A${nextId}`,
  due_at: due === null ? null : inDays(due),
  points_possible: possible,
  ...extra,
  submission: { score, workflow_state: score === null ? 'unsubmitted' : 'graded', ...submission },
});
const group = (name, assignments, extra = {}) => ({ id: nextId++, name, assignments, ...extra });

/* ---- Units ---- */

test('numbered groups that run in sequence are units', () => {
  const units = detectUnits([
    group('Onboarding', [work(-60), work(-55)]),
    group('Mission 1 | Life', [work(-40), work(-30), work(-5, null, 0)]),
    group('Mission 2 | Code', [work(-10), work(10)]),
    group('Mission 3 | Design', [work(20), work(30)]),
  ]);
  assert.deepEqual(units.map((u) => u.title), ['Onboarding', 'Mission 1', 'Mission 2', 'Mission 3']);
  // The zero-point survey still due in Mission 1 doesn't keep it open.
  assert.equal(currentUnit(units).title, 'Mission 2');
});

test('ordinary categories are not units', () => {
  const all = () => [work(-60), work(-30), work(-1), work(20)];
  assert.deepEqual(detectUnits([group('Homework', all()), group('Tests', all())]), []);
  // In sequence, but a kind of work rather than a part of the course.
  assert.deepEqual(detectUnits([group('Homework', [work(-60), work(-50)]), group('Final Exam', [work(50)])]), []);
  assert.deepEqual(detectUnits([group('Test 1', [work(-60)]), group('Test 2', [work(-30)])]), []);
  // Numbered, but all running at once.
  assert.deepEqual(detectUnits([group('Strand 1', all()), group('Strand 2', all())]), []);
});

/* ---- Grade math ---- */

test('drop rules keep the set with the best combined percentage', () => {
  // 2/10 is the lower percentage, but 60/100 hurts the total more.
  const small = work(-3, 2, 10);
  const big = work(-2, 60, 100);
  const good = work(-1, 95, 100);
  const homework = group('Homework', [small, big, good], { rules: { drop_lowest: 1 } });
  assert.deepEqual([...droppedIds(homework)], [String(big.id)]);

  homework.rules.never_drop = [big.id];
  assert.deepEqual([...droppedIds(homework)], [String(small.id)]);

  const only = group('Homework', [work(-1, 50)], { rules: { drop_lowest: 2 } });
  assert.equal(droppedIds(only).size, 0);
});

test('averages follow the course weighting and skip work that does not count', () => {
  const groups = [
    group('Homework', [
      work(-5, 50, 100),
      work(-4),
      work(-3, 0, 100, {}, { excused: true }),
      work(-2, 0, 100, { omit_from_final_grade: true }),
      work(-1, 0, 100, {}, { workflow_state: 'pending_review' }),
    ], { group_weight: 20 }),
    group('Tests', [work(-1, 300, 300)], { group_weight: 60 }),
    group('Final', [work(60)], { group_weight: 20 }),
  ];
  const weighted = buildDetail({ apply_assignment_group_weights: true }, groups, 'UTC');
  assert.equal(weighted.average, '87.5'); // (50*20 + 100*60) / 80
  assert.equal(weighted.averageType, 'categorywise');
  assert.equal(weighted.categories.Final.percent, '');

  const points = buildDetail({}, groups, 'UTC');
  assert.equal(points.average, '87.5'); // 350 / 400
  assert.equal(points.averageType, 'pointwise');

  // Ungraded is blank, so it is never shown as a zero.
  assert.equal(points.scores[1].percentage, '');
  assert.equal(points.scores[1].score, '');
});

test('scores stay numeric when the teacher grades with letters', () => {
  const { scores } = buildDetail({}, [group('Essays', [work(-1, 45, 50, { grading_type: 'letter_grade' }, { grade: 'A-' })])], 'UTC');
  assert.equal(scores[0].score, '45');
  assert.equal(scores[0].grade, 'A-');
  assert.equal(scores[0].percentage, '90%');
});

/* ---- Link ---- */

test('any pasted Canvas link becomes an https origin', () => {
  for (const link of ['school.instructure.com', 'http://school.instructure.com/courses/1/grades?x=1']) {
    assert.equal(formatLink(link), 'https://school.instructure.com/');
  }
  assert.throws(() => formatLink('http://127.0.0.1/'));
});

/* ---- Routes against a fake Canvas ---- */

const realFetch = globalThis.fetch;
let routes;
let seen;
beforeEach(() => {
  seen = [];
  globalThis.fetch = async (url, init) => {
    const { pathname, search } = new URL(url);
    seen.push({ url: String(url), auth: new Headers(init.headers).get('authorization') });
    for (const [prefix, reply] of routes) {
      if (!(pathname + decodeURIComponent(search)).startsWith(`/api/v1/${prefix}`)) continue;
      const { status = 200, body } = typeof reply === 'function' ? reply(new URL(url)) : reply;
      return new Response(JSON.stringify(body), { status });
    }
    return new Response('{}', { status: 404 });
  };
});
afterEach(() => { globalThis.fetch = realFetch; });

const post = async (path, options = {}, login = { link: 'https://x.instructure.com', token: 't~1' }, session) => {
  const res = await worker.fetch(new Request(`https://api.test/canvas${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ loginType: 'token', loginData: login, options, session }),
  }), {}, { waitUntil() {} });
  return { status: res.status, body: await res.json() };
};

const PERIODS = [
  { id: 1, title: 'Q1', start_date: inDays(-90), end_date: inDays(-30) },
  { id: 2, title: 'Q2', start_date: inDays(-29), end_date: inDays(30) },
];
const course = (id, extra = {}, enrollment = {}) => ({
  id,
  name: `Course ${id}`,
  time_zone: 'America/Chicago',
  teachers: [{ id: 9, display_name: 'Ms. Lee' }],
  enrollments: [{ type: 'student', computed_current_score: 90, ...enrollment }],
  ...extra,
});
const inQ2 = { current_grading_period_title: 'Q2', current_period_computed_current_score: 88.5, current_period_computed_current_grade: 'B+' };

test('grading periods become the terms, with a blank average where ungraded', async () => {
  routes = [
    ['courses?', { body: [
      course(1, { grading_periods: PERIODS }, inQ2),
      course(2, { grading_periods: PERIODS }, { current_grading_period_title: 'Q2' }),
    ] }],
    ['users/self/enrollments', { body: [{ course_id: 1, grades: { current_score: 75 } }] }],
  ];
  const { body } = await post('/classes');
  assert.deepEqual(body.termList, ['Q1', 'Q2']); // no total: the school didn't enable it
  assert.equal(body.term, 'Q2');
  assert.deepEqual(body.classes[0].averages, { Q1: '75', Q2: '88.5' });
  assert.deepEqual(body.classes[1].averages, { Q1: '', Q2: '' });
  // Units are never looked for when there are grading periods.
  assert.ok(!seen.some(({ url }) => url.includes('assignment_groups')));
});

test('a course without grading periods sits under Total, not under a period', async () => {
  routes = [
    ['courses?', { body: [course(1, { grading_periods: PERIODS }, inQ2), course(2)] }],
    ['users/self/enrollments', { body: [] }],
  ];
  const { body } = await post('/classes');
  assert.deepEqual(body.termList, ['Q1', 'Q2', 'Total']);
  assert.deepEqual(body.classes[0].averages, { Q1: '', Q2: '88.5' });
  assert.deepEqual(body.classes[1].averages, { Total: '90' });
});

const unitGroups = [
  group('Unit 1: Cells', [work(-40, 80)], { group_weight: 50 }),
  group('Unit 2: Genes', [work(10, 100)], { group_weight: 50 }),
];

test('units become the terms, and one class in units does not hide the rest', async () => {
  routes = [
    ['courses?', { body: [course(1)] }],
    ['courses/1/assignment_groups', { body: unitGroups }],
    ['courses/', { body: [group('Homework', [work(-5, 70)])] }],
  ];
  const alone = (await post('/classes')).body;
  assert.deepEqual(alone.termList, ['Unit 1', 'Unit 2', 'Total']);
  assert.equal(alone.term, 'Unit 2');
  assert.deepEqual(alone.classes[0].averages, { 'Unit 1': '80', 'Unit 2': '100', Total: '90' });

  routes[0] = ['courses?', { body: [course(1), course(2), course(3)] }];
  const mixed = (await post('/classes')).body;
  assert.equal(mixed.term, 'Total');
  assert.deepEqual(Object.keys(mixed.classes[1].averages), ['Total']);

  const single = (await post('/single-class', { course: '1', term: 'Unit 1' })).body;
  assert.equal(single.class.average, '80');
  assert.deepEqual(Object.keys(single.class.categories), ['Unit 1: Cells']);
  assert.equal(single.class.scores.length, 1);
});

test('hidden totals are not worked out from the assignments', async () => {
  routes = [
    ['courses?', { body: [course(1, { hide_final_grades: true }, { computed_current_score: undefined })] }],
    ['courses/1/assignment_groups', { body: unitGroups }],
  ];
  const { body } = await post('/classes');
  assert.deepEqual(body.classes[0].averages, { 'Unit 1': '', 'Unit 2': '', Total: '' });
});

test('a long staff list shows the teacher who grades this student', async () => {
  const teachers = [1, 2, 3, 4, 5].map((id) => ({ id, display_name: `Teacher ${id}` }));
  const graded = group('Homework', [work(-5, 70, 100, {}, { grader_id: 4 })]);
  routes = [
    ['courses?', { body: [course(1, { teachers })] }],
    ['courses/1/assignment_groups', () => ({ body: [graded] })],
  ];
  assert.equal((await post('/classes')).body.classes[0].teacher, 'Teacher 4');
  assert.deepEqual((await post('/teachers')).body.teachers.map((t) => t.teacher), ['Teacher 4']);
  graded.assignments[0].submission.grader_id = -20; // an auto-graded quiz
  assert.equal((await post('/classes')).body.classes[0].teacher, 'Teacher 1 +4 more');
  assert.equal((await post('/teachers')).body.teachers.length, 5);
});

test('a rejected token is a 401; one locked course is not', async () => {
  routes = [['', { status: 401, body: { errors: [{ message: 'Invalid access token.' }] } }]];
  assert.equal((await post('/info')).status, 401);
  assert.equal((await post('/classes')).status, 401);
  assert.equal((await post('/login')).status, 401);

  routes = [
    ['courses?', { body: [course(1), course(2)] }],
    ['courses/1/assignment_groups', { status: 401, body: { status: 'unauthorized', errors: [{ message: 'user not authorized' }] } }],
    ['courses/2/assignment_groups', { body: unitGroups }],
  ];
  const { status, body } = await post('/classes');
  assert.equal(status, 200);
  assert.deepEqual(body.classes[0].averages, { Total: '90' });
  assert.equal((await post('/single-class', { course: '1' })).status, 400);
});

test('a returned session keeps working without the token being sent again', async () => {
  routes = [['courses?', { body: [course(1)] }], ['courses/1', { body: unitGroups }]];
  const first = await post('/classes');
  seen = [];
  const again = await post('/classes', {}, {}, first.body.session);
  assert.equal(again.status, 200);
  assert.ok(seen.length && seen.every((r) => r.auth === 'Bearer t~1'));
});

/* ---- Username and password ---- */

/** A Canvas that checks passwords itself and then expects its session cookie. */
function passwordCanvas({ loginPage = 'https://x.instructure.com/login/canvas', otp = false } = {}) {
  const state = { cookie: 'c1', logins: 0 };
  const form =
    '<form action="/login/canvas"><input type="hidden" name="authenticity_token" value="a&#x2B;b==" />' +
    '<input name="pseudonym_session[password]" /></form>' +
    '<form action="/forgot_password"><input name="authenticity_token" value="other" /></form>';
  globalThis.fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const redirect = (location, headers = {}) => new Response(null, { status: 302, headers: { location, ...headers } });
    if (pathname === '/login') return redirect(loginPage);
    if (pathname === '/login/canvas' && init.method === 'GET') return new Response(form);
    if (pathname === '/login/canvas') {
      const sent = new URLSearchParams(init.body);
      assert.equal(sent.get('authenticity_token'), 'a+b==');
      if (sent.get('pseudonym_session[password]') !== 'right') return new Response(form, { status: 400 });
      if (otp) return redirect('https://x.instructure.com/login/otp');
      state.logins++;
      return redirect('https://x.instructure.com/?login_success=1', { 'set-cookie': `canvas_session=${state.cookie}; path=/` });
    }
    if (!(new Headers(init.headers).get('cookie') || '').includes(`canvas_session=${state.cookie}`)) {
      return new Response('{"status":"unauthenticated","errors":[{"message":"user authorization required"}]}', { status: 401 });
    }
    const body = pathname.endsWith('/profile') ? { name: 'Sam', login_id: 'SAM@x.org' } : [];
    return new Response(`while(1);${JSON.stringify(body)}`);
  };
  return state;
}
const signIn = async (path, password, session) => {
  const res = await worker.fetch(new Request(`https://api.test/canvas${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      loginType: 'credentials',
      loginData: { link: 'x.instructure.com', username: 'sam@x.org', password },
      session,
    }),
  }), {}, { waitUntil() {} });
  return { status: res.status, body: await res.json() };
};

test('a username and password sign in, and an expired session signs in again', async () => {
  const canvas = passwordCanvas();
  const first = await signIn('/info', 'right');
  assert.equal(first.status, 200);
  assert.equal(first.body.name, 'Sam');
  assert.equal(first.body.username, 'sam@x.org'); // as typed, so it can be sent again

  assert.equal((await signIn('/info', 'right', first.body.session)).status, 200);
  assert.equal(canvas.logins, 1);

  canvas.cookie = 'c2'; // Canvas forgets the old session
  assert.equal((await signIn('/info', 'right', first.body.session)).status, 200);
  assert.equal(canvas.logins, 2);
});

test('a failed password login says what to do next', async () => {
  passwordCanvas();
  const wrong = await signIn('/info', 'wrong');
  assert.equal(wrong.status, 401);
  assert.match(wrong.body.message, /Invalid Canvas username or password/);

  passwordCanvas({ loginPage: 'https://sso.school.org/start' });
  assert.match((await signIn('/info', 'wrong')).body.message, /access token/);

  passwordCanvas({ otp: true });
  const otp = await signIn('/info', 'right');
  assert.equal(otp.status, 401);
  assert.match(otp.body.message, /two-factor/);
});
