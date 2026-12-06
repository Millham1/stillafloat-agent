-- 0082: the Leads page (Mark 2026-12-05: "we need to build a leads page in my dashboard. we built the group booking, but
-- not the individual", and "we also need to store the info derived from the room concierge or cruise genie when they
-- commit to talking to me").
--
-- The lead table already exists: public.prospects (0001). The contact form, the Room Concierge's "Send my picks", the
-- group "Count me in" and the group paperwork all write a person into it. No page read it, and it could not say which
-- tool the person came through or point at what they told that tool. These columns add that, on the one table:
--
--   source      which front door they came through: 'genie' | 'room-concierge' | 'contact-form' | 'group-page' | 'paperwork'
--   source_ref  the row that holds what they told that door, so nothing is copied:
--                 genie          -> genie_sessions.id          (the whole interview file)
--                 room-concierge -> concierge_sessions.session_id (answers, ships suggested, rooms shown and picked).
--                                   The concierge row itself still holds no name: the link sits here, on the lead, and is
--                                   written only when the visitor sends their picks.
--   booking_id  the individual booking this lead became (groups.id, booking_kind 'individual'), set when Mark enters the
--               cruise line's confirmation from the lead
--   mark_note   Mark's own note on the lead
--   updated_at  last change by Mark or by the site
--
-- status keeps its column; the page uses: new | contacted | quoted | booked | closed.
alter table public.prospects
  add column if not exists source text,
  add column if not exists source_ref text,
  add column if not exists booking_id uuid references public.groups(id) on delete set null,
  add column if not exists mark_note text,
  add column if not exists updated_at timestamptz not null default now();

-- the rows already there say where they came from in referral_source (the form's own value) or not at all
update public.prospects set source = case
    when referral_source = 'group-page' then 'group-page'
    when referral_source like 'cabin-concierge%' then 'room-concierge'
    when referral_source = 'group-paperwork' then 'paperwork'
    else 'contact-form' end
  where source is null;

create index if not exists prospects_source_ref_idx on public.prospects (source, source_ref) where source_ref is not null;
create index if not exists prospects_created_idx on public.prospects (created_at desc);

-- the Cruise Genie files already sent to Mark become leads (a file still being answered is not one yet)
insert into public.prospects (first_name, last_name, email, phone, preferred_lang, num_travelers, travel_dates, destination,
                              cruise_line_pref, referral_source, source, source_ref, status, created_at)
select g.first_name, g.last_name, g.email, g.phone, g.lang,
       nullif(coalesce((g.trip->>'adults')::int, 0) + coalesce(jsonb_array_length(g.trip->'childAges'), 0), 0),
       case when g.sailing->>'start' is not null then (g.sailing->>'start') || ' to ' || coalesce(g.sailing->>'end', '') end,
       g.ship_name, g.ship_line, 'cruise-genie', 'genie', g.id::text,
       case when g.status = 'finished' then 'new' else g.status end,
       coalesce(g.finished_at, g.created_at)
  from public.genie_sessions g
 where g.status <> 'started'
   and not exists (select 1 from public.prospects p where p.source = 'genie' and p.source_ref = g.id::text);
