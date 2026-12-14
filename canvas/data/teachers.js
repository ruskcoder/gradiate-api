/**
 * Teachers — one row per teacher per class, read off the course list.
 *
 * A program that enrolls its whole staff lists dozens of people the student has
 * never met. Those courses cost one more request, to show only the staff who
 * have graded this student's work. Until someone has, everyone is listed.
 *
 * `include[]=teachers` returns Canvas's UserDisplay objects, which carry no email
 * address, and the course roster omits it for students too. `email` is therefore
 * empty rather than costing a request per course to find nothing.
 */

import { fetchCourses, gradersOf, hasLongStaffList, teacherName } from './_courses.js';
import { fetchGroupsForCourses } from './_gradebook.js';

async function teachers(session, link, options, progressTracker) {
  const courses = await fetchCourses(session, link, options, progressTracker);
  const crowded = courses.filter(hasLongStaffList);
  const graders = new Map(
    (await fetchGroupsForCourses(session, link, crowded, () => null, progressTracker))
      .map(({ course, groups }) => [course, gradersOf(course, groups)])
  );
  progressTracker?.update?.(80, 'Parsing teachers');

  return {
    teachers: courses.flatMap((course) =>
      (graders.get(course)?.length ? graders.get(course) : course.teachers || []).filter(teacherName).map((t) => ({
        class: course.name || course.course_code || `Course ${course.id}`,
        course: String(course.id),
        teacher: teacherName(t),
        email: '',
        room: '',
        avatar: t.avatar_image_url || '',
      }))
    ),
  };
}

export { teachers };
