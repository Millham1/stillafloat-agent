-- 0080 — example pictures of each room type (Mark, 2026-12-03: "the exemplars are in my downloads. you need to
-- create a table to hold them"). One row per room type, or per room type per cruise line when a line gets its
-- own picture later (line_code null = the example used for every line). The picture itself sits in the public
-- storage bucket `room-types`; the row says which room type it shows, where the file is, how big it is, and
-- where it came from. Read by the Cruise Genie "What's a balcony cabin?" pop-ups.
create table if not exists public.room_type_pictures (
  id          bigint generated always as identity primary key,
  room_type   text not null check (room_type in
                ('inside','oceanview','balcony','suite','studio','penthouse','infinite_veranda')),
  line_code   text,                       -- null: the example for every line
  image_path  text not null,              -- path inside the `room-types` bucket
  width_px    int  not null,
  height_px   int  not null,
  bytes       int,
  alt_text    text not null,              -- what the picture shows, for screen readers
  source      text not null,              -- who supplied it and from where, in plain words
  source_ref  text,                       -- original file name or address
  credit      text,                       -- shown under the picture when the owner requires a credit
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists room_type_pictures_one_per_type
  on public.room_type_pictures (room_type, coalesce(line_code, ''));
alter table public.room_type_pictures enable row level security;
-- the backend reads with the service key; no anon policy on the table. The pictures are public files.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('room-types', 'room-types', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
