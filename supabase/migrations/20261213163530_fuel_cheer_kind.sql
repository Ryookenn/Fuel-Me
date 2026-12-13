-- Encouragements entre les deux membres (kind « cheer »).
alter table public.fuel_items drop constraint fuel_items_kind_check;
alter table public.fuel_items add constraint fuel_items_kind_check check (kind = any (array['profile','stock','food','recipe','favorite','meal','portion','shopping','scoreday','cheer']));
