-- Per-school user counts for the splash page (GET /stats in index.js).
-- Sums web sign-ins (`users`) and mobile sign-ins (`mobile-users`); a student
-- signed in on both is counted once in each.

drop function if exists public.school_stats();

create function public.school_stats()
returns table (school text, count bigint)
language sql
stable
as $$
  select school, count(*) as count
  from (
    select school from public.users
    union all
    select school from public."mobile-users"
  ) all_users
  where school is not null
  group by school;
$$;
