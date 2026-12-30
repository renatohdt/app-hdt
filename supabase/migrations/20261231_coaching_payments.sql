-- Consultoria (dez/2026): pagamentos pelo Stripe
--
-- Uma linha por cobrança criada pelo Renato no admin (link de pagamento):
--   upfront      = à vista, no PIX ou cartão
--   installments = 3 cobranças mensais no cartão, que param sozinhas
-- Fica separada de subscriptions de propósito: pagar a consultoria NÃO dá Premium.

create table if not exists public.coaching_payments (
  id uuid primary key default gen_random_uuid(),
  application_id uuid references public.coaching_applications(id) on delete set null,
  -- Plano que este pagamento liberou. null = pagou e ainda não foi usado.
  client_id uuid references public.coaching_clients(id) on delete set null,
  plan text not null check (plan in ('upfront', 'installments')),
  charge_cents integer not null check (charge_cents > 0),
  installments_total smallint not null check (installments_total between 1 and 12),
  installments_paid smallint not null default 0,
  -- pending: link enviado; active: 3x em andamento; paid: tudo pago;
  -- past_due: cobrança falhou; canceled: parou antes do fim; void: link cancelado.
  status text not null default 'pending'
    check (status in ('pending', 'active', 'past_due', 'paid', 'canceled', 'refunded', 'void')),
  -- O próprio Renato parou as cobranças: não precisa avisar.
  stopped_by_admin boolean not null default false,
  stripe_payment_link_id text unique,
  payment_url text,
  stripe_customer_id text,
  stripe_subscription_id text unique,
  customer_name text,
  customer_cpf text,
  customer_email text,
  paid_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists coaching_payments_application_idx
  on public.coaching_payments (application_id, created_at desc);
create index if not exists coaching_payments_client_idx
  on public.coaching_payments (client_id) where client_id is not null;
create index if not exists coaching_payments_customer_idx
  on public.coaching_payments (stripe_customer_id) where stripe_customer_id is not null;

-- Só o servidor lê e grava (RLS ligada, sem policies).
alter table public.coaching_payments enable row level security;
