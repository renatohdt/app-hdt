import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import { logError, logWarn } from "@/lib/server-logger";

// =============================================
// Página "Assinantes" do admin — junta todas as fontes de assinatura paga:
//   • Stripe (cartão, assinatura recorrente)  → tabela subscriptions
//   • PIX anual (pagamento único de 12 meses)  → subscriptions (payment_method = 'pix')
//                                                + premium_pix_payments
//   • App Store / Google Play (via RevenueCat) → store_subscriptions (histórico novo)
//                                                + users.apple_premium_expires_at (legado)
//   • Questionário de cancelamento             → cancellation_feedbacks
//
// Cortesias (indicação, embaixadores) NÃO entram na lista: não são pagantes.
// Aparecem só como um número no resumo.
// =============================================

export type SubscriberSource = "stripe" | "pix" | "app_store" | "play_store";

// active        = renovando normalmente
// cancelled     = desligou a renovação, mas ainda tem acesso até access_until
// billing_issue = cobrança falhou, ainda tentando
// expired       = sem acesso
// refunded      = reembolsado
export type SubscriberStatus = "active" | "cancelled" | "billing_issue" | "expired" | "refunded";

export type AdminSubscriber = {
  key: string;
  user_id: string;
  name: string | null;
  email: string | null;
  cpf_masked: string | null;
  cpf_full?: string | null; // só preenchido para o CSV (includeCpf)
  source: SubscriberSource;
  plan: "monthly" | "annual" | null;
  status: SubscriberStatus;
  started_at: string | null; // primeira compra
  last_charge_at: string | null; // última cobrança/renovação
  access_until: string | null; // até quando tem Premium
  next_charge_at: string | null; // próxima cobrança (só se renova)
  cancelled_at: string | null;
  cancel_reason: string | null; // motivo técnico da loja/Stripe (ex.: UNSUBSCRIBE)
  feedback_reason: string | null; // motivo escolhido no questionário
  feedback_comment: string | null;
  refunded_at: string | null;
  refunded_amount: number | null;
  total_paid: number | null; // bruto, antes das taxas
  monthly_value: number | null; // valor mensal equivalente (para MRR)
  currency: string;
  // Prazo de 7 dias do direito de arrependimento (CDC) — só faz sentido no site
  // (Stripe/PIX). Nas lojas, quem decide e paga reembolso é Apple/Google.
  refund_window_until: string | null;
  is_test: boolean; // compra de teste (sandbox) ou plano forçado pelo admin
  data_quality: "complete" | "partial"; // partial = assinatura de loja anterior ao histórico
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
};

export type AdminSubscribersSummary = {
  active_paying: number; // com acesso e pagante (ativo + cancelado com acesso + falha de cobrança)
  by_source: Record<SubscriberSource, number>;
  mrr: number; // receita recorrente mensal bruta (só quem vai renovar)
  new_this_month: number;
  cancelled_this_month: number;
  churn_rate: number | null; // cancelamentos no mês / base no início do mês
  refunds_this_month: number;
  billing_issues: number;
  courtesy_active: number; // Premium por cortesia (não pagante)
  generated_at: string;
  warnings: string[];
};

// Preços de referência para o MRR quando a cobrança real não está disponível.
// (Stripe: R$ 14,90/mês e R$ 118,80/ano. Lojas: R$ 19,90/mês.)
const FALLBACK_PRICES: Record<SubscriberSource, { monthly: number | null; annual: number | null }> = {
  stripe: { monthly: 14.9, annual: 118.8 },
  pix: { monthly: null, annual: 118.8 },
  app_store: { monthly: 19.9, annual: null },
  play_store: { monthly: 19.9, annual: null },
};

const DAY = 86_400_000;

function maskCpf(cpf?: string | null): string | null {
  const digits = (cpf ?? "").replace(/\D/g, "");
  if (digits.length !== 11 || /^0+$/.test(digits)) return null;
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

function isFuture(iso?: string | null) {
  return Boolean(iso && new Date(iso).getTime() > Date.now());
}

function addDays(iso: string | null, days: number) {
  return iso ? new Date(new Date(iso).getTime() + days * DAY).toISOString() : null;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function monthlyEquivalent(source: SubscriberSource, plan: AdminSubscriber["plan"], price: number | null) {
  const amount = price ?? (plan ? FALLBACK_PRICES[source][plan] : null);
  if (amount === null || !plan) return null;
  return round2(plan === "annual" ? amount / 12 : amount);
}

type SubscriptionRow = {
  id: string;
  user_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  plan: "monthly" | "annual";
  status: "active" | "canceled" | "past_due" | "unpaid" | "incomplete";
  current_period_start: string | null;
  current_period_end: string | null;
  canceled_at: string | null;
  cancel_at_period_end: boolean;
  customer_name: string | null;
  customer_cpf: string | null;
  customer_email: string | null;
  payment_method: "card" | "pix" | null;
  created_at: string;
};

type StoreRow = {
  id: string;
  user_id: string;
  store: "app_store" | "play_store" | "other";
  original_transaction_id: string;
  plan: "monthly" | "annual" | null;
  status: SubscriberStatus;
  sandbox: boolean;
  started_at: string | null;
  current_period_start: string | null;
  expires_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  refunded_at: string | null;
  last_price: number | null;
  currency: string | null;
  created_at: string;
};

type StoreEventRow = {
  original_transaction_id: string | null;
  store: string | null;
  type: string;
  price: number | null;
};

type LegacyStoreUser = {
  id: string;
  apple_premium_expires_at: string | null;
  store_premium_source: string | null;
  store_premium_sandbox: boolean | null;
};

type FeedbackRow = {
  user_id: string;
  reason: string | null;
  comment: string | null;
  source: string;
  cancelled_at: string | null;
  created_at: string;
};

type PixPaymentRow = {
  user_id: string;
  amount_cents: number;
  status: "paid" | "refunded";
  paid_at: string;
  refunded_at: string | null;
};

// Interface mínima do cliente Stripe que usamos (facilita trocar/mocar).
export type StripeLike = {
  invoices: {
    list: (params: { subscription: string; status: "paid"; limit: number }) => Promise<{
      data: { amount_paid: number; currency: string }[];
    }>;
  };
  refunds: {
    list: (params: { limit: number; created: { gte: number }; expand: string[] }) => Promise<{
      data: {
        amount: number;
        created: number;
        status: string | null;
        charge: string | { customer: string | { id: string } | null } | null;
      }[];
    }>;
  };
};

export async function buildAdminSubscribers(
  supabase: SupabaseClient,
  stripe: StripeLike | null,
  options: { includeCpf?: boolean } = {}
): Promise<{ subscribers: AdminSubscriber[]; summary: AdminSubscribersSummary }> {
  const warnings: string[] = [];
  const nowIso = new Date().toISOString();

  // ---------- 1) Leituras do banco (em paralelo) ----------
  const [subsRes, storeRes, storeEventsRes, legacyRes, feedbackRes, pixRes, courtesyRes] = await Promise.all([
    supabase
      .from("subscriptions")
      .select(
        "id, user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, plan, status, current_period_start, current_period_end, canceled_at, cancel_at_period_end, customer_name, customer_cpf, customer_email, payment_method, created_at"
      ),
    supabase
      .from("store_subscriptions")
      .select(
        "id, user_id, store, original_transaction_id, plan, status, sandbox, started_at, current_period_start, expires_at, cancelled_at, cancel_reason, refunded_at, last_price, currency, created_at"
      ),
    supabase
      .from("store_subscription_events")
      .select("original_transaction_id, store, type, price")
      .in("type", ["INITIAL_PURCHASE", "RENEWAL", "NON_RENEWING_PURCHASE", "CANCELLATION", "REFUND"]),
    supabase
      .from("users")
      .select("id, apple_premium_expires_at, store_premium_source, store_premium_sandbox")
      .not("store_premium_source", "is", null),
    supabase
      .from("cancellation_feedbacks")
      .select("user_id, reason, comment, source, cancelled_at, created_at")
      .order("created_at", { ascending: false }),
    supabase.from("premium_pix_payments").select("user_id, amount_cents, status, paid_at, refunded_at"),
    supabase.from("users").select("id", { count: "exact", head: true }).gt("referral_premium_until", nowIso),
  ]);

  if (subsRes.error) {
    logError("ADMIN SUBSCRIBERS", "subscriptions fetch failed", { error_message: subsRes.error.message });
    throw new Error("subscriptions");
  }
  // As tabelas da loja são novas: se ainda não existirem (produção antes da
  // migration), seguimos só com o legado e avisamos na tela.
  if (storeRes.error) {
    warnings.push("Histórico das lojas indisponível — mostrando só dados básicos de App Store/Google Play.");
    logWarn("ADMIN SUBSCRIBERS", "store_subscriptions fetch failed", { error_message: storeRes.error.message });
  }
  if (feedbackRes.error) warnings.push("Respostas do questionário de cancelamento indisponíveis.");
  if (pixRes.error) warnings.push("Pagamentos PIX indisponíveis.");

  const subs = (subsRes.data ?? []) as SubscriptionRow[];
  const storeRows = storeRes.error ? [] : ((storeRes.data ?? []) as StoreRow[]);
  const storeEvents = storeEventsRes.error ? [] : ((storeEventsRes.data ?? []) as StoreEventRow[]);
  const legacyUsers = (legacyRes.data ?? []) as LegacyStoreUser[];
  const feedbacks = feedbackRes.error ? [] : ((feedbackRes.data ?? []) as FeedbackRow[]);
  const pixPayments = pixRes.error ? [] : ((pixRes.data ?? []) as PixPaymentRow[]);

  // Última resposta do questionário por usuário + origem (já vem ordenado do mais recente).
  const feedbackByKey = new Map<string, FeedbackRow>();
  for (const fb of feedbacks) {
    const group = fb.source.startsWith("stripe") ? "stripe" : fb.source;
    const key = `${fb.user_id}:${group}`;
    if (!feedbackByKey.has(key)) feedbackByKey.set(key, fb);
  }
  const feedbackFor = (userId: string, source: SubscriberSource) =>
    feedbackByKey.get(`${userId}:${source === "pix" ? "stripe" : source}`) ?? null;

  // Total pago e reembolsos nas lojas, somando o histórico de eventos.
  const storeTotals = new Map<string, { paid: number; refunded: number }>();
  for (const ev of storeEvents) {
    if (!ev.original_transaction_id || typeof ev.price !== "number") continue;
    const key = `${ev.store}:${ev.original_transaction_id}`;
    const current = storeTotals.get(key) ?? { paid: 0, refunded: 0 };
    if (ev.price > 0) current.paid += ev.price;
    else if (ev.price < 0) current.refunded += -ev.price;
    storeTotals.set(key, current);
  }

  // ---------- 2) Stripe: total pago por assinatura e reembolsos recentes ----------
  const stripeTotals = new Map<string, number>();
  const stripeRefundsByCustomer = new Map<string, { amount: number; created: string }[]>();
  if (stripe) {
    const cardSubs = subs.filter(
      (s) => s.payment_method !== "pix" && s.stripe_subscription_id && !s.stripe_subscription_id.startsWith("sub_test")
    );
    const results = await Promise.allSettled(
      cardSubs.map(async (s) => {
        const invoices = await stripe.invoices.list({
          subscription: s.stripe_subscription_id as string,
          status: "paid",
          limit: 100,
        });
        const total = invoices.data.reduce((sum, inv) => sum + inv.amount_paid, 0) / 100;
        stripeTotals.set(s.stripe_subscription_id as string, round2(total));
      })
    );
    if (results.some((r) => r.status === "rejected")) {
      warnings.push("Não foi possível buscar o total pago de algumas assinaturas no Stripe.");
    }

    try {
      const since = Math.floor((Date.now() - 400 * DAY) / 1000);
      const refunds = await stripe.refunds.list({ limit: 100, created: { gte: since }, expand: ["data.charge"] });
      for (const refund of refunds.data) {
        if (refund.status && refund.status !== "succeeded") continue;
        const charge = typeof refund.charge === "object" ? refund.charge : null;
        const customer = charge?.customer;
        const customerId = typeof customer === "string" ? customer : customer?.id;
        if (!customerId) continue;
        const list = stripeRefundsByCustomer.get(customerId) ?? [];
        list.push({ amount: refund.amount / 100, created: new Date(refund.created * 1000).toISOString() });
        stripeRefundsByCustomer.set(customerId, list);
      }
    } catch (error) {
      warnings.push("Não foi possível buscar os reembolsos no Stripe.");
      logWarn("ADMIN SUBSCRIBERS", "Stripe refunds failed", { error: String(error) });
    }
  } else {
    warnings.push("Stripe indisponível — total pago e reembolsos do site não foram carregados.");
  }

  const subscribers: AdminSubscriber[] = [];

  // ---------- 3) Stripe (cartão) e PIX ----------
  for (const s of subs) {
    const isPix = s.payment_method === "pix" || !s.stripe_subscription_id;
    const source: SubscriberSource = isPix ? "pix" : "stripe";
    const isTest = Boolean(s.stripe_subscription_id?.startsWith("sub_test") || s.stripe_price_id?.startsWith("price_test"));
    const fb = feedbackFor(s.user_id, source);

    let status: SubscriberStatus;
    if (isPix) {
      status = isFuture(s.current_period_end) ? "active" : "expired";
    } else if (s.status === "active") {
      status = s.cancel_at_period_end ? "cancelled" : "active";
    } else if (s.status === "canceled") {
      status = "expired";
    } else {
      status = "billing_issue";
    }

    // Reembolsos: Stripe por cliente (depois do início desta assinatura); PIX pela tabela de pagamentos.
    let refundedAt: string | null = null;
    let refundedAmount: number | null = null;
    let totalPaid: number | null = null;
    if (isPix) {
      const payments = pixPayments.filter((p) => p.user_id === s.user_id);
      totalPaid = round2(payments.filter((p) => p.status === "paid").reduce((sum, p) => sum + p.amount_cents, 0) / 100);
      const refunded = payments.filter((p) => p.status === "refunded");
      if (refunded.length) {
        refundedAmount = round2(refunded.reduce((sum, p) => sum + p.amount_cents, 0) / 100);
        refundedAt = refunded.map((p) => p.refunded_at ?? p.paid_at).sort().at(-1) ?? null;
      }
    } else {
      totalPaid = s.stripe_subscription_id ? stripeTotals.get(s.stripe_subscription_id) ?? null : null;
      const refunds = (s.stripe_customer_id ? stripeRefundsByCustomer.get(s.stripe_customer_id) : undefined)?.filter(
        (r) => r.created >= s.created_at
      );
      if (refunds?.length) {
        refundedAmount = round2(refunds.reduce((sum, r) => sum + r.amount, 0));
        refundedAt = refunds.map((r) => r.created).sort().at(-1) ?? null;
      }
    }
    if (refundedAt && status !== "active") status = "refunded";

    const renews = !isPix && status === "active";
    subscribers.push({
      key: `sub:${s.id}`,
      user_id: s.user_id,
      name: s.customer_name,
      email: s.customer_email,
      cpf_masked: maskCpf(s.customer_cpf),
      ...(options.includeCpf ? { cpf_full: maskCpf(s.customer_cpf) ? s.customer_cpf : null } : {}),
      source,
      plan: isPix ? "annual" : s.plan,
      status,
      started_at: s.created_at,
      last_charge_at: s.current_period_start,
      access_until: s.current_period_end,
      next_charge_at: renews ? s.current_period_end : null,
      cancelled_at: s.canceled_at ?? fb?.cancelled_at ?? null,
      cancel_reason: null,
      feedback_reason: fb?.reason ?? null,
      feedback_comment: fb?.comment ?? null,
      refunded_at: refundedAt,
      refunded_amount: refundedAmount,
      total_paid: totalPaid,
      monthly_value: monthlyEquivalent(source, isPix ? "annual" : s.plan, null),
      currency: "BRL",
      refund_window_until: addDays(s.current_period_start ?? s.created_at, 7),
      is_test: isTest,
      data_quality: "complete",
      stripe_customer_id: s.stripe_customer_id,
      stripe_subscription_id: s.stripe_subscription_id,
    });
  }

  // ---------- 4) Lojas (histórico novo) ----------
  const usersWithStoreHistory = new Set<string>();
  for (const r of storeRows) {
    if (r.store === "other") continue;
    usersWithStoreHistory.add(r.user_id);
    const totals = storeTotals.get(`${r.store}:${r.original_transaction_id}`);
    const fb = feedbackFor(r.user_id, r.store);
    // Acesso já acabou mas o aviso de expiração ainda não chegou: mostramos como expirado.
    const status: SubscriberStatus =
      r.status !== "refunded" && r.status !== "expired" && r.expires_at && !isFuture(r.expires_at) ? "expired" : r.status;
    subscribers.push({
      key: `store:${r.id}`,
      user_id: r.user_id,
      name: null,
      email: null,
      cpf_masked: null,
      source: r.store,
      plan: r.plan,
      status,
      started_at: r.started_at,
      last_charge_at: r.current_period_start,
      access_until: r.expires_at,
      next_charge_at: status === "active" ? r.expires_at : null,
      cancelled_at: r.cancelled_at ?? fb?.cancelled_at ?? null,
      cancel_reason: r.cancel_reason,
      feedback_reason: fb?.reason ?? null,
      feedback_comment: fb?.comment ?? null,
      refunded_at: r.refunded_at,
      refunded_amount: totals?.refunded ? round2(totals.refunded) : null,
      total_paid: totals ? round2(totals.paid) : null,
      monthly_value: monthlyEquivalent(r.store, r.plan, r.last_price),
      currency: r.currency ?? "BRL",
      refund_window_until: null,
      is_test: r.sandbox,
      data_quality: r.started_at ? "complete" : "partial",
      stripe_customer_id: null,
      stripe_subscription_id: null,
    });
  }

  // ---------- 5) Lojas (legado: só sabemos a expiração) ----------
  for (const u of legacyUsers) {
    if (usersWithStoreHistory.has(u.id)) continue;
    const source = u.store_premium_source === "play_store" ? "play_store" : u.store_premium_source === "app_store" ? "app_store" : null;
    if (!source) continue;
    const fb = feedbackFor(u.id, source);
    const active = isFuture(u.apple_premium_expires_at);
    const cancelledAt = fb?.cancelled_at ?? null;
    subscribers.push({
      key: `legacy:${u.id}`,
      user_id: u.id,
      name: null,
      email: null,
      cpf_masked: null,
      source,
      plan: null,
      status: active ? (cancelledAt ? "cancelled" : "active") : "expired",
      started_at: null,
      last_charge_at: null,
      access_until: u.apple_premium_expires_at,
      next_charge_at: active && !cancelledAt ? u.apple_premium_expires_at : null,
      cancelled_at: cancelledAt,
      cancel_reason: null,
      feedback_reason: fb?.reason ?? null,
      feedback_comment: fb?.comment ?? null,
      refunded_at: null,
      refunded_amount: null,
      total_paid: null,
      monthly_value: active && !cancelledAt ? FALLBACK_PRICES[source].monthly : null,
      currency: "BRL",
      refund_window_until: null,
      is_test: Boolean(u.store_premium_sandbox),
      data_quality: "partial",
      stripe_customer_id: null,
      stripe_subscription_id: null,
    });
  }

  // ---------- 6) Nome e e-mail (public.users + auth.users) ----------
  const userIds = Array.from(new Set(subscribers.map((s) => s.user_id)));
  if (userIds.length) {
    const { data: users } = await supabase.from("users").select("id, name").in("id", userIds);
    const names = new Map((users ?? []).map((u: { id: string; name: string | null }) => [u.id, u.name]));
    const emails = new Map<string, string | null>();
    await Promise.all(
      userIds.map(async (id) => {
        const { data, error } = await supabase.auth.admin.getUserById(id);
        emails.set(id, error ? null : data?.user?.email ?? null);
      })
    );
    for (const s of subscribers) {
      s.name = names.get(s.user_id) || s.name;
      s.email = emails.get(s.user_id) || s.email;
    }
  }

  // ---------- 7) Resumo ----------
  const real = subscribers.filter((s) => !s.is_test);
  const hasAccess = (s: AdminSubscriber) =>
    (s.status === "active" || s.status === "cancelled" || s.status === "billing_issue") && isFuture(s.access_until);
  const paying = real.filter(hasAccess);
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  const monthStartIso = monthStart.toISOString();

  const newThisMonth = real.filter((s) => s.started_at && s.started_at >= monthStartIso).length;
  const cancelledThisMonth = real.filter((s) => s.cancelled_at && s.cancelled_at >= monthStartIso).length;
  const baseAtMonthStart = real.filter(
    (s) => s.started_at && s.started_at < monthStartIso && (!s.access_until || s.access_until >= monthStartIso)
  ).length + real.filter((s) => !s.started_at && hasAccess(s)).length;

  const bySource: Record<SubscriberSource, number> = { stripe: 0, pix: 0, app_store: 0, play_store: 0 };
  for (const s of paying) bySource[s.source] += 1;

  const summary: AdminSubscribersSummary = {
    active_paying: paying.length,
    by_source: bySource,
    mrr: round2(paying.filter((s) => s.status === "active").reduce((sum, s) => sum + (s.monthly_value ?? 0), 0)),
    new_this_month: newThisMonth,
    cancelled_this_month: cancelledThisMonth,
    // Base = quem já assinava no início do mês + quem entrou no mês (assim quem
    // assinou e cancelou no mesmo mês não infla a taxa).
    churn_rate:
      baseAtMonthStart + newThisMonth > 0
        ? round2((cancelledThisMonth / (baseAtMonthStart + newThisMonth)) * 100)
        : null,
    refunds_this_month: real.filter((s) => s.refunded_at && s.refunded_at >= monthStartIso).length,
    billing_issues: paying.filter((s) => s.status === "billing_issue").length,
    courtesy_active: courtesyRes.count ?? 0,
    generated_at: nowIso,
    warnings,
  };

  // Ordem padrão: quem precisa de atenção primeiro, depois os mais recentes.
  const order: Record<SubscriberStatus, number> = { billing_issue: 0, cancelled: 1, active: 2, refunded: 3, expired: 4 };
  subscribers.sort(
    (a, b) => order[a.status] - order[b.status] || (b.started_at ?? "").localeCompare(a.started_at ?? "")
  );

  return { subscribers, summary };
}
