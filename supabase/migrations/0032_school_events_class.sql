-- 0032_school_events_class
-- Intent: let an announcement (a school_events row) be aimed at ONE class.
-- Adds a nullable class_section_id to public.school_events: NULL keeps the
-- announcement school-wide (today's behaviour); a value aims it at that
-- class, and deleting the class removes the aimed announcement with it.
-- Nothing else changes: the table's RLS policies are untouched.

alter table public.school_events
  add column if not exists class_section_id uuid null
  references public.class_sections(id) on delete cascade;
