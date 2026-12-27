-- =====================================================================
-- PRISM-AI - 0031_student_photos_read_access.sql
-- Only staff may read pupil photos.
--
-- WHY: 0025 says staff read the photos, but its student_photos_read
-- policy checked only the bucket name. Any signed-in user, parents
-- included, could list and download every photo in the bucket.
--
-- CHANGE: student_photos_read now also requires public.is_staff()
-- (admin or teacher, as redefined in 0006).
--
-- PARENTS get no read access: no parent page shows a pupil photo.
--
-- NOT AFFECTED: the Students page shows photos through signed links from
-- POST /api/student-photos/links, made with the service-role key, which
-- bypasses these policies. Admins still pass is_staff(), so replacing
-- and deleting a photo, which also need read access, keep working. The
-- write, update and delete policies from 0025 are not changed.
--
-- Safe to run twice.
-- =====================================================================

begin;

drop policy if exists student_photos_read on storage.objects;
create policy student_photos_read on storage.objects
  for select to authenticated
  using (bucket_id = 'student-photos' and public.is_staff());

commit;
