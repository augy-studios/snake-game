-- Snake Game: skill for online matches. Paste into the Supabase SQL editor
-- and run once, after 004_uwugames_matchmaking.sql. Safe to run again.
--
-- A browser's skill is the percentile (0 lowest, 1 best) of its best
-- leaderboard score among every name's best score. A browser's leaderboard
-- rows are the ones whose run was started by its client key
-- (uwusnek_leaderboard.run_id -> uwusnek_runs.client_key); the name is never
-- used to link them. No rows for the key gives null (unrated).
-- Ties count half, so a lone player on an empty board is 0.5.

create or replace function uwusnek_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as score
    from uwusnek_leaderboard l
    join uwusnek_runs r on r.id = l.run_id
    where r.client_key = p_client_key
  ),
  bests as (
    select max(score) as score
    from uwusnek_leaderboard
    group by lower(name)
  )
  select case
    when (select score from mine) is null then null
    else (
      (count(*) filter (where b.score < (select score from mine)))
      + 0.5 * (count(*) filter (where b.score = (select score from mine)))
    )::real / greatest(count(*), 1)
  end
  from bests b;
$$;

-- Service role only.
revoke all on function uwusnek_match_skill(text) from public, anon, authenticated;
grant execute on function uwusnek_match_skill(text) to service_role;
