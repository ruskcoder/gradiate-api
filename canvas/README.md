# Canvas — Instructure LMS

The first platform here that talks to a **documented REST API** instead of
scraping HTML. That changes surprisingly little: it is still a plain registry
object, core still owns routes/sessions/streaming/errors, and the response shapes
are the ones every other platform publishes.

```
POST /canvas/login            { loginType: "token", loginData: { link, token } }
                              { loginType: "credentials", loginData: { link, username, password } }
POST /canvas/info
POST /canvas/classes
POST /canvas/single-class     options: { course | class, term }
POST /canvas/teachers
POST /canvas/assignments      LMS-only — see below
```

Everything else in the route table (`/attendance`, `/reportCard`, `/transcript`,
`/ipr`, `/schedule`, `/bellSchedule`) returns core's standard 404: Canvas is a
learning platform, not a student information system, and none of that data
exists in its API. Returning empty shells instead would be worse than a 404,
because a client could not tell "no data" from "not supported".

## Authentication

### Access token

`loginType: "token"`, implemented once in [`core/auth/token.js`](../core/auth/token.js):

```json
{
  "loginType": "token",
  "loginData": {
    "link": "https://district.instructure.com",
    "token": "1234~abcdef..."
  }
}
```

The user generates the token themselves in Canvas under **Account → Settings →
+ New Access Token**. There is no password, no cookie jar and no SSO flow to
reproduce — the token is the entire credential and is sent as
`Authorization: Bearer <token>` on every request.

Two consequences core handles for this login type:

- The token is **not** in the cookie jar, so a session the client sends back
  deserializes without the header. Core re-stamps it on every reused session,
  reading from `loginData` or from the session's own round-tripped
  `loginMetadata` — so a client can send `{ loginType, session }` with no
  `loginData` at all and it still works.
- A token API answers a rejected credential with an HTTP status and a JSON error
  body, which the session would throw on before the platform ever sees it. The token
  session therefore relaxes `validateStatus`, and [`data/_api.js`](data/_api.js)
  maps the status itself — which is also what lets `isSessionExpired` (a
  body-only hook) recognise a revoked token.

`link` is reduced to the instance origin, so pasting the URL of whatever Canvas
page the user was on works.

### Username and password

`loginType: "credentials"`, in [`auth/credentials.js`](auth/credentials.js). It
submits Canvas's own sign-in form and keeps the `canvas_session` cookie, which the
REST API accepts like a token. An expired cookie is replaced by signing in again.

It works only where Canvas checks the password itself (its own accounts or LDAP).
It can't work where sign-in happens at Google, Microsoft, ClassLink or another
provider, or where the account has two-factor sign-in. Those return a 401 whose
message points the user to an access token.

## Terms

Canvas has no single answer to "what are the terms", so this picks the first of
these that the student's courses support:

1. **Grading periods**, if any course has them. Flat, dated and shared by the
   courses on the account.
2. **Units**, if no course has them. Many teachers set the gradebook up as a
   sequence of assignment groups (`Mission 1`, `Mission 2`, ...) instead. When the
   groups are numbered, mostly from one family, and due in order, each becomes a
   term. Groups named after a kind of work (Homework, Tests) never do. The rules
   are in [`data/_units.js`](data/_units.js).
3. **`Total`** alone, otherwise.

`Total` is the whole-course grade. With grading periods it appears only where
Canvas allows it (`totals_for_all_grading_periods_option`) or for a course that
has no periods; in the other two cases it is always there.

`termTree` is flat (`hasSubterms: false`). The `Total` node has `summary: true`,
so a client doing term math knows the column already contains the others.

`currentTerms` is coarsest-first, so the last entry is the finest:
`["Total", "Quarter 2"]`. The default term is the period or unit in progress. A
unit that covers half or fewer of the classes is not used as the default, since
most classes would look empty; `Total` is used instead.

Canvas has no API for a unit's grade, so it is worked out from the assignments,
including drop rules and excused work. Nothing is worked out for a course whose
teacher hides totals (`hide_final_grades`).

Averages are plain numbers in a string (`"93.33"`), or `""` when nothing is
graded yet. They are never `0` for ungraded work.

## Request budget

`/classes` always starts with one course request. What follows depends on the
term model:

| Call | When | What it gets |
|---|---|---|
| `GET courses?include[]=total_scores&...` | always | courses, teachers, school, grading periods, **and** the average in the period in progress |
| `GET users/self/enrollments?grading_period_id=N` | grading periods | averages for one *other* period (parallel, best-effort) |
| `GET courses/:id/assignment_groups?include[]=assignments&include[]=submission` | no grading periods, or `/single-class` | categories, weights, assignments and this student's submissions, for one course |

See [`config/constants.js`](config/constants.js) for the exact `include[]` lists,
and for the bulky fields (descriptions, rubrics) that are left out. A grading
period or course whose lookup fails leaves a blank cell rather than failing the
route.

When there are no grading periods, `/single-class` reads only the requested
course, so its `termList` holds that course's own units. `/classes` has the full
set.

## Dates

Canvas timestamps are UTC. An 11:59 PM local due date is stored in the *next* UTC
day across most of the Americas, so formatting in UTC shows every assignment as
due a day late. Dates are rendered in the **course's** time zone, the one its due
dates were set in. Profiles are often left on a default zone an hour or more off,
which has the same day-late effect. The profile's zone is only the fallback, and
is cached in `session.cache`.

Every date is published twice: the raw ISO instant (`dueAt`) for sorting and
relative times on the client, and a preformatted local rendering (`dueDate`,
`dueTime`).

## `/assignments`

The LMS-only route. A gradebook portal only ever shows assignments underneath a
class; Canvas has them as first-class objects, so this returns one flat list
across every course — enough to render "what's due this week" without a
`/single-class` call per class. It shares its fetch with `/single-class` and
differs only in shape and filtering.

| Option | |
|---|---|
| `term` | a term from `termList`; defaults to `Total`, i.e. everything |
| `course` / `class` | limit to one course |
| `status` | one or a list of `upcoming`, `overdue`, `missing`, `late`, `submitted`, `pending`, `graded`, `excused`, `past`, `undated` |
| `dueAfter` / `dueBefore` | ISO date window |
| `ungraded` | `false` drops work that doesn't count toward the grade |
| `includeDescription` | include Canvas's HTML body (off by default — it is frequently enormous) |
| `limit` | cap the returned rows; `counts` still reflects the full match |
| `order` | `due` (default), `recent`, `course` |

`status` is one word for where an assignment stands, resolved in the order a
student reads it — excused, then graded, then submitted, then the due date. Since
"graded" wins once a score exists, filtering by `late`, `missing` or `excused`
also matches the corresponding `badges`, so graded-but-late work still appears.

If a course can't be read (locked, or rate-limited), the rest still come back and
the course is named in `unavailable`, so a client can say "3 of 9 courses
couldn't be read" instead of silently showing a short list.

## Teachers

A course can list dozens of staff as teachers. When there are more than three,
`teacher` on a class is whoever graded the student's work, not the whole list.
`/teachers` has one row per teacher per class, and follows the same rule.

## Known gaps

- **Teacher emails.** Canvas's course payload returns `UserDisplay` objects,
  which carry no email. Reading one means a course-roster request per course, and
  students frequently aren't permitted to make it — so `/teachers` returns
  `email: ""` rather than costing N requests that usually 403.
- **Observer/parent accounts.** Only the token owner's own enrollments are read.
  Canvas models observed students through `users/self/observees`, which would need
  its own `students` / `studentId` handling like PowerSchool's.
- **`period` and `room`** are always empty. An LMS has no master schedule.

## Files

| File | |
|---|---|
| `index.js` | the registry object |
| `auth/credentials.js` | username/password sign-in |
| `auth/token.js` | link normalization + expired-token detection |
| `config/constants.js` | endpoints, `include[]` lists, pagination and concurrency limits |
| `data/_api.js` | query building, `Link` pagination, error mapping, concurrency pool |
| `data/_units.js` | spotting assignment groups that act as terms |
| `data/_courses.js` | the course fetch, the term model, averages, date formatting |
| `data/_gradebook.js` | assignment-group fetching and the two shapes built from it |
| `data/classes.js` `data/info.js` `data/teachers.js` `data/assignments.js` | the routes |
