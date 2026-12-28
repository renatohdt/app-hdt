-- Fase 2.2 da consultoria (dez/2026): aluno no app
--
-- coaching_clients = quem é (ou foi) aluno da consultoria, até quando vale o
-- PLANO pago e qual treino está liberado. A data do treino fica em programs:
-- treino vencido continua visível até o Renato trocar; plano vencido encerra.
--
-- Separada de program_entitlements de propósito: entitlement ativo conta como
-- Premium no app, e aluno da consultoria NÃO é Premium.

create table if not exists public.coaching_clients (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  application_id uuid references public.coaching_applications(id) on delete set null,
  program_id uuid references public.programs(id) on delete set null,
  status text not null default 'active',
  starts_on date not null,
  ends_on date not null,
  -- Aluno que também é Premium pode alternar: 'coaching' (Renato) ou 'app'.
  view_source text not null default 'coaching',
  -- Quando o aluno fechou o aviso de fim da consultoria.
  end_notice_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint coaching_clients_status_check check (status in ('active', 'ended')),
  constraint coaching_clients_view_check check (view_source in ('coaching', 'app')),
  constraint coaching_clients_dates_check check (ends_on >= starts_on)
);

-- Um plano ativo por pessoa.
create unique index if not exists coaching_clients_one_active_idx
  on public.coaching_clients (user_id) where status = 'active';
create index if not exists coaching_clients_user_idx
  on public.coaching_clients (user_id, created_at desc);
create index if not exists coaching_clients_application_idx
  on public.coaching_clients (application_id) where application_id is not null;
create index if not exists coaching_clients_program_idx
  on public.coaching_clients (program_id) where program_id is not null;

-- Só o servidor lê e grava (RLS ligada, sem policies).
alter table public.coaching_clients enable row level security;

-- Correção da migration 20261222: a trava contra sessão repetida não incluía o
-- usuário. Com o mesmo Programa vendido para duas pessoas, a segunda não
-- conseguiria registrar o treino. Consultoria não é afetada (treino individual).
create unique index if not exists workout_session_logs_unique_user_program_session_idx
  on public.workout_session_logs (user_id, program_id, plan_cycle_id, session_number)
  where program_id is not null and plan_cycle_id is not null;
drop index if exists public.workout_session_logs_unique_program_cycle_session_idx;
