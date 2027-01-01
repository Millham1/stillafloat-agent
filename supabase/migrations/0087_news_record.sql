-- 0087 — the news agent's record: every story a scan found, every scan, and every decision.
--
-- Mark, 2026-12-31, design v3 of the news agent rebuild, build step 1: "The record first, as the first
-- named components. The candidates table, the reason on every drop, and the cost of every scan."
--
-- Until now a dropped story left at most a line in the server log (the feed reader logged only a count,
-- and a story the picker left out left nothing); the scan's own record was one row, overwritten by the
-- next scan (platform_state "news-scan-status"); and no scan recorded what it cost. These are the three
-- stores of sections 4 and 9 of the design, ONE TABLE PER FUNCTION, each written by one named component
-- of the news agent (stillafloat-newsagent, src/components/):
--
--   news_candidates      Candidate Store   one row per story per scan: where it was found, how its text was
--                                          read, its date, each step's verdict and reason, where it ended up
--   news_scans           Scan Record       one row per scan: counts from every step, who did each job,
--                                          fallbacks used, searches used, dollars
--   editorial_decisions  Decision Ledger   KEPT. Every decision since 2026-08-31 stays as it is. Gains his
--                                          reason, the models' verdicts, the lines he changed, and the scan
--
-- Nothing here is removed or rewritten. The 3-day seen list and the old last-scan row in platform_state
-- stay where they are; the old parts come out at step 5 of the build order, after the way-back period.
--
-- Safe to run twice (run twice on a local in-memory Postgres 2026-12-31, starting from the table as prod
-- and dev hold it; the rows already there came through unchanged). Apply to DEV first; prod only with
-- Mark's GO, through promote.sh.

-- ── 1. Candidate Store ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.news_candidates (
  scan_id               text        NOT NULL,             -- the scan that found it: news_scans.scan_id
  candidate_key         text        NOT NULL,             -- the article's link with tracking words removed; else outlet + headline
  found_at              timestamptz NOT NULL,
  found_by              text        NOT NULL,             -- the step that found it: feed-reader, scout, picker-search, storm-floor
  found_in              text,                             -- the feed's name, or the search that turned it up
  also_found_in         jsonb       NOT NULL DEFAULT '[]'::jsonb,  -- every other place the same article turned up in this scan
  outlet                text,
  url                   text,
  headline              text,
  article_published_at  timestamptz,                      -- the article's own date, as the feed or page gave it
  read_method           text CHECK (read_method IN ('page','feed-text','other-outlet','advisory')),
  read_ok               boolean,                          -- null = no step tried to read it
  read_words            integer,
  read_note             text,                             -- why it could not be read
  article_text          text,                             -- the text as read, first 20,000 characters; only where a step read it
  event_date            text,                             -- the date of the event itself, once a step has read it
  event_group           text,                             -- stories about one event share a group (Event Grouper, step 2 of the build)
  rank                  integer,                          -- the Story Chooser's order (step 2 of the build)
  verdicts              jsonb       NOT NULL DEFAULT '[]'::jsonb,  -- [{step, verdict, reason, by, at}], in the order given
  outcome               text        NOT NULL DEFAULT 'open' CHECK (outcome IN ('open','queued','dropped','held-back')),
  ended_step            text,                             -- the step that stopped it, or put it in the queue
  ended_reason          text,                             -- that step's one sentence
  story_id              text,                             -- the review-queue story written from it, when there is one
  story_title           text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scan_id, candidate_key)
);

CREATE INDEX IF NOT EXISTS news_candidates_found_idx   ON public.news_candidates (found_at DESC);
CREATE INDEX IF NOT EXISTS news_candidates_outcome_idx ON public.news_candidates (outcome, found_at DESC);
CREATE INDEX IF NOT EXISTS news_candidates_story_idx   ON public.news_candidates (story_id) WHERE story_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS news_candidates_url_idx     ON public.news_candidates (url) WHERE url IS NOT NULL;

ALTER TABLE public.news_candidates ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

COMMENT ON TABLE public.news_candidates IS
  'Candidate Store (news agent). One row per story per scan: where it was found, how its text was read, each step''s verdict with its one-sentence reason, and where it ended up. Nothing is dropped without a row here saying which step and why.';
COMMENT ON COLUMN public.news_candidates.outcome IS
  'open = the scan stopped before anything settled it; queued = reached the review queue; dropped = removed by a check; held-back = set aside on judgement and shown to Mark.';
COMMENT ON COLUMN public.news_candidates.verdicts IS
  'Every step that spoke about the story, in order: {step, verdict (pass|drop|hold|queue|note), reason, by (code, or the service and model), at}.';
COMMENT ON COLUMN public.news_candidates.ended_step IS
  'The first step that stopped the story. Reaching the queue always has the last word.';

-- ── 2. Scan Record ──────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.news_scans (
  scan_id               text        PRIMARY KEY,          -- the time the scan started, as the news agent writes it (ISO, UTC)
  started_at            timestamptz NOT NULL,
  finished_at           timestamptz,
  outcome               text        NOT NULL DEFAULT 'running',  -- running, ok, thin, empty, nothing-new, error, interrupted
  triggered_by          text,                             -- scheduler or manual
  host                  text,
  status                jsonb,                            -- the scan's status exactly as GET /api/scan-status serves it
  steps                 jsonb       NOT NULL DEFAULT '[]'::jsonb,  -- one line per step: [{step, component, by, in, out, detail}]
  jobs                  jsonb       NOT NULL DEFAULT '[]'::jsonb,  -- who did each job: [{job, service, model, calls, inputTokens, outputTokens, costUsd, fallback}]
  fallbacks_used        integer     NOT NULL DEFAULT 0,   -- jobs where the first choice did not answer and another service stood in
  searches_used         integer     NOT NULL DEFAULT 0,
  cost_usd              numeric(10,4),                    -- dollars for the scan's AI requests
  cost_complete         boolean,                          -- false = a request had no price on file, so cost_usd is a floor
  candidates_found      integer,
  candidates_queued     integer,
  candidates_dropped    integer,
  candidates_held_back  integer,
  candidates_open       integer,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS news_scans_started_idx ON public.news_scans (started_at DESC);

ALTER TABLE public.news_scans ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

COMMENT ON TABLE public.news_scans IS
  'Scan Record (news agent). One row per scan, kept: its status, a line from every step (stories in, stories out), who did each AI job, fallbacks used, searches used and dollars. Replaces the single overwritten row platform_state "news-scan-status".';
COMMENT ON COLUMN public.news_scans.cost_usd IS
  'Dollars for the AI requests this scan made, from the price table in the news agent. Read with cost_complete: false means at least one request had no price on file and this figure is a floor.';
COMMENT ON COLUMN public.news_scans.status IS
  'The last-run status the scheduler, GET /api/scan-status and the release gate read. Same shape as before this table existed.';

-- ── 3. Decision Ledger ──────────────────────────────────────────────────────────────────────────────
-- The table was made by hand on 2026-08-31 and has had no migration file until this one. The statement
-- below is its shape as it stands on dev and prod today, so a fresh database gets the same table. On dev
-- and prod it does nothing.
CREATE TABLE IF NOT EXISTS public.editorial_decisions (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  story_id    text        NOT NULL,
  title       text,
  source      text,
  category    text,
  action      text        NOT NULL,
  lang        text        NOT NULL DEFAULT 'en',
  decided_at  timestamptz NOT NULL DEFAULT now(),
  extra       jsonb
);

CREATE INDEX IF NOT EXISTS editorial_decisions_action_idx ON public.editorial_decisions (action, decided_at DESC);
CREATE INDEX IF NOT EXISTS editorial_decisions_source_idx ON public.editorial_decisions (source);

ALTER TABLE public.editorial_decisions ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

-- What it gains. Every existing row keeps every value it has; the new columns are empty on them.
ALTER TABLE public.editorial_decisions ADD COLUMN IF NOT EXISTS reason_code     text;
ALTER TABLE public.editorial_decisions ADD COLUMN IF NOT EXISTS reason_note     text;
ALTER TABLE public.editorial_decisions ADD COLUMN IF NOT EXISTS model_verdicts  jsonb;
ALTER TABLE public.editorial_decisions ADD COLUMN IF NOT EXISTS line_changes    jsonb;
ALTER TABLE public.editorial_decisions ADD COLUMN IF NOT EXISTS scan_id         text;

-- One more kind of decision: 'edit', a line he changed with no other decision made. The seven kinds the
-- table has always accepted are unchanged.
ALTER TABLE public.editorial_decisions DROP CONSTRAINT IF EXISTS editorial_decisions_action_check;
ALTER TABLE public.editorial_decisions ADD CONSTRAINT editorial_decisions_action_check
  CHECK (action = ANY (ARRAY['approve','reject','hold','feature','pin','defer','darwin','edit']));

CREATE INDEX IF NOT EXISTS editorial_decisions_story_idx ON public.editorial_decisions (story_id, decided_at DESC);

COMMENT ON TABLE public.editorial_decisions IS
  'Decision Ledger (news agent). Every decision Mark makes on a story, kept for good: rows are only ever added. Since 2026-08-31.';
COMMENT ON COLUMN public.editorial_decisions.reason_code IS
  'His reason as one of a short list, chosen on the review screen. Empty until the new review screen is built.';
COMMENT ON COLUMN public.editorial_decisions.reason_note IS
  'Anything he typed beside the reason.';
COMMENT ON COLUMN public.editorial_decisions.model_verdicts IS
  'What each model had said about the story before he decided: [{step, by, verdict, reason}].';
COMMENT ON COLUMN public.editorial_decisions.line_changes IS
  'Each line he changed before publishing: [{field, before, after}].';
COMMENT ON COLUMN public.editorial_decisions.scan_id IS
  'The scan the story came from: news_scans.scan_id.';
