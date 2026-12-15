-- Sign-ins from the mobile app (web sign-ins are in `users`), recorded the same way:
-- one row per student, `firstLoggedIn` set once by the database clock on the
-- first sign-in, `school` and `name` refreshed on later ones.
-- Written by gradexis-api/users.js (recordLogin) when an /info request carries
-- `client: "mobile"`. Run once in the Supabase SQL editor.

create table if not exists public."mobile-users" (
  id bigint generated always as identity primary key,
  username text not null unique,
  school text not null,
  name text,
  "firstLoggedIn" timestamptz not null default now()
);

-- Only the API (service role key, which bypasses RLS) reads or writes it.
alter table public."mobile-users" enable row level security;
