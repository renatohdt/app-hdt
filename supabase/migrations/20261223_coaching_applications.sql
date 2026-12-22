-- Fase 1 da consultoria (dez/2026): captação de leads (CRM)
--
-- coaching_applications: cada aplicação para a consultoria, vinda do app
--   (usuário logado) ou da página pública /consultoria (sem conta).
-- coaching_settings: linha única com "inscrições abertas".
--
-- Segurança: RLS ligada e SEM policies → só o servidor (service role) lê e
-- grava. O formulário envia para /api/coaching/apply e o admin lê por
-- /api/admin/coaching.

create table if not exists public.coaching_applications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id) on delete set null,
  source text not null default 'app' check (source in ('app', 'site')),
  name text not null check (btrim(name) <> ''),
  email text,
  whatsapp text not null check (btrim(whatsapp) <> ''),
  best_contact_time text,
  answers jsonb not null default '{}'::jsonb,
  score integer not null default 0,
  temperature text not null default 'frio' check (temperature in ('quente', 'morno', 'frio')),
  status text not null default 'nova'
    check (status in ('nova', 'em_conversa', 'aprovada', 'aluno', 'perdida')),
  lost_reason text,
  admin_notes text,
  contact_consent boolean not null default false,
  contacted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists coaching_applications_status_created_idx
  on public.coaching_applications (status, created_at desc);
create index if not exists coaching_applications_user_idx
  on public.coaching_applications (user_id)
  where user_id is not null;

alter table public.coaching_applications enable row level security;

create table if not exists public.coaching_settings (
  id boolean primary key default true check (id),
  applications_open boolean not null default true,
  updated_at timestamptz not null default now()
);

insert into public.coaching_settings (id, applications_open)
values (true, true)
on conflict (id) do nothing;

alter table public.coaching_settings enable row level security;
