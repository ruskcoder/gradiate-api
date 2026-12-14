/**
 * Classes overview + single-class assignment detail.
 *
 * /classes       per-term AVERAGES only -> `scoresIncluded: false`.
 *                With grading periods: the course list, plus one enrollments call
 *                per period not already covered. Without: the course list, plus
 *                one assignment-groups call per course, because units (and their
 *                grades) can only be read from the groups.
 * /single-class  one course's categories, weights, assignments and this
 *                student's submissions for the chosen term -> `scoresIncluded: true`.
 *
 * See `_courses.js` for the term model, `_units.js` for units and `_gradebook.js`
 * for the assignment shaping.
 */

import { ValidationError } from '../../core/errors.js';
import { ERROR_MESSAGES } from '../config/constants.js';
import {
  fetchCourses,
  buildTerms,
  fetchAverages,
  shapeClass,
  findCourse,
  courseTimeZone,
  usesGradingPeriods,
} from './_courses.js';
import { fetchGroups, fetchGroupsForCourses, buildDetail } from './_gradebook.js';
import { detectUnits } from './_units.js';

/** The term fields every gradebook response carries. */
function termFields(terms, term) {
  return {
    termsIncluded: true,
    hasSubterms: terms.hasSubterms,
    termList: terms.termList,
    termTree: terms.termTree,
    term,
    currentTerms: terms.currentTerms,
  };
}

/**
 * The term model, and the assignment groups it took to work it out.
 *
 * With grading periods the course list alone settles it and `groupsByCourse` is
 * null. Without them, `courses` (the ones this request is about) are fetched in
 * full and searched for units. A course that can't be read keeps its Total; the
 * reason is in `errors`.
 */
async function loadTerms(session, link, allCourses, courses, options, progressTracker, fetchOptions) {
  if (usesGradingPeriods(allCourses)) {
    return { terms: buildTerms(allCourses, options), groupsByCourse: null, errors: new Map() };
  }
  const results = await fetchGroupsForCourses(session, link, courses, () => null, progressTracker, fetchOptions);
  const id = ({ course }) => String(course.id);
  const groupsByCourse = new Map(results.map((r) => [id(r), r.groups]));
  const unitsByCourse = new Map(results.map((r) => [id(r), detectUnits(r.groups)]));
  const errors = new Map(results.filter((r) => r.error).map((r) => [id(r), r.error]));
  return { terms: buildTerms(courses, options, unitsByCourse), groupsByCourse, errors };
}

/** The groups behind one term: the unit's own group, or all of them for Total. */
function groupsForTerm(terms, term, courseId, groups) {
  const groupId = terms.groupForCourse(term, courseId);
  return groupId === null ? groups : groups.filter((g) => g.id === groupId);
}

/** Fill in each unit's grade, which Canvas has no API for. */
function addUnitAverages(averages, courses, terms, groupsByCourse) {
  for (const course of courses) {
    // The teacher chose not to show totals; don't work one out behind their back.
    if (course.hide_final_grades) continue;
    const groups = groupsByCourse.get(String(course.id)) || [];
    for (const { title } of terms.units) {
      if (!terms.inColumn(title, course)) continue;
      const own = groupsForTerm(terms, title, course.id, groups);
      averages.get(String(course.id))[title] = buildDetail(course, own, 'UTC').average;
    }
  }
}

async function classes(session, link, options, progressTracker) {
  const courses = await fetchCourses(session, link, options, progressTracker);
  const { terms, groupsByCourse } = await loadTerms(session, link, courses, courses, options, progressTracker);
  const averages = await fetchAverages(session, link, courses, terms, options, progressTracker);

  progressTracker?.update?.(80, 'Parsing grades');
  if (groupsByCourse) addUnitAverages(averages, courses, terms, groupsByCourse);

  return {
    scoresIncluded: false,
    ...termFields(terms, terms.term),
    classes: courses.map((course) =>
      shapeClass(course, averages, terms.term, link, groupsByCourse?.get(String(course.id)))
    ),
  };
}

async function singleClass(session, link, options, progressTracker) {
  if (!options.course && !options.class) {
    throw new ValidationError('Missing required parameters (class or course)');
  }

  const courses = await fetchCourses(session, link, options, progressTracker);
  const course = findCourse(courses, options);
  if (!course) throw new ValidationError(ERROR_MESSAGES.CLASS_NOT_FOUND);

  // Without grading periods only this course's groups are read, so `termList`
  // here holds this class's own units rather than every class's.
  const { terms, groupsByCourse, errors } = await loadTerms(
    session, link, courses, [course], options, progressTracker
  );
  if (errors.size) throw new ValidationError(`Canvas could not load this class: ${[...errors.values()][0]}`);

  progressTracker?.update?.(65, 'Loading assignments');
  const [averages, timeZone, allGroups] = await Promise.all([
    fetchAverages(session, link, [course], terms, options, progressTracker),
    courseTimeZone(session, link, course),
    groupsByCourse?.get(String(course.id)) ??
      fetchGroups(session, link, course.id, terms.idForCourse(terms.term, course.id)),
  ]);

  progressTracker?.update?.(85, 'Parsing assignments');
  if (groupsByCourse) addUnitAverages(averages, [course], terms, groupsByCourse);
  const { scores, categories, averageType } = buildDetail(
    course,
    groupsForTerm(terms, terms.term, course.id, allGroups),
    timeZone
  );

  return {
    scoresIncluded: true,
    ...termFields(terms, terms.term),
    class: { ...shapeClass(course, averages, terms.term, link, allGroups), averageType, scores, categories },
  };
}

export { classes, singleClass, loadTerms, termFields };
