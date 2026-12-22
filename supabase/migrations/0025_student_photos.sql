-- 0025_student_photos.sql
-- Real pupil photos: a private Supabase Storage bucket "student-photos".
-- The Students page uploads a shrunk JPEG to "<student id>.jpg" and stores
-- the storage PATH in students.photo_url; signed links (one hour) come from
-- the Express route POST /api/student-photos/links. Staff read the photos;
-- only admins upload, replace or delete them (same is_admin() helper as 0001).

insert into storage.buckets (id, name, public)
values ('student-photos', 'student-photos', false)
on conflict (id) do nothing;

drop policy if exists student_photos_read on storage.objects;
create policy student_photos_read on storage.objects
  for select to authenticated
  using (bucket_id = 'student-photos');

drop policy if exists student_photos_write on storage.objects;
create policy student_photos_write on storage.objects
  for insert to authenticated
  with check (bucket_id = 'student-photos' and public.is_admin());

drop policy if exists student_photos_update on storage.objects;
create policy student_photos_update on storage.objects
  for update to authenticated
  using (bucket_id = 'student-photos' and public.is_admin())
  with check (bucket_id = 'student-photos' and public.is_admin());

drop policy if exists student_photos_delete on storage.objects;
create policy student_photos_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'student-photos' and public.is_admin());
