-- Esquema de "Mis Horas" (ya aplicado en el proyecto Supabase mis-horas).
create table public.shifts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  day date not null,
  start_time time not null,
  end_time time not null,
  cat text not null default 'trabajo' check (cat in ('trabajo','reemplazo')),
  note text,
  created_at timestamptz not null default now()
);
create index shifts_user_day on public.shifts(user_id, day);

create table public.rates (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  ym text not null check (ym ~ '^\d{4}-\d{2}$'),
  rate numeric not null default 0 check (rate >= 0),
  primary key (user_id, ym)
);

alter table public.shifts enable row level security;
alter table public.rates enable row level security;
create policy "propios turnos" on public.shifts for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "propios valores" on public.rates for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.shifts, public.rates from anon;
grant select, insert, update, delete on public.shifts, public.rates to authenticated;

-- Categoría personal (no suma horas ni plata)
alter table public.shifts drop constraint if exists shifts_cat_check;
alter table public.shifts add constraint shifts_cat_check check (cat in ('trabajo','reemplazo','personal'));

-- Categorías editables por la usuaria (nombre, color y si se cobra)
alter table public.shifts drop constraint if exists shifts_cat_check;
alter table public.shifts add constraint shifts_cat_check check (cat ~ '^[a-z0-9_]{1,40}$');
create table if not exists public.categories (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  key text not null check (key ~ '^[a-z0-9_]{1,40}$'),
  name text not null check (char_length(name) between 1 and 30),
  color text not null check (color ~ '^[a-z]{1,12}$'),
  paid boolean not null default false,
  sort int not null default 0,
  primary key (user_id, key)
);
alter table public.categories enable row level security;
create policy "propias categorias" on public.categories for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.categories from anon;
grant select, insert, update, delete on public.categories to authenticated;
