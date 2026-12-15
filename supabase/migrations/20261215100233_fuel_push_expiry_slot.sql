-- Rappel quotidien des aliments à finir (créneau « expiry », 10 h).
alter table public.fuel_push_subscriptions drop constraint fuel_push_subscriptions_slots_check;
alter table public.fuel_push_subscriptions add constraint fuel_push_subscriptions_slots_check check (slots <@ array['breakfast','lunch','snack','dinner','expiry']);
