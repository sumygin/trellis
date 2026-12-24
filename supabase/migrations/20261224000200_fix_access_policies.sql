-- Fixes board access rules. Safe to run more than once. Changes no board data.
-- * "owners can create invitations": any board owner could invite to any board.
-- * "members can read boards": invited users could not read the board.
-- * Clients could change boards.owner_id and move memberships between users.
begin;

drop policy if exists "members can read boards" on public.boards;
drop policy if exists "owners can create boards" on public.boards;
drop policy if exists "editors can update boards" on public.boards;
drop policy if exists "owners can delete boards" on public.boards;
drop policy if exists "members can read memberships" on public.board_members;
drop policy if exists "members can insert memberships" on public.board_members;
drop policy if exists "owners can update memberships" on public.board_members;
drop policy if exists "owners can delete memberships" on public.board_members;
drop policy if exists "owners can create invitations" on public.board_invitations;
drop policy if exists "users can read their invitations" on public.board_invitations;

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
create policy "owners can delete memberships" on public.board_members for delete using (
  public.is_board_owner(board_members.board_id)
);
create policy "owners can create invitations" on public.board_invitations for insert with check (
  board_invitations.invited_by = auth.uid()
  and public.is_board_owner(board_invitations.board_id)
);
create policy "users can read their invitations" on public.board_invitations for select using (
  lower(board_invitations.email) = lower(auth.jwt() ->> 'email')
  or board_invitations.invited_by = auth.uid()
);

-- Row policies cannot limit columns, so clients only get the columns they may change.
revoke update on public.boards from anon, authenticated;
grant update (name, background, data) on public.boards to authenticated;
revoke update on public.board_members from anon, authenticated;
grant update (role) on public.board_members to authenticated;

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

commit;
