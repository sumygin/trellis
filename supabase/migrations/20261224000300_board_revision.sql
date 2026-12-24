-- Adds a revision number so a stale tab cannot overwrite newer changes.
-- Safe to run more than once. Changes no board content.
begin;

alter table public.boards add column if not exists revision bigint not null default 0;

create or replace function public.bump_board_revision()
returns trigger language plpgsql set search_path = public as $$
begin
  new.revision := old.revision + 1;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists boards_bump_revision on public.boards;
create trigger boards_bump_revision before update on public.boards
  for each row execute function public.bump_board_revision();

-- Live updates need the table in Supabase's realtime publication.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'boards'
    )
  then
    alter publication supabase_realtime add table public.boards;
  end if;
end;
$$;

notify pgrst, 'reload schema';

commit;
