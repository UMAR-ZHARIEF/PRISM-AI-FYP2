-- =====================================================================
-- PRISM-AI - 0027_emotion_four_class_labels.sql
-- Let engagement_records store the labels of the retrained emotion model.
--
-- WHY: the 4-class model (ai-service/training) emits focused, happy,
-- upset and worried. The CHECK from 0009 is case-sensitive and allows
-- only the 10-class model's labels, so every new sample would be refused.
--
-- CHANGE: the same CHECK with the four new labels added. The old labels
-- stay, so existing rows remain valid and the old model still works.
--
-- Safe to run twice.
-- =====================================================================

begin;

alter table public.engagement_records
  drop constraint if exists engagement_records_emotion_check;

alter table public.engagement_records
  add constraint engagement_records_emotion_check
  check (emotion in (
    'Angry', 'Disgust', 'Excited', 'Fear', 'Happy',
    'Sad', 'Serious', 'Thinking', 'Worried',
    'neutral', 'Neutral',
    'focused', 'happy', 'upset', 'worried'
  ));

commit;
