import { NextRequest, NextResponse } from "next/server";
import { stripe } from "@/lib/stripe";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { createClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { notifyAccountEvent } from "@/lib/notify-user";
import { pagamentoFalhouText } from "@/lib/notification-copy";
import { queuePremiumCanceledEmail, queuePremiumWelcomeEmail } from "@/lib/strategic-emails";
import { PIX_ANNUAL_DAYS } from "@/lib/premium-pricing";
import { handleCoachingStripeEvent } from "@/lib/coaching-payments";

const DAY_MS = 24 * 60 * 60 * 1000;

// Erro que deve fazer o Stripe reenviar o evento (responde 500 em vez de 200).
// Usado quando a pessoa pagou e não conseguimos liberar o acesso.
class RetryableWebhookError extends Error {}

export const dynamic = "force-dynamic";

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    logError("STRIPE_WEBHOOK", "Variáveis de ambiente do Supabase ausentes", {
      has_url: Boolean(url),
      has_service_role_key: Boolean(key),
    });
    throw new Error("SUPABASE_SERVICE_ROLE_KEY ou NEXT_PUBLIC_SUPABASE_URL não configurados na Vercel.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Mapeia o status do Stripe para o status interno do app
function mapStripeStatus(stripeStatus: string): string {
  const map: Record<string, string> = {
    active: "active",
    past_due: "past_due",
    unpaid: "unpaid",
    canceled: "canceled",
    incomplete: "incomplete",
    incomplete_expired: "canceled",
    trialing: "active",
  };
  return map[stripeStatus] ?? "incomplete";
}

// Identifica o plano pelo price ID
function mapPlanFromPriceId(priceId: string): "monthly" | "annual" | null {
  if (priceId === process.env.STRIPE_PRICE_ID_MONTHLY) return "monthly";
  if (priceId === process.env.STRIPE_PRICE_ID_ANNUAL) return "annual";
  return null;
}

// ─── Handlers de cada evento ────────────────────────────────────────────────

// Compra de programa concluída → cria o entitlement (libera acesso + premium por N dias)
async function handleProgramCheckoutCompleted(session: Stripe.Checkout.Session) {
  const userId = session.metadata?.user_id;
  const programId = session.metadata?.program_id;

  logInfo("STRIPE_WEBHOOK", "handleProgramCheckoutCompleted iniciado", {
    session_id: session.id,
    has_user_id: Boolean(userId),
    has_program_id: Boolean(programId),
  });

  if (!userId || !programId) {
    logWarn("STRIPE_WEBHOOK", "checkout de programa sem metadata obrigatório", {
      session_id: session.id,
      metadata: session.metadata,
    });
    return;
  }

  // Nome e CPF coletados na página do Stripe (para Nota Fiscal futura)
  const customFields = session.custom_fields ?? [];
  const customerName = customFields.find((f) => f.key === "full_name")?.text?.value ?? null;
  const customerCpf = customFields.find((f) => f.key === "cpf")?.text?.value ?? null;

  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  const supabase = getServiceRoleClient();

  // Idempotência: se já criamos o entitlement para esta sessão, não duplica.
  const { data: existing } = await supabase
    .from("program_entitlements")
    .select("id")
    .eq("stripe_checkout_session_id", session.id)
    .maybeSingle();

  if (existing) {
    logInfo("STRIPE_WEBHOOK", "Entitlement de programa já existente (ignorado)", {
      session_id: session.id,
    });
    return;
  }

  // Busca a duração de acesso do programa para calcular a expiração.
  const { data: program, error: programError } = await supabase
    .from("programs")
    .select("access_days")
    .eq("id", programId)
    .maybeSingle();

  if (programError || !program) {
    logError("STRIPE_WEBHOOK", "Programa não encontrado ao criar entitlement", {
      program_id: programId,
      error: programError?.message,
    });
    return;
  }

  const accessDays =
    typeof program.access_days === "number" && program.access_days > 0 ? program.access_days : 90;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + accessDays * 24 * 60 * 60 * 1000);

  const { error } = await supabase.from("program_entitlements").insert({
    user_id: userId,
    program_id: programId,
    status: "active",
    purchased_at: now.toISOString(),
    expires_at: expiresAt.toISOString(),
    started_at: now.toISOString(),
    current_week: 1,
    stripe_checkout_session_id: session.id,
    stripe_payment_intent_id: paymentIntentId,
    billing_name: customerName,
    billing_cpf: customerCpf,
  });

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao criar entitlement do programa", {
      user_id: userId,
      program_id: programId,
      error: error.message,
    });
    return;
  }

  logInfo("STRIPE_WEBHOOK", "Entitlement de programa criado", {
    user_id: userId,
    program_id: programId,
    expires_at: expiresAt.toISOString(),
  });
}

// Checkout concluído → cria ou atualiza a assinatura no banco
async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  // Compra de programa (pagamento único) segue por outro caminho.
  if (session.metadata?.type === "program") {
    await handleProgramCheckoutCompleted(session);
    return;
  }

  // PIX anual (pagamento único). Se o PIX ainda não caiu, a liberação vem no
  // evento checkout.session.async_payment_succeeded.
  if (session.metadata?.type === "premium_pix") {
    if (session.payment_status === "paid") {
      await grantPixAnnualAccess(session);
    } else {
      logInfo("STRIPE_WEBHOOK", "PIX anual aguardando pagamento", {
        session_id: session.id,
        payment_status: session.payment_status,
      });
    }
    return;
  }

  const userId = session.metadata?.user_id;
  const plan = session.metadata?.plan as "monthly" | "annual" | undefined;

  logInfo("STRIPE_WEBHOOK", "handleCheckoutCompleted iniciado", {
    session_id: session.id,
    has_user_id: Boolean(userId),
    has_plan: Boolean(plan),
    has_subscription: Boolean(session.subscription),
    has_customer: Boolean(session.customer),
  });

  if (!userId || !plan) {
    logWarn("STRIPE_WEBHOOK", "checkout.session.completed sem metadata obrigatório", {
      session_id: session.id,
      metadata: session.metadata,
    });
    return;
  }

  // Lê nome e CPF dos custom_fields coletados diretamente na página do Stripe
  const customFields = session.custom_fields ?? [];
  const customerName = customFields.find((f) => f.key === "full_name")?.text?.value ?? null;
  const customerCpf = customFields.find((f) => f.key === "cpf")?.text?.value ?? null;

  const subscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id ?? null;

  const customerId =
    typeof session.customer === "string"
      ? session.customer
      : session.customer?.id ?? null;

  if (!subscriptionId || !customerId) {
    logWarn("STRIPE_WEBHOOK", "checkout.session.completed sem subscription/customer", {
      session_id: session.id,
    });
    return;
  }

  // Busca detalhes da assinatura para pegar o período e price_id
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const firstItem = subscription.items.data[0];
  const priceId = firstItem?.price.id ?? null;
  const periodStart = firstItem?.current_period_start ?? null;
  const periodEnd = firstItem?.current_period_end ?? null;

  const supabase = getServiceRoleClient();

  const subscriptionData = {
    user_id: userId,
    stripe_customer_id: customerId,
    stripe_subscription_id: subscriptionId,
    stripe_price_id: priceId,
    plan,
    status: mapStripeStatus(subscription.status),
    current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : null,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    cancel_at_period_end: subscription.cancel_at_period_end,
    customer_name: customerName,
    customer_cpf: customerCpf,
    customer_email: session.customer_email ?? null,
    payment_method: "card",
  };

  // Verifica se já existe registro para este stripe_subscription_id (idempotência)
  const { data: existing } = await supabase
    .from("subscriptions")
    .select("id")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle();

  const { error } = existing
    ? await supabase.from("subscriptions").update(subscriptionData).eq("stripe_subscription_id", subscriptionId)
    : await supabase.from("subscriptions").insert(subscriptionData);

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao salvar assinatura após checkout", {
      user_id: userId,
      error: error.message,
    });
    return;
  }

  logInfo("STRIPE_WEBHOOK", "Assinatura ativada com sucesso", { user_id: userId, plan, status: subscription.status });
  // Boas-vindas só com o pagamento confirmado (senão sai no invoice.payment_succeeded).
  if (subscription.status === "active" || subscription.status === "trialing") {
    queuePremiumWelcomeEmail(userId);
  }
}

// ─── PIX anual (pagamento único de 12 meses) ────────────────────────────────
// Libera 365 dias de Premium, ou soma +365 dias ao fim do período atual
// (renovação antecipada não perde nenhum dia). Idempotente: cada checkout é
// registrado uma única vez em premium_pix_payments.
async function grantPixAnnualAccess(session: Stripe.Checkout.Session) {
  const userId = session.metadata?.user_id;
  const customerId =
    typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;

  if (!userId || !customerId) {
    logWarn("STRIPE_WEBHOOK", "PIX anual sem user_id ou customer", { session_id: session.id });
    return;
  }

  const customFields = session.custom_fields ?? [];
  const customerName = customFields.find((f) => f.key === "full_name")?.text?.value ?? null;
  const customerCpf = customFields.find((f) => f.key === "cpf")?.text?.value ?? null;
  const customerEmail = session.customer_details?.email ?? session.customer_email ?? null;

  const supabase = getServiceRoleClient();

  // 1. Registra o pagamento. Se já existe, este evento é repetido: não faz nada.
  const { data: payment, error: paymentError } = await supabase
    .from("premium_pix_payments")
    .insert({
      user_id: userId,
      stripe_checkout_session_id: session.id,
      stripe_payment_intent_id: paymentIntentId,
      stripe_customer_id: customerId,
      amount_cents: session.amount_total ?? 0,
      days_granted: PIX_ANNUAL_DAYS,
      customer_name: customerName,
      customer_cpf: customerCpf,
      customer_email: customerEmail,
    })
    .select("id")
    .maybeSingle();

  if (paymentError?.code === "23505") {
    logInfo("STRIPE_WEBHOOK", "PIX anual já processado (ignorado)", { session_id: session.id });
    return;
  }
  if (paymentError || !payment) {
    logError("STRIPE_WEBHOOK", "Erro ao registrar pagamento PIX", { session_id: session.id, error: paymentError?.message });
    throw new RetryableWebhookError("Falha ao registrar pagamento PIX");
  }

  // 2. Libera ou estende o acesso na tabela de assinaturas.
  const { data: existing } = await supabase
    .from("subscriptions")
    .select("id, status, current_period_start, current_period_end")
    .eq("user_id", userId)
    .eq("payment_method", "pix")
    .is("stripe_subscription_id", null)
    .order("current_period_end", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  const now = Date.now();
  const currentEnd = existing?.current_period_end ? new Date(existing.current_period_end).getTime() : 0;
  const stillActive = existing && (existing.status === "active" || existing.status === "past_due") && currentEnd > now;
  const newEnd = new Date((stillActive ? currentEnd : now) + PIX_ANNUAL_DAYS * DAY_MS).toISOString();
  const periodStart = stillActive && existing?.current_period_start ? existing.current_period_start : new Date(now).toISOString();

  const accessData = {
    user_id: userId,
    stripe_customer_id: customerId,
    stripe_subscription_id: null,
    stripe_price_id: null,
    plan: "annual",
    status: "active",
    current_period_start: periodStart,
    current_period_end: newEnd,
    canceled_at: null,
    cancel_at_period_end: false,
    customer_name: customerName,
    customer_cpf: customerCpf,
    customer_email: customerEmail,
    payment_method: "pix",
  };

  const { error: accessError } = existing
    ? await supabase.from("subscriptions").update(accessData).eq("id", existing.id)
    : await supabase.from("subscriptions").insert(accessData);

  if (accessError) {
    logError("STRIPE_WEBHOOK", "Erro ao liberar Premium do PIX anual", { user_id: userId, error: accessError.message });
    // Desfaz o registro para o reenvio do Stripe conseguir processar de novo.
    await supabase.from("premium_pix_payments").delete().eq("id", payment.id);
    throw new RetryableWebhookError("Falha ao liberar Premium do PIX anual");
  }

  logInfo("STRIPE_WEBHOOK", "Premium liberado via PIX anual", {
    user_id: userId,
    renewal: Boolean(stillActive),
    access_until: newEnd,
  });
  queuePremiumWelcomeEmail(userId);
}

// Reembolso de um PIX anual: tira os dias daquele pagamento.
// Devolve true se o pagamento era um PIX anual.
async function refundPixAnnualAccess(paymentIntentId: string): Promise<boolean> {
  const supabase = getServiceRoleClient();

  const { data: payment } = await supabase
    .from("premium_pix_payments")
    .select("id, user_id, status, days_granted")
    .eq("stripe_payment_intent_id", paymentIntentId)
    .maybeSingle();

  if (!payment) return false;
  if (payment.status === "refunded") return true;

  await supabase
    .from("premium_pix_payments")
    .update({ status: "refunded", refunded_at: new Date().toISOString() })
    .eq("id", payment.id);

  const { data: access } = await supabase
    .from("subscriptions")
    .select("id, current_period_end")
    .eq("user_id", payment.user_id)
    .eq("payment_method", "pix")
    .is("stripe_subscription_id", null)
    .order("current_period_end", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();

  if (access?.current_period_end) {
    const newEnd = new Date(access.current_period_end).getTime() - (payment.days_granted ?? PIX_ANNUAL_DAYS) * DAY_MS;
    const ended = newEnd <= Date.now();
    await supabase
      .from("subscriptions")
      .update({
        current_period_end: new Date(newEnd).toISOString(),
        ...(ended ? { status: "canceled", canceled_at: new Date().toISOString() } : {}),
      })
      .eq("id", access.id);
  }

  logInfo("STRIPE_WEBHOOK", "PIX anual reembolsado", { user_id: payment.user_id, payment_intent_id: paymentIntentId });
  return true;
}

// Extrai o subscription ID da fatura (API 2026-03-25.dahlia — subscription ficou em parent)
function getSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const details = invoice.parent?.subscription_details;
  if (!details) return null;
  const sub = details.subscription;
  if (typeof sub === "string") return sub;
  if (sub && typeof sub === "object" && "id" in sub) return (sub as Stripe.Subscription).id;
  return null;
}

// Pagamento de fatura bem-sucedido → renova o período ou cria a assinatura se ainda não existir
async function handleInvoicePaymentSucceeded(invoice: Stripe.Invoice) {
  const subscriptionId = getSubscriptionIdFromInvoice(invoice);

  if (!subscriptionId) return;

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const userId = subscription.metadata?.user_id;

  if (!userId) {
    logWarn("STRIPE_WEBHOOK", "invoice.payment_succeeded sem user_id no metadata", {
      subscription_id: subscriptionId,
    });
    return;
  }

  const firstItem = subscription.items.data[0];
  const priceId = firstItem?.price.id ?? null;
  const plan = priceId ? mapPlanFromPriceId(priceId) : null;
  const periodStart = firstItem?.current_period_start ?? null;
  const periodEnd = firstItem?.current_period_end ?? null;

  const customerId =
    typeof subscription.customer === "string"
      ? subscription.customer
      : subscription.customer?.id ?? null;

  const supabase = getServiceRoleClient();

  // Verifica se já existe assinatura para este subscription_id
  const { data: existing } = await supabase
    .from("subscriptions")
    .select("id")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle();

  if (existing) {
    // Já existe — apenas renova o período
    const { error } = await supabase
      .from("subscriptions")
      .update({
        status: "active",
        stripe_price_id: priceId,
        plan: plan ?? undefined,
        current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : null,
        current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
        cancel_at_period_end: subscription.cancel_at_period_end,
      })
      .eq("stripe_subscription_id", subscriptionId);

    if (error) {
      logError("STRIPE_WEBHOOK", "Erro ao renovar assinatura", {
        subscription_id: subscriptionId,
        error: error.message,
      });
      return;
    }

    logInfo("STRIPE_WEBHOOK", "Assinatura renovada", { user_id: userId });
    // 1ª cobrança confirmada depois do checkout (ex.: pagamento que demorou):
    // garante as boas-vindas. Só na fatura de criação — renovações de quem já
    // assinava antes do e-mail existir não podem receber "boas-vindas".
    if (invoice.billing_reason === "subscription_create") {
      queuePremiumWelcomeEmail(userId);
    }
  } else {
    // Não existe ainda — cria (safety net caso checkout.session.completed falhe)
    if (!plan || !customerId) {
      logWarn("STRIPE_WEBHOOK", "invoice.payment_succeeded sem plan ou customer para criar assinatura", {
        subscription_id: subscriptionId,
      });
      return;
    }

    // Busca dados de cobrança do usuário
    const { data: userData } = await supabase
      .from("users")
      .select("billing_name, billing_cpf")
      .eq("id", userId)
      .maybeSingle();

    const { error } = await supabase.from("subscriptions").insert({
      user_id: userId,
      stripe_customer_id: customerId,
      stripe_subscription_id: subscriptionId,
      stripe_price_id: priceId,
      plan,
      status: "active",
      current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : null,
      current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      cancel_at_period_end: subscription.cancel_at_period_end,
      customer_name: userData?.billing_name ?? null,
      customer_cpf: userData?.billing_cpf ?? null,
      customer_email: typeof invoice.customer_email === "string" ? invoice.customer_email : null,
      payment_method: "card",
    });

    if (error) {
      logError("STRIPE_WEBHOOK", "Erro ao criar assinatura via invoice", {
        subscription_id: subscriptionId,
        error: error.message,
      });
      return;
    }

    logInfo("STRIPE_WEBHOOK", "Assinatura criada via invoice.payment_succeeded (safety net)", { user_id: userId, plan });
  }
}

// Falha no pagamento → marca como past_due
async function handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
  const subscriptionId = getSubscriptionIdFromInvoice(invoice);

  if (!subscriptionId) return;

  const supabase = getServiceRoleClient();

  const { data: updated, error } = await supabase
    .from("subscriptions")
    .update({ status: "past_due" })
    .eq("stripe_subscription_id", subscriptionId)
    .select("user_id");

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao marcar past_due", {
      subscription_id: subscriptionId,
      error: error.message,
    });
    return;
  }

  // Aviso de conta: uma notificação por tentativa de cobrança que falhou.
  const userId = updated?.[0]?.user_id as string | undefined;
  if (userId) {
    await notifyAccountEvent({
      userId,
      type: "pagamento",
      dedupeKey: `pagamento:${invoice.id}:${invoice.attempt_count ?? 1}`,
      text: pagamentoFalhouText(),
    });
  }

  logInfo("STRIPE_WEBHOOK", "Assinatura marcada como past_due após falha de pagamento", {
    subscription_id: subscriptionId,
  });
}

// Assinatura cancelada ou expirada → downgrade para free
async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const supabase = getServiceRoleClient();

  const { data: deletedRows, error } = await supabase
    .from("subscriptions")
    .update({
      status: "canceled",
      canceled_at: new Date().toISOString(),
    })
    .eq("stripe_subscription_id", subscription.id)
    .select("user_id");

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao cancelar assinatura", {
      subscription_id: subscription.id,
      error: error.message,
    });
    return;
  }

  logInfo("STRIPE_WEBHOOK", "Assinatura cancelada — usuário retorna ao plano free", {
    subscription_id: subscription.id,
  });

  // E-mail de cancelamento só quando a PESSOA pediu (não quando caiu por falta
  // de pagamento). Se já recebeu ao agendar o cancelamento, não repete (mesma chave).
  const deletedUserId = deletedRows?.[0]?.user_id as string | undefined;
  if (deletedUserId && subscription.cancellation_details?.reason === "cancellation_requested") {
    queuePremiumCanceledEmail(deletedUserId, subscription.id);
  }
}

// Assinatura atualizada (mudança de plano, cancelamento agendado, etc.)
async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  const priceId = subscription.items.data[0]?.price.id ?? null;
  const plan = priceId ? mapPlanFromPriceId(priceId) : null;

  const supabase = getServiceRoleClient();

  const updatedItem = subscription.items.data[0];
  const updatedPeriodStart = updatedItem?.current_period_start ?? null;
  const updatedPeriodEnd = updatedItem?.current_period_end ?? null;

  const updateData: Record<string, unknown> = {
    status: mapStripeStatus(subscription.status),
    current_period_start: updatedPeriodStart ? new Date(updatedPeriodStart * 1000).toISOString() : null,
    current_period_end: updatedPeriodEnd ? new Date(updatedPeriodEnd * 1000).toISOString() : null,
    cancel_at_period_end: subscription.cancel_at_period_end,
  };

  if (plan) updateData.plan = plan;
  if (priceId) updateData.stripe_price_id = priceId;
  if (subscription.canceled_at) {
    updateData.canceled_at = new Date(subscription.canceled_at * 1000).toISOString();
  }

  const { data: updatedRows, error } = await supabase
    .from("subscriptions")
    .update(updateData)
    .eq("stripe_subscription_id", subscription.id)
    .select("user_id");

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao atualizar assinatura", {
      subscription_id: subscription.id,
      error: error.message,
    });
    return;
  }

  logInfo("STRIPE_WEBHOOK", "Assinatura atualizada", {
    subscription_id: subscription.id,
    status: subscription.status,
    cancel_at_period_end: subscription.cancel_at_period_end,
  });

  // Cancelamento agendado (acesso segue até o fim do período): e-mail de cancelamento.
  const updatedUserId = updatedRows?.[0]?.user_id as string | undefined;
  if (updatedUserId && subscription.cancel_at_period_end) {
    queuePremiumCanceledEmail(updatedUserId, subscription.id);
  }
}

// Reembolso → marca o entitlement do programa como refunded (perde o acesso)
async function handleChargeRefunded(charge: Stripe.Charge) {
  const paymentIntentId =
    typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id ?? null;

  if (!paymentIntentId) {
    logWarn("STRIPE_WEBHOOK", "charge.refunded sem payment_intent", { charge_id: charge.id });
    return;
  }

  // PIX anual reembolsado: tira os 365 dias daquele pagamento.
  if (await refundPixAnnualAccess(paymentIntentId)) return;

  const supabase = getServiceRoleClient();

  const { error } = await supabase
    .from("program_entitlements")
    .update({ status: "refunded", updated_at: new Date().toISOString() })
    .eq("stripe_payment_intent_id", paymentIntentId);

  if (error) {
    logError("STRIPE_WEBHOOK", "Erro ao marcar entitlement como refunded", {
      payment_intent_id: paymentIntentId,
      error: error.message,
    });
    return;
  }

  logInfo("STRIPE_WEBHOOK", "Entitlement de programa reembolsado", {
    payment_intent_id: paymentIntentId,
  });
}

// ─── Handler principal do webhook ───────────────────────────────────────────

export async function POST(request: NextRequest) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!signature || !webhookSecret) {
    logWarn("STRIPE_WEBHOOK", "Requisição sem assinatura ou secret não configurado");
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let event: Stripe.Event;

  try {
    // Valida a assinatura — garante que o evento veio realmente do Stripe
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    logWarn("STRIPE_WEBHOOK", "Assinatura do webhook inválida", { error: err });
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  logInfo("STRIPE_WEBHOOK", `Evento recebido: ${event.type}`, { event_id: event.id });

  // Consultoria: caminho próprio, que nunca libera Premium.
  try {
    if (await handleCoachingStripeEvent(getServiceRoleClient(), event)) {
      return NextResponse.json({ received: true }, { status: 200 });
    }
  } catch (error) {
    logError("STRIPE_WEBHOOK", "Erro ao processar pagamento da consultoria (reenvio pedido)", {
      event_type: event.type,
      event_id: event.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json({ error: "Retry" }, { status: 500 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
        break;

      case "invoice.payment_succeeded":
        await handleInvoicePaymentSucceeded(event.data.object as Stripe.Invoice);
        break;

      case "invoice.payment_failed":
        await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice);
        break;

      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object as Stripe.Subscription);
        break;

      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object as Stripe.Subscription);
        break;

      case "charge.refunded":
        await handleChargeRefunded(event.data.object as Stripe.Charge);
        break;

      // PIX confirmado depois do fim do checkout.
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (session.metadata?.type === "premium_pix") {
          await grantPixAnnualAccess(session);
        } else {
          logInfo("STRIPE_WEBHOOK", "async_payment_succeeded fora do PIX anual (ignorado)", { session_id: session.id });
        }
        break;
      }

      default:
        logInfo("STRIPE_WEBHOOK", `Evento ignorado: ${event.type}`);
    }
  } catch (error) {
    // Pagou e o acesso não foi liberado: pede ao Stripe para reenviar.
    if (error instanceof RetryableWebhookError) {
      logError("STRIPE_WEBHOOK", "Erro com reenvio pedido ao Stripe", { event_type: event.type, event_id: event.id, error: error.message });
      return NextResponse.json({ error: "Retry" }, { status: 500 });
    }
    logError("STRIPE_WEBHOOK", "Erro ao processar evento", {
      event_type: event.type,
      event_id: event.id,
      error,
    });
    // Retorna 200 mesmo com erro interno para o Stripe não reenviar indefinidamente
    return NextResponse.json({ received: true, error: "Internal processing error" }, { status: 200 });
  }

  return NextResponse.json({ received: true }, { status: 200 });
}
