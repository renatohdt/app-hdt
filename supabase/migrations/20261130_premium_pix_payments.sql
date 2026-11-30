-- =============================================
-- Premium Anual via PIX (pagamento único, 365 dias)
-- Hora do Treino — novembro de 2026
--
-- O PIX anual não é uma assinatura do Stripe: é um pagamento único que libera
-- 365 dias de Premium. O acesso fica na tabela `subscriptions` (uma linha por
-- usuário, com stripe_subscription_id = null e payment_method = 'pix'); renovar
-- soma +365 dias ao current_period_end. O vencimento é checado pelo app
-- (lib/subscription.ts).
--
-- Esta tabela registra CADA pagamento PIX:
--  - impede que o mesmo pagamento libere o Premium duas vezes quando o Stripe
--    reenviar o aviso (índice único no checkout_session_id);
--  - guarda nome/CPF de cada pagamento para a Nota Fiscal;
--  - permite marcar reembolsos.
-- Não altera nenhuma tabela existente.
-- =============================================

create table if not exists public.premium_pix_payments (
  id                          uuid        primary key default gen_random_uuid(),
  user_id                     uuid        not null references public.users(id) on delete cascade,
  stripe_checkout_session_id  text        not null unique,
  stripe_payment_intent_id    text,
  stripe_customer_id          text,
  amount_cents                integer     not null,
  days_granted                integer     not null default 365,
  status                      text        not null default 'paid' check (status in ('paid', 'refunded')),
  customer_name               text,
  customer_cpf                text,
  customer_email              text,
  paid_at                     timestamptz not null default now(),
  refunded_at                 timestamptz,
  created_at                  timestamptz not null default now()
);

create index if not exists premium_pix_payments_user_idx
  on public.premium_pix_payments(user_id, paid_at desc);

create index if not exists premium_pix_payments_payment_intent_idx
  on public.premium_pix_payments(stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;

-- Só o servidor (service role) lê e grava. Sem policies = nenhum acesso pelo app.
alter table public.premium_pix_payments enable row level security;
