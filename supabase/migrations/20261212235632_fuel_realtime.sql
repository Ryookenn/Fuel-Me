-- Diffusion en temps réel des modifications (filtrées par les règles RLS existantes).
alter publication supabase_realtime add table public.fuel_items, public.fuel_members;
