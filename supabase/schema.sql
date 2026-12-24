create table if not exists public.boards (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  background text not null default '',
  data jsonb not null default '{"lists":[]}'::jsonb,
  owner_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Raised by a trigger on every update. Clients save only if it still matches.
  revision bigint not null default 0
);

create table if not exists public.board_members (
  board_id uuid not null references public.boards(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (board_id, user_id)
);

create table if not exists public.board_invitations (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  email text not null,
  role text not null check (role in ('editor', 'viewer')),
  invited_by uuid not null references auth.users(id) on delete cascade,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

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

insert into storage.buckets (id, name, public)
values ('board-backgrounds', 'board-backgrounds', true)
on conflict (id) do update set public = true;

alter table public.boards enable row level security;
alter table public.board_members enable row level security;
alter table public.board_invitations enable row level security;

create or replace function public.is_board_member(target_board_id uuid, target_user_id uuid default auth.uid())
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.board_members where board_id = target_board_id and user_id = target_user_id);
$$;
create or replace function public.is_board_owner(target_board_id uuid, target_user_id uuid default auth.uid())
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.board_members where board_id = target_board_id and user_id = target_user_id and role = 'owner');
$$;

drop policy if exists "members can read boards" on public.boards;
drop policy if exists "owners can create boards" on public.boards;
drop policy if exists "editors can update boards" on public.boards;
drop policy if exists "owners can delete boards" on public.boards;
drop policy if exists "members can read memberships" on public.board_members;
drop policy if exists "owners can manage memberships" on public.board_members;
drop policy if exists "members can insert memberships" on public.board_members;
drop policy if exists "owners can update memberships" on public.board_members;
drop policy if exists "owners can delete memberships" on public.board_members;
drop policy if exists "owners can create invitations" on public.board_invitations;
drop policy if exists "users can read their invitations" on public.board_invitations;
drop policy if exists "owners can cancel invitations" on public.board_invitations;

-- Qualify every column: inside a subquery an unqualified name binds to the
-- subquery's own table first, which silently turns a check into "always true".
create policy "members can read boards" on public.boards for select using (
  public.is_board_member(boards.id) or exists (
    select 1 from public.board_invitations i
    where i.board_id = boards.id
      and lower(i.email) = lower(auth.jwt() ->> 'email')
      and i.accepted_at is null
      and public.is_board_owner(i.board_id, i.invited_by)
  )
);
create policy "owners can create boards" on public.boards for insert with check (
  boards.owner_id = auth.uid()
);
create policy "editors can update boards" on public.boards for update using (
  exists (
    select 1 from public.board_members m
    where m.board_id = boards.id and m.user_id = auth.uid() and m.role in ('owner', 'editor')
  )
) with check (
  exists (
    select 1 from public.board_members m
    where m.board_id = boards.id and m.user_id = auth.uid() and m.role in ('owner', 'editor')
  )
);
create policy "owners can delete boards" on public.boards for delete using (
  public.is_board_owner(boards.id)
);
create policy "members can read memberships" on public.board_members for select using (
  board_members.user_id = auth.uid() or public.is_board_member(board_members.board_id)
);
create policy "members can insert memberships" on public.board_members for insert with check (
  board_members.user_id = auth.uid() and (
    public.is_board_owner(board_members.board_id)
    or exists (
      select 1 from public.boards b
      where b.id = board_members.board_id and b.owner_id = auth.uid()
    )
  )
);
create policy "owners can update memberships" on public.board_members for update using (
  public.is_board_owner(board_members.board_id)
) with check (
  public.is_board_owner(board_members.board_id)
);
-- Owners can remove other people, but not themselves: that would leave a board without an owner.
create policy "owners can delete memberships" on public.board_members for delete using (
  public.is_board_owner(board_members.board_id) and board_members.user_id <> auth.uid()
);
create policy "owners can create invitations" on public.board_invitations for insert with check (
  board_invitations.invited_by = auth.uid()
  and public.is_board_owner(board_invitations.board_id)
);
create policy "users can read their invitations" on public.board_invitations for select using (
  lower(board_invitations.email) = lower(auth.jwt() ->> 'email')
  or board_invitations.invited_by = auth.uid()
  or public.is_board_owner(board_invitations.board_id)
);
create policy "owners can cancel invitations" on public.board_invitations for delete using (
  public.is_board_owner(board_invitations.board_id) and board_invitations.accepted_at is null
);

-- Row policies cannot limit columns, so clients only get the columns they may change.
revoke update on public.boards from anon, authenticated;
grant update (name, background, data) on public.boards to authenticated;
revoke update on public.board_members from anon, authenticated;
grant update (role) on public.board_members to authenticated;

drop policy if exists "authenticated users can upload board backgrounds" on storage.objects;
drop policy if exists "public can read board backgrounds" on storage.objects;
create policy "authenticated users can upload board backgrounds" on storage.objects
  for insert to authenticated with check (bucket_id = 'board-backgrounds' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "public can read board backgrounds" on storage.objects
  for select using (bucket_id = 'board-backgrounds');

-- Pasted card images: private, stored as <board id>/<file name>.
insert into storage.buckets (id, name, public)
values ('card-images', 'card-images', false)
on conflict (id) do update set public = false;

drop policy if exists "members can read card images" on storage.objects;
drop policy if exists "editors can upload card images" on storage.objects;
create policy "members can read card images" on storage.objects
  for select to authenticated using (
    bucket_id = 'card-images' and exists (
      select 1 from public.board_members m
      where m.board_id::text = (storage.foldername(storage.objects.name))[1]
        and m.user_id = auth.uid()
    )
  );
create policy "editors can upload card images" on storage.objects
  for insert to authenticated with check (
    bucket_id = 'card-images' and exists (
      select 1 from public.board_members m
      where m.board_id::text = (storage.foldername(storage.objects.name))[1]
        and m.user_id = auth.uid()
        and m.role in ('owner', 'editor')
    )
  );

-- Emails live in auth.users, which clients cannot read. Only the board's owner gets them.
create or replace function public.list_board_members(target_board_id uuid)
returns table (user_id uuid, email text, role text)
language sql security definer stable set search_path = public as $$
  select m.user_id, u.email::text, m.role
  from public.board_members m
  join auth.users u on u.id = m.user_id
  where m.board_id = target_board_id and public.is_board_owner(target_board_id)
  order by m.role = 'owner' desc, u.email;
$$;
revoke execute on function public.list_board_members(uuid) from public, anon;
grant execute on function public.list_board_members(uuid) to authenticated;

create or replace function public.create_board(
  board_name text,
  board_background text default '',
  board_data jsonb default '{"lists":[]}'::jsonb
)
returns public.boards
language plpgsql
security definer
set search_path = public
as $$
declare
  created_board public.boards;
begin
  if auth.uid() is null then
    raise exception 'You must be signed in to create a board';
  end if;

  insert into public.boards (name, background, data, owner_id)
  values (board_name, board_background, board_data, auth.uid())
  returning * into created_board;

  insert into public.board_members (board_id, user_id, role)
  values (created_board.id, auth.uid(), 'owner');

  return created_board;
end;
$$;
grant execute on function public.create_board(text, text, jsonb) to authenticated;

create or replace function public.accept_board_invitation(invitation_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare invitation public.board_invitations;
begin
  select * into invitation from public.board_invitations
  where id = invitation_id and lower(email) = lower(auth.jwt() ->> 'email')
    and accepted_at is null
    -- Ignores invitations forged by someone who does not own the board.
    and public.is_board_owner(board_id, invited_by);
  if invitation.id is null then raise exception 'Invitation not found or already accepted'; end if;
  insert into public.board_members(board_id, user_id, role)
    values (invitation.board_id, auth.uid(), invitation.role)
    on conflict (board_id, user_id) do update set role = excluded.role;
  update public.board_invitations set accepted_at = now() where id = invitation.id;
end;
$$;

-- Apps that a person connects, such as Claude, use that person's own access. Their tokens
-- carry a client_id. This keeps them to reading and editing boards, whatever the app tries.
create or replace function public.refuse_connected_apps()
returns trigger language plpgsql set search_path = public as $$
begin
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'Connected apps cannot do this. Use Trellis itself.' using errcode = '42501';
  end if;
  return coalesce(new, old);
end;
$$;

-- Triggers, because they also apply inside functions such as accept_board_invitation.
drop trigger if exists boards_refuse_connected_apps on public.boards;
create trigger boards_refuse_connected_apps before insert or delete on public.boards
  for each row execute function public.refuse_connected_apps();
drop trigger if exists board_members_refuse_connected_apps on public.board_members;
create trigger board_members_refuse_connected_apps before insert or update or delete on public.board_members
  for each row execute function public.refuse_connected_apps();
drop trigger if exists board_invitations_refuse_connected_apps on public.board_invitations;
create trigger board_invitations_refuse_connected_apps before insert or update or delete on public.board_invitations
  for each row execute function public.refuse_connected_apps();
