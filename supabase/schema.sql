-- Fuel me — schéma de référence de la base Supabase (état au 12 décembre 2026).
-- Ce fichier documente la base telle qu'elle existe : il permet de la recréer de zéro
-- dans un nouveau projet (SQL Editor), avant d'appliquer les migrations postérieures.
-- Il n'est pas exécuté automatiquement. Les migrations de supabase/migrations restent la source des évolutions.

-- Espaces partagés et membres -------------------------------------------------
create table if not exists public.fuel_spaces (
  id uuid primary key,
  name text
);

create table if not exists public.fuel_members (
  space_id uuid not null references public.fuel_spaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text,
  primary key (space_id, user_id)
);

-- Toutes les données de l'app : une ligne par (espace, type, clé), contenu en JSON.
create table if not exists public.fuel_items (
  space_id uuid not null references public.fuel_spaces(id) on delete cascade,
  kind text not null check (kind in ('profile','stock','food','recipe','favorite','meal','portion','shopping','scoreday','cheer')),
  key text not null check (length(key) between 1 and 200),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  rev integer not null default 1 check (rev > 0),
  primary key (space_id, kind, key)
);

create table if not exists public.fuel_stickers (
  space_id uuid not null,
  position smallint not null,
  webp text not null,
  primary key (space_id, position)
);

-- Appartenance à un espace (utilisée par toutes les règles RLS).
create or replace function public.fuel_member(s text) returns boolean
language sql stable security definer set search_path to ''
as $$ select exists(select 1 from public.fuel_members m where m.space_id::text=s and m.user_id=auth.uid()); $$;

-- Écriture groupée avec contrôle de révision (pas d'écrasement silencieux entre appareils).
create or replace function public.fuel_commit_items(p_space uuid, p_changes jsonb)
returns setof public.fuel_items language plpgsql set search_path to '' as $$
declare change jsonb; current_row public.fuel_items; expected integer;
begin
 if not public.fuel_member(p_space::text) then raise exception 'Accès refusé'; end if;
 if jsonb_typeof(p_changes) <> 'array' or jsonb_array_length(p_changes)>200 then raise exception 'Lot invalide'; end if;
 for change in select value from jsonb_array_elements(p_changes) order by value->>'kind',value->>'key' loop
  expected := (change->>'expectedRev')::integer;
  select * into current_row from public.fuel_items where space_id=p_space and kind=change->>'kind' and key=change->>'key' for update;
  if found then
   -- Une réponse réseau perdue peut être retentée sans doublon ni écrasement.
   if current_row.payload=change->'payload' and (expected is null or current_row.rev=expected+1) then return next current_row; continue; end if;
   if expected is null or current_row.rev<>expected then raise exception 'Modification concurrente : actualise puis réessaie.'; end if;
   update public.fuel_items set payload=change->'payload',rev=rev+1 where space_id=p_space and kind=change->>'kind' and key=change->>'key' returning * into current_row;
  else
   if expected is not null then raise exception 'Donnée supprimée sur un autre appareil : actualise.'; end if;
   insert into public.fuel_items(space_id,kind,key,payload) values(p_space,change->>'kind',change->>'key',change->'payload') returning * into current_row;
  end if;
  return next current_row;
 end loop;
end $$;

-- Sécurité : chaque table n'est visible que des membres de l'espace -------------
alter table public.fuel_spaces enable row level security;
alter table public.fuel_members enable row level security;
alter table public.fuel_items enable row level security;
alter table public.fuel_stickers enable row level security;

revoke all on public.fuel_spaces, public.fuel_members, public.fuel_items, public.fuel_stickers from public, anon, authenticated;
grant select on public.fuel_spaces, public.fuel_members, public.fuel_stickers to authenticated;
grant select, insert, update, delete on public.fuel_items to authenticated;

create policy fuel_space_read on public.fuel_spaces for select to authenticated using (public.fuel_member(id::text));
create policy fuel_member_read on public.fuel_members for select to authenticated using (public.fuel_member(space_id::text));
create policy fuel_item_access on public.fuel_items for all to authenticated using (public.fuel_member(space_id::text)) with check (public.fuel_member(space_id::text));
create policy member_read on public.fuel_stickers for select to authenticated using (public.fuel_member(space_id::text));

-- Photos privées : bucket « fuel-me-photos », un dossier par espace ----------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('fuel-me-photos', 'fuel-me-photos', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

create policy fuel_photo_read on storage.objects for select to authenticated
  using (bucket_id = 'fuel-me-photos' and public.fuel_member((storage.foldername(name))[1]));
create policy fuel_photo_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'fuel-me-photos' and public.fuel_member((storage.foldername(name))[1]));
create policy fuel_photo_delete on storage.objects for delete to authenticated
  using (bucket_id = 'fuel-me-photos' and public.fuel_member((storage.foldername(name))[1]));
create policy fuel_photo_guard_anon on storage.objects for all to anon
  using (bucket_id <> 'fuel-me-photos') with check (bucket_id <> 'fuel-me-photos');
create policy fuel_photo_guard_authenticated on storage.objects for all to authenticated
  using (bucket_id <> 'fuel-me-photos' or public.fuel_member((storage.foldername(name))[1]))
  with check (bucket_id <> 'fuel-me-photos' or public.fuel_member((storage.foldername(name))[1]));

-- Temps réel (migration 20261212235632) -----------------------------------------
alter publication supabase_realtime add table public.fuel_items, public.fuel_members;

-- Création de l'espace et des deux comptes (à adapter) ----------------------------
-- insert into public.fuel_spaces(id, name) values ('11111111-1111-4111-8111-111111111111', 'Fuel me');
-- insert into public.fuel_members(space_id, user_id, display_name)
--   select '11111111-1111-4111-8111-111111111111', id, 'Prénom' from auth.users where email = 'email@exemple.fr';

-- Rappels push (migrations 20261213000053 et 20261213000232) : voir supabase/migrations.
-- Tables fuel_push_subscriptions et fuel_push_keys, secret « fuel_cron_secret » dans le coffre,
-- tâche pg_cron « fuel-reminders » toutes les 15 min, fonction Edge supabase/functions/fuel-reminders.
