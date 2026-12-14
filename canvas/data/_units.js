/**
 * Units: the term columns for a course that has no grading periods.
 *
 * Plenty of Canvas courses (programs, electives, colleges) never set up grading
 * periods. Their teachers often split the course in the gradebook instead, with
 * one assignment group per unit, worked through in order:
 *
 *   Onboarding | Mission 1 | Mission 2 | Mission 3 | Mission 4
 *
 * Each of those behaves like a term: it has a start and an end, its own grade
 * (the group percentage Canvas shows on the Grades page), and a weight toward
 * the total. So each becomes a term column.
 *
 * Ordinary categories (Homework, Tests, Labs) are also assignment groups and
 * must NOT become terms. A course is split only when both are true:
 *   - at least half of its groups are numbered members of one family
 *     ("Unit 1", "Unit 2"), and that family isn't a kind of work ("Test 1");
 *   - their due dates run in sequence instead of overlapping all year.
 */

/** Past this many units the tabs stop being readable, so the course isn't split. */
const MAX_UNITS = 10;

/** Share of cross-unit assignment pairs that must be due in unit order. */
const MIN_IN_ORDER = 0.9;

/** Words that name a kind of work rather than a stretch of the course. */
const WORK_WORDS =
  /\b(home ?work|hw|quiz(zes)?|tests?|exams?|assess\w*|assignments?|labs?|projects?|essays?|papers?|class ?work|cw|participation|attendance|discussions?|major|minor|daily|formative|summative|extra credit|practice)\b/i;

/** "Mission 1 | Life in Explore Mode" -> "Mission 1"; also splits on ":" and " - ". */
function shortLabel(name) {
  return name.split(/\s*[|:]\s*|\s+[-–—]\s+/)[0].trim() || name;
}

/** "Mission 2" -> { family: "mission", number: 2 }; null when not numbered. */
function numbered(label) {
  const match = /^(.*?[a-z].*?)\s*#?\s*(\d+)$/i.exec(label);
  if (!match || WORK_WORDS.test(match[1])) return null;
  return { family: match[1].trim().toLowerCase(), number: Number(match[2]) };
}

const time = (iso) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : t;
};

function median(sorted) {
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
}

/** Share of (earlier unit, later unit) assignment pairs that are due in order. */
function inOrder(units) {
  let pairs = 0;
  let ordered = 0;
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      for (const a of units[i].due) {
        for (const b of units[j].due) {
          pairs++;
          if (a <= b) ordered++;
        }
      }
    }
  }
  return pairs ? ordered / pairs : 1;
}

/**
 * The course's units in order, or [] when its groups are ordinary categories.
 * Each is `{ title, groupId, start, end }`; the dates are null when nothing in
 * the unit has a due date.
 */
function detectUnits(groups) {
  const units = (groups || [])
    .filter((g) => g?.name && g.assignments?.length)
    .map((group) => {
      const name = group.name.trim();
      const due = group.assignments.map((a) => time(a.due_at)).filter((t) => t !== null).sort((a, b) => a - b);
      // Zero-point extras (a feedback survey) are often due well after the unit
      // is over, so they don't decide when it ends.
      const core = group.assignments
        .filter((a) => a.points_possible > 0)
        .map((a) => time(a.due_at))
        .filter((t) => t !== null);
      const end = core.length ? Math.max(...core) : due[due.length - 1] ?? null;
      return { name, title: shortLabel(name), groupId: group.id, position: group.position ?? 0, due, end };
    });

  if (units.length < 2 || units.length > MAX_UNITS) return [];

  const families = new Map();
  for (const unit of units) {
    const n = numbered(unit.title);
    if (!n) continue;
    families.set(n.family, (families.get(n.family) || new Set()).add(n.number));
  }
  const largest = Math.max(0, ...[...families.values()].map((numbers) => numbers.size));
  if (largest < 2 || largest < units.length / 2) return [];

  units.sort((a, b) => {
    const am = median(a.due);
    const bm = median(b.due);
    return am !== null && bm !== null && am !== bm ? am - bm : a.position - b.position;
  });
  if (inOrder(units) < MIN_IN_ORDER) return [];

  // Two groups can shorten to the same label; fall back to the full names.
  const short = new Set(units.map((u) => u.title));
  return units.map((u, i) => ({
    title: short.size === units.length ? u.title : u.name,
    groupId: u.groupId,
    start: i === 0 ? u.due[0] ?? null : units[i - 1].end,
    end: u.end,
  }));
}

/** The unit being worked on: the first whose last due date hasn't passed. */
function currentUnit(units, now = Date.now()) {
  if (!units.some((u) => u.end !== null)) return null;
  return units.find((u) => u.end !== null && u.end >= now) || null;
}

export { detectUnits, currentUnit, shortLabel };
