-- 0083: individual bookings (Mark 2026-12-09: "I need to be able to add individual bookings now. same process where I can
-- upload the confirmation, mark it as a sale or prospect and have all the info carried into the DB. I will need something
-- on the dashboard to review my bookings and be able to send the documentation to the client, with choices of which
-- documents to send").
--
-- No new table. An individual booking is already a booking file (groups.booking_kind = 'individual', 0043) with one cabin.
--   Sale or prospect: the one cabin's status says it (booked = a sale; offered = a prospect holding a quote). The person's
--   lead (prospects, 0082) follows: booked or quoted.
--   The choice of documents: the traveler link columns already live on group_travelers (0044, 0052), so the new ones go there:
--     packet_keys      the documents Mark chose for this traveler to sign on their private link, in packet order
--                      ('insurance' = the one insurance document the traveler's choice calls for). null = the standard packet.
--     docs_token_hash  the private link to the booking's filed PDFs (the cruise line's confirmation) that Mark chose to send
--     docs_sent_at     when that link last went out
--     docs_shared      which group_documents rows that link opens (only those Mark ticked)
alter table public.group_travelers
  add column if not exists packet_keys text[],
  add column if not exists docs_token_hash text,
  add column if not exists docs_sent_at timestamptz,
  add column if not exists docs_shared uuid[];

create unique index if not exists group_travelers_docs_token_idx on public.group_travelers (docs_token_hash) where docs_token_hash is not null;
