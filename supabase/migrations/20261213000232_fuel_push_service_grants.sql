-- La fonction fuel-reminders (rôle service_role) lit les abonnements et les repas, et gère ses clés.
grant select, insert, update on public.fuel_push_keys to service_role;
grant select, update, delete on public.fuel_push_subscriptions to service_role;
grant select on public.fuel_items to service_role;
