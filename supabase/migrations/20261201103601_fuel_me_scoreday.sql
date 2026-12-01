alter table public.fuel_items
  drop constraint fuel_items_kind_check,
  add constraint fuel_items_kind_check check (
    kind in ('profile', 'stock', 'food', 'recipe', 'favorite', 'meal', 'portion', 'shopping', 'scoreday')
  );
