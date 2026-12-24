-- Replaces the commenter role with viewer and lets owners manage access.
-- Commenting never worked, so nobody loses a feature. Safe to run more than once.
begin;

update public.board_members set role = 'viewer' where role = 'commenter';
update public.board_invitations set role = 'viewer' where role = 'commenter';
alter table public.board_members drop constraint if exists board_members_role_check;
alter table public.board_members add constraint board_members_role_check check (role in ('owner', 'editor', 'viewer'));
alter table public.board_invitations drop constraint if exists board_invitations_role_check;
alter table public.board_invitations add constraint board_invitations_role_check check (role in ('editor', 'viewer'));

-- Owners can remove other people, but not themselves: that would leave a board without an owner.
drop policy if exists "owners can delete memberships" on public.board_members;
create policy "owners can delete memberships" on public.board_members for delete using (
  public.is_board_owner(board_members.board_id) and board_members.user_id <> auth.uid()
);

drop policy if exists "users can read their invitations" on public.board_invitations;
create policy "users can read their invitations" on public.board_invitations for select using (
  lower(board_invitations.email) = lower(auth.jwt() ->> 'email')
  or board_invitations.invited_by = auth.uid()
  or public.is_board_owner(board_invitations.board_id)
);
drop policy if exists "owners can cancel invitations" on public.board_invitations;
create policy "owners can cancel invitations" on public.board_invitations for delete using (
  public.is_board_owner(board_invitations.board_id) and board_invitations.accepted_at is null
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

notify pgrst, 'reload schema';

commit;
