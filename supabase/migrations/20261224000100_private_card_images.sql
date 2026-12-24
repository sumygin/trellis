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
