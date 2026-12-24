-- Apps that a person connects, such as Claude, use that person's own access. Their tokens
-- carry a client_id. This keeps them to reading and editing boards, whatever the app tries:
-- no creating or deleting boards, and no changes to who has access. Safe to run more than once.
begin;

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

commit;
