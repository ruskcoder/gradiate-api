/**
 * Assignment-group fetching and the two shapes built from it.
 *
 * One request per course answers everything either route needs:
 *
 *   GET api/v1/courses/:id/assignment_groups
 *       ?include[]=assignments&include[]=submission&include[]=score_statistics
 *       &grading_period_id=<the course's id for the selected term>
 *
 * Assignment groups ARE Canvas's grade categories, so this single call yields the
 * category names and their weights, every assignment inside them, and — because
 * the token belongs to the student — that student's own submission for each.
 * Fetching assignments and submissions separately would cost two round-trips and
 * still miss the category names.
 *
 * `grading_period_id` is what scopes the result to a term. Omitting it (the
 * synthetic `Total` column) returns the whole course.
 */

import { ENDPOINTS, GROUP_INCLUDES, GROUP_EXCLUDES, MAX_CONCURRENCY } from '../config/constants.js';
import { apiList, mapPool } from './_api.js';
import { formatDate, formatTime } from './_courses.js';

/** Badge vocabulary shared with the other platforms, so clients render one set. */
function badgesFor(assignment, submission) {
  const badges = new Set();
  if (submission?.excused) badges.add('exempt');
  if (assignment?.omit_from_final_grade) badges.add('exempt');
  if (submission?.missing || submission?.late_policy_status === 'missing') badges.add('missing');
  if (submission?.late || submission?.late_policy_status === 'late') badges.add('late');
  if (submission?.workflow_state === 'pending_review') badges.add('incomplete');
  return [...badges];
}

/** Round to at most two decimals without trailing zeros ("90", "87.33"). */
function trim(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function numberOr(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Fetch the assignment groups for one course and term.
 * `gradingPeriodId` is null for the whole-course (`Total`) column.
 */
async function fetchGroups(session, link, courseId, gradingPeriodId, { descriptions = false } = {}) {
  return apiList(
    session,
    link,
    ENDPOINTS.ASSIGNMENT_GROUPS(courseId),
    {
      include: GROUP_INCLUDES,
      exclude_response_fields: descriptions ? undefined : GROUP_EXCLUDES,
      grading_period_id: gradingPeriodId ?? undefined,
    },
    { what: 'assignments' }
  );
}

/** Fetch groups for many courses at once, tolerating per-course failures. */
async function fetchGroupsForCourses(session, link, courses, gradingPeriodIdFor, progressTracker, options) {
  progressTracker?.update?.(60, 'Loading assignments');
  const results = await mapPool(courses, MAX_CONCURRENCY, async (course) => {
    try {
      return { course, groups: await fetchGroups(session, link, course.id, gradingPeriodIdFor(course), options) };
    } catch (error) {
      // A single locked or restricted course shouldn't blank the whole list.
      console.warn(`canvas: assignments for course ${course.id} unavailable:`, error?.message);
      return { course, groups: [], error: error?.message || 'unavailable' };
    }
  });
  return results;
}

/* -------------------------------------------------------------------------- */
/* Grade math                                                                 */
/* -------------------------------------------------------------------------- */

/** The student's own submission for an assignment, or null. */
function submissionOf(assignment) {
  const submission = assignment?.submission;
  return (Array.isArray(submission) ? submission[0] : submission) || null;
}

/**
 * Does this assignment count toward the grade right now? Canvas's "current"
 * grade leaves out ungraded and excused work, work waiting on a manual review,
 * and anything the teacher marked as not counting.
 */
function counts(assignment, submission) {
  return (
    numberOr(submission?.score) !== null &&
    !submission.excused &&
    submission.workflow_state !== 'pending_review' &&
    !assignment.omit_from_final_grade
  );
}

/** Ids of the assignments a group's drop rules remove from the grade. */
function droppedIds(group) {
  const rules = group?.rules || {};
  const never = new Set((rules.never_drop || []).map(String));
  const scored = (group?.assignments || [])
    .map((assignment) => ({ assignment, submission: submissionOf(assignment) }))
    .filter(({ assignment, submission }) => assignment && counts(assignment, submission))
    .map(({ assignment, submission }) => ({
      id: String(assignment.id),
      points: Number(submission.score),
      possible: numberOr(assignment.points_possible, 0) || 0,
    }));

  let kept = scored.filter((s) => !never.has(s.id));
  const pinned = scored.filter((s) => never.has(s.id));

  // Keep the `size` assignments with the best (or worst) combined percentage.
  // That is not the same as the best individual percentages, because a 100-point
  // test moves the total more than a 5-point quiz. Re-ranking by distance from
  // the running percentage settles on the right set within a few passes.
  const choose = (list, size, best) => {
    if (size >= list.length) return list;
    const sign = best ? 1 : -1;
    let ratio = 0;
    let pick = list;
    for (let pass = 0; pass < 50; pass++) {
      pick = [...list]
        .sort((a, b) => sign * (b.points - ratio * b.possible - (a.points - ratio * a.possible)))
        .slice(0, size);
      const all = [...pick, ...pinned];
      const possible = all.reduce((sum, s) => sum + s.possible, 0);
      const next = possible ? all.reduce((sum, s) => sum + s.points, 0) / possible : 0;
      if (Math.abs(next - ratio) < 1e-9) break;
      ratio = next;
    }
    return pick;
  };

  // Canvas always leaves at least one assignment standing.
  const floor = pinned.length ? 0 : 1;
  kept = choose(kept, Math.max(floor, kept.length - (numberOr(rules.drop_lowest, 0) || 0)), true);
  kept = choose(kept, Math.max(floor, kept.length - (numberOr(rules.drop_highest, 0) || 0)), false);

  const keptIds = new Set([...kept, ...pinned].map((s) => s.id));
  return new Set(scored.filter((s) => !keptIds.has(s.id)).map((s) => s.id));
}

/* -------------------------------------------------------------------------- */
/* /single-class shape                                                        */
/* -------------------------------------------------------------------------- */

/**
 * One assignment in the shared `Score` shape.
 *
 * Canvas has no per-assignment weight the way PowerSchool does — an assignment's
 * influence IS its `points_possible` — so `weight` is 1 and the weighted fields
 * mirror the raw ones, which is exactly the `percentwise` convention the other
 * platforms use for unweighted work.
 */
function shapeScore(assignment, group, submission, timeZone, dropped = false) {
  const points = numberOr(submission?.score);
  const possible = numberOr(assignment?.points_possible, 0) || 0;

  return {
    id: String(assignment.id),
    name: assignment.name || '',
    category: group?.name || '',
    // Blank, not 0%, until it is graded: a zero is a real (and bad) grade.
    percentage: points !== null && possible > 0 ? `${trim((points / possible) * 100)}%` : '',
    // Always points, so it can be recomputed against `totalPoints`. What the
    // teacher's scheme shows ("B+", "complete") is in `grade`.
    score: points !== null ? String(points) : '',
    grade: submission?.grade ?? '',
    scorePoints: points !== null ? points : '',
    totalPoints: assignment.points_possible ?? '',
    weight: 1,
    weightedScore: points !== null ? points : '',
    weightedTotalPoints: assignment.points_possible ?? '',
    dateDue: formatDate(assignment.due_at, timeZone),
    dateAssigned: formatDate(assignment.unlock_at || assignment.created_at, timeZone),
    timeDue: formatTime(assignment.due_at, timeZone),
    dueAt: assignment.due_at || null,
    gradingType: assignment.grading_type || '',
    url: assignment.html_url || '',
    badges: [...badgesFor(assignment, submission), ...(dropped ? ['dropped'] : [])],
  };
}

/**
 * Turn a course's assignment groups into `{ scores, categories, average, averageType }`.
 *
 * `averageType` is how Canvas combines the groups, a per-course setting:
 *   - `categorywise`: each group's `group_weight` is its share of the grade;
 *   - `pointwise`: no weights, just total points earned / total points possible.
 * `categoryWeight` is filled in either way. Without weights it is the group's
 * share of the graded points, which gives the same average.
 *
 * `average` is the percentage this produces, '' when nothing is graded. It
 * matches Canvas's own number, and is how unit columns get a grade at all.
 */
function buildDetail(course, groups, timeZone) {
  const weighted = course?.apply_assignment_group_weights === true && groups.length > 1;
  const scores = [];
  const categories = {};

  for (const group of groups) {
    const name = group?.name || 'Assignments';
    const category = (categories[name] ||= { studentsPoints: 0, maximumPoints: 0, weight: 0 });
    category.weight += numberOr(group?.group_weight, 0) || 0;
    const dropped = droppedIds(group);

    for (const assignment of group?.assignments || []) {
      if (!assignment) continue;
      const submission = submissionOf(assignment);
      const isDropped = dropped.has(String(assignment.id));
      scores.push(shapeScore(assignment, group, submission, timeZone, isDropped));
      if (isDropped || !counts(assignment, submission)) continue;
      category.studentsPoints += Number(submission.score);
      category.maximumPoints += numberOr(assignment.points_possible, 0) || 0;
    }
  }

  const graded = Object.values(categories).filter((c) => c.maximumPoints > 0);
  const totalPoints = graded.reduce((sum, c) => sum + c.maximumPoints, 0);
  let earned = 0;
  let outOf = 0;

  for (const category of Object.values(categories)) {
    const isGraded = category.maximumPoints > 0;
    const percent = isGraded ? (category.studentsPoints / category.maximumPoints) * 100 : 0;
    const weight = weighted ? category.weight : isGraded ? (category.maximumPoints / totalPoints) * 100 : 0;
    if (isGraded) {
      earned += percent * weight;
      outOf += weight;
    }

    delete category.weight;
    category.studentsPoints = trim(category.studentsPoints);
    category.maximumPoints = trim(category.maximumPoints);
    category.percent = isGraded ? `${trim(percent)}%` : '';
    category.categoryWeight = trim(weight);
    category.categoryPoints = trim((percent / 100) * weight);
  }

  return {
    scores,
    categories,
    average: outOf ? String(trim(earned / outOf)) : '',
    averageType: weighted ? 'categorywise' : 'pointwise',
  };
}

/* -------------------------------------------------------------------------- */
/* /assignments shape                                                         */
/* -------------------------------------------------------------------------- */

/** Canvas submission types that a student cannot actually turn in online. */
const NON_SUBMITTABLE = new Set(['none', 'not_graded', 'on_paper', 'wiki_page', 'external_tool']);

/**
 * One word for where an assignment stands, derived in the order a student would
 * read it: excused beats graded, graded beats anything about the due date, and a
 * due date only matters for work that is still outstanding.
 */
function statusFor(assignment, submission, now) {
  if (submission?.excused) return 'excused';
  if (submission?.workflow_state === 'graded' && submission?.score !== null && submission?.score !== undefined) {
    return 'graded';
  }
  if (submission?.submitted_at) {
    if (submission.workflow_state === 'pending_review') return 'pending';
    return submission.late ? 'late' : 'submitted';
  }
  if (submission?.missing || submission?.late_policy_status === 'missing') return 'missing';

  const due = assignment?.due_at ? new Date(assignment.due_at).getTime() : null;
  if (!due || isNaN(due)) return 'undated';
  if (due >= now) return 'upcoming';

  const types = assignment?.submission_types || [];
  // Nothing to hand in, so a past due date just means it has happened.
  if (types.every((t) => NON_SUBMITTABLE.has(t))) return 'past';
  return 'overdue';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One assignment in the LMS-only `/assignments` shape: the full date set (due,
 * unlock, lock), the submission story, and the grade if there is one.
 *
 * `description` is Canvas's full HTML body and is frequently enormous, so it is
 * included only on request (`options.includeDescription`).
 */
function shapeAssignment(assignment, group, course, timeZone, now, includeDescription) {
  const submission = submissionOf(assignment);
  const points = numberOr(submission?.score);
  const possible = numberOr(assignment.points_possible, 0) || 0;
  const percent = points !== null && possible > 0 ? (points / possible) * 100 : null;
  const due = assignment.due_at ? new Date(assignment.due_at).getTime() : null;

  return {
    id: String(assignment.id),
    course: String(course.id),
    courseName: course.name || course.course_code || `Course ${course.id}`,
    courseCode: course.course_code || '',
    name: assignment.name || '',
    category: group?.name || '',
    url: assignment.html_url || '',
    ...(includeDescription ? { description: assignment.description || '' } : {}),

    // Dates — both the raw ISO instant (for sorting / relative times on the
    // client) and a preformatted local rendering in the user's Canvas zone.
    dueAt: assignment.due_at || null,
    dueDate: formatDate(assignment.due_at, timeZone),
    dueTime: formatTime(assignment.due_at, timeZone),
    unlockAt: assignment.unlock_at || null,
    unlockDate: formatDate(assignment.unlock_at, timeZone),
    lockAt: assignment.lock_at || null,
    lockDate: formatDate(assignment.lock_at, timeZone),
    daysUntilDue: due && !isNaN(due) ? Math.ceil((due - now) / DAY_MS) : null,

    // What it is worth and how it is graded.
    pointsPossible: assignment.points_possible ?? null,
    gradingType: assignment.grading_type || '',
    submissionTypes: assignment.submission_types || [],
    published: assignment.published !== false,
    omitFromFinalGrade: assignment.omit_from_final_grade === true,

    // Where it stands.
    status: statusFor(assignment, submission, now),
    submitted: Boolean(submission?.submitted_at),
    submittedAt: submission?.submitted_at || null,
    graded: submission?.workflow_state === 'graded',
    gradedAt: submission?.graded_at || null,
    attempt: submission?.attempt ?? null,

    // The grade, when there is one.
    score: points !== null ? points : null,
    grade: submission?.grade ?? null,
    percentage: percent === null ? null : `${trim(percent)}%`,
    pointsDeducted: numberOr(submission?.points_deducted),
    badges: badgesFor(assignment, submission),

    // Class-wide stats, when the teacher publishes them.
    statistics: assignment.score_statistics
      ? {
          min: assignment.score_statistics.min ?? null,
          max: assignment.score_statistics.max ?? null,
          mean: assignment.score_statistics.mean ?? null,
        }
      : null,
  };
}

export {
  fetchGroups,
  fetchGroupsForCourses,
  buildDetail,
  shapeAssignment,
  droppedIds,
};
