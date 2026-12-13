-- Rappels de validation des repas par notification push.

-- Abonnements push : un par appareil, visibles uniquement par leur propriétaire.
create table public.fuel_push_subscriptions (
  endpoint text primary key check (endpoint like 'https://%' and length(endpoint) < 1000),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  space_id uuid not null references public.fuel_spaces(id) on delete cascade,
  p256dh text not null check (length(p256dh) < 200),
  auth text not null check (length(auth) < 100),
  tz text not null default 'Europe/Paris' check (length(tz) < 64),
  slots text[] not null default '{breakfast,lunch,snack,dinner}' check (slots <@ array['breakfast','lunch','snack','dinner']),
  sent jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.fuel_push_subscriptions enable row level security;
revoke all on public.fuel_push_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.fuel_push_subscriptions to authenticated;
create policy fuel_push_own on public.fuel_push_subscriptions for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and public.fuel_member(space_id::text));

-- Clés VAPID, créées par la fonction fuel-reminders elle-même. Aucun accès client.
create table public.fuel_push_keys (
  id smallint primary key default 1 check (id = 1),
  public_key text not null,
  private_key text not null
);
alter table public.fuel_push_keys enable row level security;
revoke all on public.fuel_push_keys from public, anon, authenticated;

-- Secret partagé entre la tâche planifiée et la fonction, généré et gardé dans le coffre.
select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'fuel_cron_secret',
  'Authentifie les appels de pg_cron vers la fonction fuel-reminders');

create function public.fuel_cron_secret_ok(p text) returns boolean
language sql stable security definer set search_path to ''
as $$ select exists(select 1 from vault.decrypted_secrets where name = 'fuel_cron_secret' and decrypted_secret = p); $$;
revoke execute on function public.fuel_cron_secret_ok(text) from public, anon, authenticated;
grant execute on function public.fuel_cron_secret_ok(text) to service_role;

-- Vérification toutes les 15 minutes.
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.schedule('fuel-reminders', '*/15 * * * *', $job$
  select net.http_post(
    url := 'https://oykkremkqwxysxcztjpi.supabase.co/functions/v1/fuel-reminders',
    headers := jsonb_build_object('content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'fuel_cron_secret')),
    body := '{"action":"run"}'::jsonb,
    timeout_milliseconds := 20000);
$job$);
