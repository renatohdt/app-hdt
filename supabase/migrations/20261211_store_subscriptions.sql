-- =============================================
-- Histórico das assinaturas das lojas (App Store e Google Play)
-- Hora do Treino — dezembro de 2026
--
-- Por quê: o webhook do RevenueCat só guardava em `users.apple_premium_expires_at`
-- a data em que o Premium expira. Faltava saber QUANDO a pessoa assinou, QUAL plano,
-- QUANDO cancelou e se houve REEMBOLSO — informações que a página
-- "Assinantes" do admin precisa.
--
-- Esta migration NÃO altera nenhuma tabela existente e NÃO muda quem é Premium
-- (isso continua sendo só `users.apple_premium_expires_at` no futuro).
--
-- Duas tabelas:
--  1) store_subscription_events → cada aviso recebido do RevenueCat (compra,
--     renovação, cancelamento, reembolso...). O `event_id` é único, então se o
--     RevenueCat reenviar o mesmo aviso ele não é contado duas vezes.
--  2) store_subscriptions → uma linha por assinatura (a "ficha" do assinante),
--     sempre atualizada com o último estado. É o que o admin lista.
-- =============================================

-- ---------- 1) Eventos (histórico bruto) ----------
create table if not exists public.store_subscription_events (
  id                       uuid        primary key default gen_random_uuid(),
  event_id                 text        not null unique,          -- id do evento no RevenueCat
  user_id                  uuid        not null references public.users(id) on delete cascade,
  type                     text        not null,                 -- INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, REFUND...
  store                    text,                                 -- app_store | play_store
  original_transaction_id  text,                                 -- identifica a assinatura (igual em todas as renovações)
  product_id               text,
  period_type              text,                                 -- NORMAL | TRIAL | INTRO
  sandbox                  boolean     not null default false,   -- true = compra de teste
  price                    numeric(10,2),                        -- valor da cobrança na moeda da compra
  currency                 text,
  cancel_reason            text,
  event_at                 timestamptz not null,                 -- quando o evento aconteceu na loja
  expires_at               timestamptz,
  received_at              timestamptz not null default now()
);

create index if not exists store_subscription_events_user_idx
  on public.store_subscription_events (user_id, event_at desc);

create index if not exists store_subscription_events_original_tx_idx
  on public.store_subscription_events (store, original_transaction_id);

-- ---------- 2) Assinaturas (estado atual) ----------
create table if not exists public.store_subscriptions (
  id                       uuid        primary key default gen_random_uuid(),
  user_id                  uuid        not null references public.users(id) on delete cascade,
  store                    text        not null check (store in ('app_store', 'play_store', 'other')),
  original_transaction_id  text        not null,
  product_id               text,
  plan                     text        check (plan is null or plan in ('monthly', 'annual')),

  -- active         = renovando normalmente
  -- cancelled      = desligou a renovação, mas ainda tem acesso até expires_at
  -- billing_issue  = cobrança falhou, loja ainda tentando
  -- expired        = acabou o acesso
  -- refunded       = reembolsado pela loja
  status                   text        not null default 'active'
                                       check (status in ('active', 'cancelled', 'billing_issue', 'expired', 'refunded')),

  sandbox                  boolean     not null default false,

  started_at               timestamptz,                          -- primeira compra
  current_period_start     timestamptz,                          -- última cobrança/renovação
  expires_at               timestamptz,                          -- fim do acesso atual
  cancelled_at             timestamptz,                          -- quando desligou a renovação
  cancel_reason            text,
  refunded_at              timestamptz,
  expired_at               timestamptz,

  last_price               numeric(10,2),
  currency                 text,
  last_event_type          text,
  last_event_at            timestamptz,

  -- 'webhook' = criada pelos avisos do RevenueCat; 'backfill' = importada do histórico
  origin                   text        not null default 'webhook' check (origin in ('webhook', 'backfill')),

  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),

  constraint store_subscriptions_store_tx_key unique (store, original_transaction_id)
);

create index if not exists store_subscriptions_user_idx
  on public.store_subscriptions (user_id);

create index if not exists store_subscriptions_status_idx
  on public.store_subscriptions (status);

-- Atualiza updated_at sozinho (função já existe, criada na migration de subscriptions)
drop trigger if exists store_subscriptions_set_updated_at on public.store_subscriptions;
create trigger store_subscriptions_set_updated_at
  before update on public.store_subscriptions
  for each row
  execute function public.set_updated_at();

-- ---------- Segurança ----------
-- Só o servidor (service role: webhook e admin) lê e grava.
-- Sem policies = nenhum acesso pelo app/usuário.
alter table public.store_subscription_events enable row level security;
alter table public.store_subscriptions       enable row level security;
