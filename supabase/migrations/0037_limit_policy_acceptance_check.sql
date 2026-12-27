-- =====================================================================
-- PRISM-AI - 0037_limit_policy_acceptance_check.sql
-- has_accepted_current_policies(p_user) answers only for the caller's own
-- account.
--
-- WHY: the function runs as its owner (SECURITY DEFINER), so it skips
-- RLS, and it never checked who was asking. Anyone who could call it
-- could learn whether another user, by id, has accepted the current terms
-- and privacy policy.
--
-- CHANGES:
--   (a) It returns true only when p_user is the caller's own auth.uid()
--       and that user has accepted both current versions. For any other
--       id, or a null one, it returns false, never null.
--   (b) EXECUTE is taken away from public and anon, and granted again to
--       authenticated. A signed-out call now fails with "42501 permission
--       denied"; no signed-out page makes one.
--
-- NOT AFFECTED: the policy screen (LegalGate) asks only about the
-- signed-in user, so its answer is the same as before, also for
-- deactivated accounts. No policy or other function uses this function,
-- and neither does server.js, so there is no exception for the server.
--
-- SQL EDITOR: a plain call there returns false, because there is no
-- signed-in user.
--
-- DEPLOY ORDER: after 0003 and 0030. Does not need 0036. Before or after
-- the web app and server.js, either works.
-- Re-running 0003 removes the caller check again, so run this file again
-- after it.
--
-- The signature is unchanged. Safe to run twice.
-- =====================================================================

begin;

create or replace function public.has_accepted_current_policies(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    coalesce(p_user = auth.uid(), false)
    and
    exists (
      select 1
        from public.policy_acceptances pa
        join public.policy_documents pd on pd.id = pa.document_id
       where pa.user_id = p_user
         and pd.kind = 'terms'
         and pd.version = public.current_policy_version('terms')
    )
    and
    exists (
      select 1
        from public.policy_acceptances pa
        join public.policy_documents pd on pd.id = pa.document_id
       where pa.user_id = p_user
         and pd.kind = 'privacy'
         and pd.version = public.current_policy_version('privacy')
    );
$$;

revoke execute on function public.has_accepted_current_policies(uuid) from public, anon;
grant execute on function public.has_accepted_current_policies(uuid) to authenticated;

commit;
