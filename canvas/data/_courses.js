/**
 * The shared Canvas gradebook core: one course fetch, the term model built from
 * it, and the helpers every route reuses.
 *
 * `/classes`, `/teachers`, `/single-class` and `/assignments` all start from the
 * same request:
 *
 *   GET api/v1/courses?enrollment_type=student&enrollment_state=active
 *       &include[]=total_scores&include[]=current_grading_period_scores
 *       &include[]=grading_periods&include[]=term&include[]=teachers&include[]=account
 *
 * which is enough for the course list, the teacher row, the school name, the
 * term columns AND the average in the grading period currently in progress.
 *
 * ## The term model
 *
 * Every gradebook gets a `Total` column (the whole-course grade Canvas shows on
 * its dashboard) plus whatever splits the course up, in this order:
 *
 *   1. Grading periods, when the school uses them: flat, dated and shared by
 *      every course. `Total` then appears only where Canvas itself offers it
 *      (`totals_for_all_grading_periods_option`).
 *   2. Units, when no course has grading periods: assignment groups that run one
 *      after another ("Mission 1", "Mission 2"). See `_units.js`.
 *   3. Neither: `Total` alone.
 *
 * A class carries an `averages` key for exactly the columns it takes part in,
 * blank when ungraded. The apps rely on that: no key means "not in this term",
 * which hides the class there.
 *
 * Averages for grading periods OTHER than the one in progress are not in the
 * course payload, so they come from one extra enrollments call per period
 * (`users/self/enrollments?grading_period_id=...`), fired in parallel.
 */

import {
  ENDPOINTS,
  COURSE_INCLUDES,
  TOTAL_TERM_LABEL,
  MAX_CONCURRENCY,
  MAX_PERIOD_FETCHES,
} from '../config/constants.js';
import { apiGet, apiList, boolOption, mapPool } from './_api.js';
import { currentUnit } from './_units.js';

/* -------------------------------------------------------------------------- */
/* Courses                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Every course the token's user is an active student in.
 * `enrollment_type=student` matters: a TA or teacher account would otherwise get
 * back courses it teaches, which have no grade of the user's own.
 */
async function fetchCourses(session, link, options = {}, progressTracker) {
  progressTracker?.update?.(25, 'Loading courses');
  const courses = await apiList(
    session,
    link,
    ENDPOINTS.COURSES,
    {
      enrollment_type: 'student',
      // Concluded courses are hidden by default; `options.includeConcluded`
      // swaps in the completed set for looking back at a finished term.
      enrollment_state: boolOption(options.includeConcluded) ? 'completed' : 'active',
      include: COURSE_INCLUDES,
    },
    { what: 'courses' }
  );

  // A course outside its availability window comes back as a stub with nothing
  // but `access_restricted_by_date`; it has no name and no grade, so drop it.
  return courses.filter((c) => c && c.id && !c.access_restricted_by_date);
}

/** The user's own StudentEnrollment on a course (the one carrying their grades). */
function studentEnrollment(course) {
  const enrollments = Array.isArray(course?.enrollments) ? course.enrollments : [];
  return (
    enrollments.find((e) => e?.type === 'student' || e?.type === 'StudentEnrollment') ||
    enrollments[0] ||
    null
  );
}

const teacherName = (t) => t?.display_name || t?.short_name || t?.name || '';

/** More teachers than this and the list is a staff roster, not "my teacher". */
const MAX_TEACHERS_LISTED = 3;

/** True when the staff list is too long to mean "who teaches me". */
const hasLongStaffList = (course) =>
  (course?.teachers || []).filter(teacherName).length > MAX_TEACHERS_LISTED;

/** The staff who graded this student's work in `groups`, most work first. */
function gradersOf(course, groups) {
  const graded = new Map();
  for (const group of groups || []) {
    for (const assignment of group?.assignments || []) {
      const id = assignment?.submission?.grader_id;
      if (id > 0) graded.set(id, (graded.get(id) || 0) + 1);
    }
  }
  return (course?.teachers || [])
    .filter((t) => teacherName(t) && graded.has(t.id))
    .sort((a, b) => graded.get(b.id) - graded.get(a.id));
}

/**
 * Who teaches this course. Programs enroll their whole staff as teachers, so for
 * a long list prefer whoever actually grades this student's work, which the
 * submissions in `groups` record; without those, shorten the list.
 */
function teacherNames(course, groups) {
  const staff = (course?.teachers || []).filter(teacherName);
  if (!hasLongStaffList(course)) return staff.map(teacherName).join(', ');
  const [top] = gradersOf(course, groups);
  return top ? teacherName(top) : `${teacherName(staff[0])} +${staff.length - 1} more`;
}

/* -------------------------------------------------------------------------- */
/* Terms (grading periods)                                                    */
/* -------------------------------------------------------------------------- */

function toDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
}

/**
 * Collapse every course's grading periods into one ordered set of term columns.
 *
 * Courses in different subaccounts can carry different grading-period *ids* for
 * what is, to the student, the same "Quarter 1" tab — so periods are keyed by
 * title and remember every id they were seen under. `idForCourse` later resolves
 * a title back to the id that specific course uses, which is what the per-course
 * assignment calls need.
 */
function collectPeriods(courses) {
  const byTitle = new Map();

  for (const course of courses) {
    for (const period of course.grading_periods || []) {
      const title = (period?.title || '').trim();
      if (!title) continue;

      const entry =
        byTitle.get(title) || { title, ids: new Set(), byCourse: new Map(), start: null, end: null };
      if (period.id !== undefined && period.id !== null) {
        entry.ids.add(period.id);
        entry.byCourse.set(String(course.id), period.id);
      }
      const start = toDate(period.start_date);
      const end = toDate(period.end_date);
      if (start && (!entry.start || start < entry.start)) entry.start = start;
      if (end && (!entry.end || end > entry.end)) entry.end = end;
      byTitle.set(title, entry);
    }
  }

  const periods = [...byTitle.values()];
  periods.sort((a, b) => {
    if (a.start && b.start && a.start.getTime() !== b.start.getTime()) return a.start - b.start;
    if (a.start && !b.start) return -1;
    if (!a.start && b.start) return 1;
    return a.title.localeCompare(b.title);
  });
  return periods;
}

/** A grading period's window, with the end pushed to the last instant of its day. */
function periodWindow(period) {
  if (!period?.start || !period?.end) return null;
  const end = new Date(period.end.getTime());
  // `end_date` is often midnight-start of the final day, so a bare comparison
  // would read the period as over for the whole of that day.
  if (end.getHours() === 0 && end.getMinutes() === 0 && end.getSeconds() === 0) {
    end.setHours(23, 59, 59, 999);
  }
  return { start: period.start, end };
}

const hasPeriods = (course) => Boolean(course?.grading_periods?.length);

/** True when the account uses grading periods, so units are never looked for. */
const usesGradingPeriods = (courses) => courses.some(hasPeriods);

/** Merge each course's units into shared columns, the way periods are merged. */
function collectUnits(courses, unitsByCourse) {
  const byTitle = new Map();
  for (const course of courses) {
    for (const unit of unitsByCourse?.get(String(course.id)) || []) {
      const entry = byTitle.get(unit.title) || { title: unit.title, ids: new Set(), byCourse: new Map(), start: null, end: null };
      entry.byCourse.set(String(course.id), unit.groupId);
      const start = toDate(unit.start);
      const end = toDate(unit.end);
      if (start && (!entry.start || start < entry.start)) entry.start = start;
      if (end && (!entry.end || end > entry.end)) entry.end = end;
      byTitle.set(unit.title, entry);
    }
  }
  const order = [...byTitle.values()];
  // Stable for undated units, which keep the order their course lists them in.
  return order.sort((a, b) => (a.end && b.end ? a.end - b.end : 0));
}

/**
 * Build the term model for a course set. `unitsByCourse` maps a course id to its
 * `detectUnits` result and is only consulted when there are no grading periods.
 *
 * Returns `termList` / `termTree` / `term` / `currentTerms` (the shared contract
 * every platform publishes) plus the internal bits the data functions need.
 */
function buildTerms(courses, options = {}, unitsByCourse = null) {
  const periods = collectPeriods(courses);
  const units = periods.length ? [] : collectUnits(courses, unitsByCourse);
  const columns = periods.length ? periods : units;

  // A course with grading periods shows a whole-course total only when the
  // account opted into it. A course without them has nothing but the total.
  const hasTotal = (course) =>
    !hasPeriods(course) || studentEnrollment(course)?.totals_for_all_grading_periods_option === true;
  const totalsAllowed = !columns.length || courses.some(hasTotal);

  // Never collide with a column a school actually named "Total".
  let totalLabel = TOTAL_TERM_LABEL;
  const titles = new Set(columns.map((c) => c.title));
  while (titles.has(totalLabel)) totalLabel += '*';

  const termList = [...columns.map((c) => c.title), ...(totalsAllowed ? [totalLabel] : [])];

  let active;
  if (units.length) {
    const current = new Set(
      courses.map((c) => currentUnit(unitsByCourse?.get(String(c.id)) || [])?.title).filter(Boolean)
    );
    active = units.map((u) => u.title).filter((title) => current.has(title));
  } else {
    // Canvas names the period in progress itself, which beats date arithmetic
    // (it accounts for closed periods and for a course's own overrides). Fall
    // back to date containment when no enrollment reports one.
    const reported = courses
      .map((c) => studentEnrollment(c)?.current_grading_period_title?.trim())
      .find((t) => t && titles.has(t));
    const now = Date.now();
    active = reported
      ? [reported]
      : periods
          .map((p) => ({ period: p, window: periodWindow(p) }))
          .filter(({ window }) => window && window.start.getTime() <= now && now <= window.end.getTime())
          .sort((a, b) => b.window.end - b.window.start - (a.window.end - a.window.start))
          .map(({ period }) => period.title);
  }
  // Coarsest first, finest last: the whole-course total encloses every column.
  const currentTerms = [...(totalsAllowed ? [totalLabel] : []), ...active];

  const inColumn = (title, course) =>
    title === totalLabel
      ? totalsAllowed && hasTotal(course)
      : columns.some((c) => c.title === title && c.byCourse.has(String(course.id)));

  // Open on the finest column in progress, unless most classes aren't part of it
  // (one course split into units among five that aren't): then Total shows them all.
  const finest = active[active.length - 1];
  const covered = finest ? courses.filter((c) => inColumn(finest, c)).length : 0;
  const requested = options.term && termList.includes(options.term) ? options.term : null;
  const term =
    requested ||
    (finest && (covered > courses.length / 2 || !totalsAllowed) ? finest : null) ||
    (totalsAllowed ? totalLabel : termList[termList.length - 1]) ||
    '';

  return {
    termList,
    // `summary` marks the column that rolls up the others, so a client doesn't
    // average it in with them.
    termTree: termList.map((label) => ({
      label,
      children: [],
      ...(label === totalLabel && termList.length > 1 ? { summary: true } : {}),
    })),
    hasSubterms: false,
    term,
    currentTerms,
    periods,
    units,
    totalLabel,
    totalsAllowed,
    inColumn,
    /** Grading-period id this course uses for `title`, or null for other columns. */
    idForCourse(title, courseId) {
      const period = periods.find((p) => p.title === title);
      if (!period) return null;
      return period.byCourse.get(String(courseId)) ?? [...period.ids][0] ?? null;
    },
    /** Assignment-group id of the unit `title` in this course, or null. */
    groupForCourse(title, courseId) {
      return units.find((u) => u.title === title)?.byCourse.get(String(courseId)) ?? null;
    },
    /** The `{ start, end }` window of a grading period, or null for other columns. */
    windowFor(title) {
      return periodWindow(periods.find((p) => p.title === title));
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Averages                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The grade as the apps expect it: the number when there is one, because that is
 * what gets averaged, charted and colored ("93.5"), else the letter. A course
 * whose teacher hides totals has neither.
 */
function formatAverage(grade, score) {
  const has = (v) => v !== null && v !== undefined && v !== '';
  if (has(score)) return String(score);
  return has(grade) ? String(grade) : '';
}

/**
 * `{ courseId: { termLabel: "93.5" } }` for every term in `termList`.
 *
 * The course payload already carries two of the columns — the whole-course total
 * and the period in progress — so only the remaining periods cost a request, and
 * those run in parallel. A period whose request fails is simply left
 * blank rather than failing the whole route, which is much better than no gradebook.
 *
 * Units have no averages of their own in the API; `classes.js` works those out
 * from the assignment groups it already fetched.
 */
async function fetchAverages(session, link, courses, terms, options = {}, progressTracker) {
  const averages = new Map();
  const put = (courseId, label, value) => {
    const key = String(courseId);
    if (!averages.has(key)) averages.set(key, {});
    if (value !== '') averages.get(key)[label] = value;
  };

  // Blank for every column a class belongs to, so ungraded isn't read as absent.
  for (const course of courses) {
    averages.set(
      String(course.id),
      Object.fromEntries(terms.termList.filter((t) => terms.inColumn(t, course)).map((t) => [t, '']))
    );
  }

  for (const course of courses) {
    const enrollment = studentEnrollment(course);
    if (!enrollment) continue;

    if (terms.inColumn(terms.totalLabel, course)) {
      put(
        course.id,
        terms.totalLabel,
        formatAverage(enrollment.computed_current_grade, enrollment.computed_current_score)
      );
    }
    const currentTitle = enrollment.current_grading_period_title?.trim();
    if (currentTitle && terms.termList.includes(currentTitle)) {
      put(
        course.id,
        currentTitle,
        formatAverage(
          enrollment.current_period_computed_current_grade,
          enrollment.current_period_computed_current_score
        )
      );
    }
  }

  // Which periods still need a lookup, and are worth one.
  const covered = new Set(
    courses.map((c) => studentEnrollment(c)?.current_grading_period_title?.trim()).filter(Boolean)
  );
  let missing = terms.periods.filter((p) => !covered.has(p.title));
  if (missing.length > MAX_PERIOD_FETCHES) {
    // Too many periods to price in wholesale — fetch only the one being shown.
    missing = missing.filter((p) => p.title === options.term || p.title === terms.term);
  }

  // Subaccounts can give one title several ids, each covering its own courses.
  const lookups = missing.flatMap((period) => [...period.ids].map((id) => ({ period, id })));
  const wanted = new Set(courses.map((c) => String(c.id)));
  if (lookups.length) {
    progressTracker?.update?.(45, 'Loading term grades');
    await mapPool(lookups, MAX_CONCURRENCY, async ({ period, id }) => {
      try {
        const enrollments = await apiList(
          session,
          link,
          ENDPOINTS.ENROLLMENTS,
          { state: ['active'], type: ['StudentEnrollment'], grading_period_id: id },
          { what: 'term grades' }
        );
        for (const enrollment of enrollments) {
          if (!wanted.has(String(enrollment?.course_id))) continue;
          const grades = enrollment?.grades || {};
          put(enrollment.course_id, period.title, formatAverage(grades.current_grade, grades.current_score));
        }
      } catch (error) {
        // One unreadable grading period must not sink the gradebook.
        console.warn(`canvas: grading period "${period.title}" averages unavailable:`, error?.message);
      }
    });
  }

  return averages;
}

/* -------------------------------------------------------------------------- */
/* Shaping                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * One course in the shared `Class` shape. Canvas has no periods or rooms — it is
 * an LMS, not a master schedule — so those are returned blank rather than
 * stuffed with something that looks like data but isn't.
 */
function shapeClass(course, averages, term, link, groups) {
  const perTerm = averages.get(String(course.id)) || {};
  return {
    course: String(course.id),
    name: course.name || course.course_code || `Course ${course.id}`,
    code: course.course_code || '',
    period: '',
    teacher: teacherNames(course, groups),
    email: '',
    room: '',
    termName: course.term?.name || '',
    url: `${link}courses/${course.id}`,
    averages: perTerm,
    average: perTerm[term] || '',
  };
}

/** Find a course by `options.course` (id — preferred) or `options.class` (name). */
function findCourse(courses, options) {
  const byId = options.course ? courses.find((c) => String(c.id) === String(options.course)) : null;
  if (byId) return byId;
  if (options.class) {
    const wanted = String(options.class).trim().toLowerCase();
    return (
      courses.find((c) => (c.name || '').trim().toLowerCase() === wanted) ||
      courses.find((c) => (c.course_code || '').trim().toLowerCase() === wanted) ||
      null
    );
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Dates                                                                      */
/* -------------------------------------------------------------------------- */

function validZone(zone) {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

/**
 * The time zone to print a course's dates in.
 *
 * Canvas timestamps are UTC, and 11:59 PM local is the next day in UTC across the
 * Americas, so the zone decides which DAY an assignment is due. The course's own
 * zone is the one its teacher picked that day in. The user's profile zone is only
 * a fallback: it is the school's default until the student changes it, and a
 * Central-time course read in Eastern time shows every deadline a day late.
 */
async function courseTimeZone(session, link, course) {
  return validZone(course?.time_zone) || userTimeZone(session, link);
}

/**
 * The user's Canvas time zone, cached on the session. `session.cache` round-trips
 * to the client and back, so this costs one request per login, not one per call.
 */
async function userTimeZone(session, link) {
  const cached = validZone(session.cache?.timeZone);
  if (cached) return cached;
  let zone = 'UTC';
  try {
    const profile = await apiGet(session, link, ENDPOINTS.PROFILE, {}, 'profile');
    zone = validZone(profile?.time_zone) || 'UTC';
  } catch {
    // Date formatting is not worth failing a gradebook over.
  }
  try {
    if (session.cache) session.cache.timeZone = zone;
  } catch { /* a frozen cache just means we look it up again next time */ }
  return zone;
}

/** ISO 8601 -> "9/11/2026" in the given zone. Empty string for no date. */
function formatDate(iso, timeZone) {
  const date = iso ? new Date(iso) : null;
  if (!date || isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('month')}/${get('day')}/${get('year')}`;
}

/** ISO 8601 -> "11:59 PM" in the given zone. Empty string for no date. */
function formatTime(iso, timeZone) {
  const date = iso ? new Date(iso) : null;
  if (!date || isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(date);
}

export {
  fetchCourses,
  studentEnrollment,
  teacherName,
  teacherNames,
  usesGradingPeriods,
  buildTerms,
  fetchAverages,
  formatAverage,
  shapeClass,
  findCourse,
  courseTimeZone,
  gradersOf,
  hasLongStaffList,
  formatDate,
  formatTime,
  validZone,
};
