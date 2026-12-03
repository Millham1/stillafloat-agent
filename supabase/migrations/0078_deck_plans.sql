-- 0078 — deck plan pictures for every ship (Mark, 2026-12-02: "create a table in the DB to hold all of the
-- images for all of the lines"). One row per ship per deck. The picture itself sits in the public storage
-- bucket `deck-plans`; the row says where it is, how big it is, where it came from, and whether the positions
-- in public.cabins (x across, y down, 0..1) are fractions of THIS picture, so a room can be ringed on it.
create table if not exists public.deck_plans (
  id            bigint generated always as identity primary key,
  ship_slug     text not null references public.cabin_ships(slug) on delete cascade,
  deck          int  not null,
  deck_label    text,
  image_path    text not null,              -- path inside the `deck-plans` bucket
  width_px      int  not null,
  height_px     int  not null,
  bytes         int,
  bow           text not null default 'top' check (bow in ('top','bottom','left','right','unknown')),
  maps_cabins   boolean not null default false,   -- true: cabins.x/y are fractions of this picture
  source        text not null,              -- e.g. 'operator_pdf', 'operator_image', 'licensed_feed'
  source_ref    text,                       -- file name or address the picture was cut from
  class_rep     text,                       -- set when the picture is a sister ship's (same class)
  checked       boolean not null default false,   -- a known cabin was found under its mapped position
  note          text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (ship_slug, deck)
);
create index if not exists deck_plans_ship_idx on public.deck_plans (ship_slug);
alter table public.deck_plans enable row level security;
-- the backend reads with the service key; no anon policy on the table. The pictures are public files.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('deck-plans', 'deck-plans', true, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
