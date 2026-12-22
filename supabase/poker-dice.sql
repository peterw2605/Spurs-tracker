-- Poker dice live scorecard: the one shared game behind docs/poker-dice/live/.
--
-- Run this once in the SQL editor of the Supabase project. Running it again is
-- safe: it redefines the functions and leaves the game in progress alone.
--
-- The page is public and has no login, so the database does the guarding.
-- Visitors may read the game, and may change it only through the three
-- functions at the bottom, which accept nothing but a legal move in the game
-- currently being played. There is no way to write anything else.

create table if not exists public.poker_dice_game (
  id int primary key check (id = 1), -- one game at a time, by construction
  state jsonb not null,
  updated_at timestamptz not null default now()
);

-- state is { gameId, rev, players: [{ id, name, scores: { 'row:col': points } }],
--            history: [{ player, cell, previous }] }.
-- rev goes up by one on every change, so a phone can tell a stale update from a
-- fresh one when they arrive out of order.
insert into public.poker_dice_game (id, state)
values (1, jsonb_build_object(
  'gameId', gen_random_uuid(),
  'rev', 0,
  'players', '[]'::jsonb,
  'history', '[]'::jsonb))
on conflict (id) do nothing;

alter table public.poker_dice_game enable row level security;

drop policy if exists "Anyone can read the game" on public.poker_dice_game;
create policy "Anyone can read the game" on public.poker_dice_game
  for select to anon, authenticated using (true);

-- Supabase grants new tables to anon by default; take it all back and hand
-- out reading alone. Writes go through the functions, which run as the owner.
revoke all on public.poker_dice_game from anon, authenticated;
grant select on public.poker_dice_game to anon, authenticated;

-- Live updates to every phone. Adding a table twice is an error, hence the check.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'poker_dice_game'
  ) then
    alter publication supabase_realtime add table public.poker_dice_game;
  end if;
end $$;

-- The legal values for a cell. Mirrors ROWS and SERVE_BONUS in the page.
create or replace function public.poker_dice_points_ok(p_row text, p_points int)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    case p_row
      -- Number rows: matching dice (0 to 5) times the face value.
      when 'nines'    then p_points in (0, 1, 2, 3, 4, 5)
      when 'tens'     then p_points in (0, 2, 4, 6, 8, 10)
      when 'jacks'    then p_points in (0, 3, 6, 9, 12, 15)
      when 'queens'   then p_points in (0, 4, 8, 12, 16, 20)
      when 'kings'    then p_points in (0, 5, 10, 15, 20, 25)
      when 'aces'     then p_points in (0, 6, 12, 18, 24, 30)
      -- Combinations: crossed out, rolled, or served for five more.
      when 'straight' then p_points in (0, 20, 25)
      when 'full'     then p_points in (0, 30, 35)
      when 'poker'    then p_points in (0, 40, 45)
      when 'grande'   then p_points in (0, 50, 55)
      when 'shit'     then p_points in (0, 10, 15)
    end,
    false)
$$;

-- Wipes the board and seats new players. Anyone can start a new game.
create or replace function public.poker_dice_new_game(p_names text[])
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_players jsonb := '[]'::jsonb;
  v_name text;
  v_state jsonb;
  v_seat int := 0;
begin
  if p_names is null or cardinality(p_names) not between 1 and 8 then
    raise exception 'A game needs 1 to 8 players';
  end if;

  foreach v_name in array p_names loop
    v_name := btrim(v_name);
    if v_name is null or char_length(v_name) not between 1 and 20 then
      raise exception 'Player names must be 1 to 20 characters';
    end if;
    v_players := v_players || jsonb_build_array(
      jsonb_build_object('id', 'p' || v_seat, 'name', v_name, 'scores', '{}'::jsonb));
    v_seat := v_seat + 1;
  end loop;

  update public.poker_dice_game
     set state = jsonb_build_object(
           'gameId', gen_random_uuid(),
           'rev', (state->>'rev')::int + 1,
           'players', v_players,
           'history', '[]'::jsonb),
         updated_at = now()
   where id = 1
  returning state into v_state;

  return v_state;
end
$$;

-- Writes one cell, or clears it when p_points is null.
create or replace function public.poker_dice_set_cell(p_game uuid, p_player text, p_cell text, p_points int)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state jsonb;
  v_seat int;
  v_row text := split_part(p_cell, ':', 1);
  v_col text := split_part(p_cell, ':', 2);
  v_previous jsonb;
  v_next jsonb := to_jsonb(p_points); -- SQL null when clearing
begin
  -- FOR UPDATE queues simultaneous moves from different phones one behind the
  -- other, so neither overwrites the other.
  select state into v_state from public.poker_dice_game where id = 1 for update;

  -- A phone that has not yet heard about a new game must not write into it.
  if v_state->>'gameId' is distinct from p_game::text then
    raise exception 'stale game' using hint = 'A new game has started.';
  end if;

  -- Every row accepts 0, which makes this the check that the row exists.
  if p_cell is distinct from v_row || ':' || v_col
     or v_col not in ('x1', 'x2', 'x4')
     or not public.poker_dice_points_ok(v_row, 0) then
    raise exception 'Unknown cell %', p_cell;
  end if;

  if p_points is not null and not public.poker_dice_points_ok(v_row, p_points) then
    raise exception '% is not a possible score for %', p_points, v_row;
  end if;

  select (e.seat - 1)::int into v_seat
    from jsonb_array_elements(v_state->'players') with ordinality as e(player, seat)
   where e.player->>'id' = p_player;
  if v_seat is null then
    raise exception 'Unknown player %', p_player;
  end if;

  v_previous := v_state #> array['players', v_seat::text, 'scores', p_cell];
  if v_previous is not distinct from v_next then
    return v_state; -- nothing changed: no new revision, nothing to undo
  end if;

  if v_next is null then
    v_state := v_state #- array['players', v_seat::text, 'scores', p_cell];
  else
    v_state := jsonb_set(v_state, array['players', v_seat::text, 'scores', p_cell], v_next);
  end if;

  v_state := jsonb_set(v_state, '{history}', (v_state->'history') || jsonb_build_array(
    jsonb_build_object('player', p_player, 'cell', p_cell, 'previous', v_previous)));
  -- Undo reaches back 200 moves, which keeps the row small however long a
  -- game runs.
  if jsonb_array_length(v_state->'history') > 200 then
    v_state := v_state #- '{history,0}';
  end if;

  v_state := jsonb_set(v_state, '{rev}', to_jsonb((v_state->>'rev')::int + 1));
  update public.poker_dice_game set state = v_state, updated_at = now() where id = 1;
  return v_state;
end
$$;

-- Reverts the last change, whichever phone made it.
create or replace function public.poker_dice_undo(p_game uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state jsonb;
  v_last int;
  v_entry jsonb;
  v_seat int;
begin
  select state into v_state from public.poker_dice_game where id = 1 for update;

  if v_state->>'gameId' is distinct from p_game::text then
    raise exception 'stale game' using hint = 'A new game has started.';
  end if;

  v_last := jsonb_array_length(v_state->'history') - 1;
  if v_last < 0 then
    return v_state;
  end if;

  v_entry := v_state->'history'->v_last;
  v_state := v_state #- array['history', v_last::text];

  select (e.seat - 1)::int into v_seat
    from jsonb_array_elements(v_state->'players') with ordinality as e(player, seat)
   where e.player->>'id' = v_entry->>'player';

  if v_seat is not null then
    -- jsonb_build_object stored an empty cell as JSON null, not SQL null.
    if jsonb_typeof(v_entry->'previous') = 'null' then
      v_state := v_state #- array['players', v_seat::text, 'scores', v_entry->>'cell'];
    else
      v_state := jsonb_set(v_state, array['players', v_seat::text, 'scores', v_entry->>'cell'],
        v_entry->'previous');
    end if;
  end if;

  v_state := jsonb_set(v_state, '{rev}', to_jsonb((v_state->>'rev')::int + 1));
  update public.poker_dice_game set state = v_state, updated_at = now() where id = 1;
  return v_state;
end
$$;

-- Functions are executable by everyone unless told otherwise. Only the three
-- moves are for visitors; the points check is internal.
revoke execute on function public.poker_dice_points_ok(text, int) from public, anon, authenticated;
revoke execute on function public.poker_dice_new_game(text[]) from public;
revoke execute on function public.poker_dice_set_cell(uuid, text, text, int) from public;
revoke execute on function public.poker_dice_undo(uuid) from public;
grant execute on function public.poker_dice_new_game(text[]) to anon, authenticated;
grant execute on function public.poker_dice_set_cell(uuid, text, text, int) to anon, authenticated;
grant execute on function public.poker_dice_undo(uuid) to anon, authenticated;
