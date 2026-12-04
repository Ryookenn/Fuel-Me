create table public.fuel_stickers (space_id uuid not null, position smallint not null, webp text not null, primary key(space_id,position));
alter table public.fuel_stickers enable row level security;
revoke all on public.fuel_stickers from public, anon, authenticated;
grant select on public.fuel_stickers to authenticated;
create policy member_read on public.fuel_stickers for select to authenticated using (public.fuel_member(space_id::text));
