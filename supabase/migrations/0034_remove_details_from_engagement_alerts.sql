-- =====================================================================
-- PRISM-AI - 0034_remove_details_from_engagement_alerts.sql
-- One-time clean-up: removes the child's name and the readings from
-- engagement alerts that were already sent.
--
-- THIS CANNOT BE UNDONE. The old text is overwritten and not kept
-- anywhere else in the database. Take a backup first if you need it.
--
-- DEPLOY ORDER: update and restart server.js FIRST. The old server keeps
-- creating alerts with details. If any appear after this file was run,
-- run it again.
--
-- WHY: alerts hold a name with percentages or a risk reason. A
-- notification has no student id, so 0033 cannot hide it when a parent
-- withdraws consent.
--
-- CHANGES: title and body of notifications with type = 'engagement'.
-- Every such row is cleaned unless it is known to be safe, so an unknown
-- old wording is cleaned too. Wordings the server has used:
--   - "<name> engagement concern" (daily alert, two body versions)
--   - "<name> at-risk trend" (trend alert)
--
-- NOT CHANGED:
--   - the new alerts without details, and rows already cleaned
--   - notifications of any other type
--   - id, recipient, type, scope, read_at and created_at
-- No row is deleted.
--
-- NOT COVERED: database backups, and pages already open in a browser,
-- which show the old text until they are reloaded.
--
-- Safe to run twice: the second run changes nothing.
--
-- TO COUNT THE AFFECTED ROWS FIRST, run this on its own:
--   select count(*)
--     from public.notifications
--    where type = 'engagement'
--      and not (
--        (title = 'Engagement alert'
--          and coalesce(body, '') like 'A student in your class had low engagement on %')
--        or (title = 'Engagement trend alert'
--          and coalesce(body, '') like 'A student in your class moved to high risk on %')
--        or (title = 'Engagement alert'
--          and coalesce(body, '') = 'Details were removed to protect student privacy. Open the Engagement page for current information.')
--      );
-- =====================================================================

begin;

-- coalesce: body can be null, and a null comparison would skip the row.
update public.notifications
   set title = 'Engagement alert',
       body  = 'Details were removed to protect student privacy. Open the Engagement page for current information.'
 where type = 'engagement'
   and not (
     (title = 'Engagement alert'
       and coalesce(body, '') like 'A student in your class had low engagement on %')
     or (title = 'Engagement trend alert'
       and coalesce(body, '') like 'A student in your class moved to high risk on %')
     or (title = 'Engagement alert'
       and coalesce(body, '') = 'Details were removed to protect student privacy. Open the Engagement page for current information.')
   );

commit;
