-- 0086 — how far visitors get in the Cruise Genie before they give an email.
--
-- Mark, 2026-12-26, on the site review: the Genie shows the ship match BEFORE it asks for a name and an
-- email (his "#6 ok"), and his dashboard gets a small count of how many people started, how many finished
-- and how many reached him, read from our own records with no outside tracking service (his "#7 ok").
--
-- Until now the email came first, so every visitor who started had a genie_sessions row and that table
-- could answer the count by itself. With the match in front of the email, a visitor who starts and leaves
-- before the email leaves nothing behind. This table is the mark they leave: one row per page load that
-- pressed "Start my vacation", and the moment that page load reached the ship match.
--
-- ONE FUNCTION: counting. The interview (who they are, what they told us, what they were shown) stays in
-- genie_sessions and is written only once they give their email.
--
-- IDENTIFIES NOBODY, BY CONSTRUCTION (same design as concierge_sessions, 0027). No name, no email, no
-- address, no answers. visit_id is made up in the browser on each page load and is never stored there, so
-- it cannot join one visit to the next, to a person, or to the genie_sessions row the same visitor may
-- create a minute later. It exists only so the two marks of one visit land on one row.
--
-- Apply to DEV first; prod only with Mark's GO, through promote.sh.

CREATE TABLE IF NOT EXISTS public.genie_visits (
  visit_id    uuid PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),   -- they pressed "Start my vacation"
  lang        text CHECK (lang IN ('en','es')),
  matched_at  timestamptz                            -- they answered everything and were shown their ships
);

CREATE INDEX IF NOT EXISTS genie_visits_created_idx ON public.genie_visits (created_at DESC);

ALTER TABLE public.genie_visits ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

COMMENT ON TABLE public.genie_visits IS
  'One row per Cruise Genie page load that started the interview, and when it reached the ship match. A count only: no person, no answers, nothing that links to genie_sessions.';
COMMENT ON COLUMN public.genie_visits.visit_id IS
  'Made up in the browser per page load and never stored there. Groups the two marks of one visit; deliberately cannot link two visits or identify a person.';
