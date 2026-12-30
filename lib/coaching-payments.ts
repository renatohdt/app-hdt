import "server-only";

import type Stripe from "stripe";
import { COACHING_PRICES, formatCents, installmentsCancelAt, installmentsStatus, type CoachingPaymentStatus, type CoachingPlan } from "@/lib/coaching-pricing";
import { findAccountIdsByEmail } from "@/lib/coaching-accounts";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { getSiteUrl } from "@/lib/site-url";
import { stripe } from "@/lib/stripe";
import type { createSupabaseAdminClient } from "@/lib/supabase-admin";

// Pagamento da consultoria pelo Stripe.
//   1. O Renato cria um link no admin (createCoachingCharge) e manda no WhatsApp.
//   2. A pessoa paga na página do Stripe.
//   3. O webhook (handleCoachingStripeEvent) marca o pagamento e o lead vira aluno.
// O plano de 3 meses só começa quando o Renato libera o treino.
// Nada daqui grava em `subscriptions`: consultoria não é Premium.

type Supabase = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;

export type CoachingPaymentRow = {
  id: string;
  application_id: string | null;
  client_id: string | null;
  plan: CoachingPlan;
  charge_cents: number;
  installments_total: number;
  installments_paid: number;
  status: CoachingPaymentStatus;
  stopped_by_admin: boolean;
  stripe_payment_link_id: string | null;
  payment_url: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  paid_at: string | null;
  refunded_at: string | null;
  created_at: string;
};

export const COACHING_PAYMENT_COLUMNS =
  "id, application_id, client_id, plan, charge_cents, installments_total, installments_paid, status, stopped_by_admin, stripe_payment_link_id, payment_url, stripe_customer_id, stripe_subscription_id, paid_at, refunded_at, created_at";

const METADATA_TYPE = "coaching";

function idOf(value: string | { id: string } | null | undefined): string | null {
  return typeof value === "string" ? value : value?.id ?? null;
}

async function readPayment(supabase: Supabase, column: "id" | "stripe_customer_id", value: string) {
  const { data, error } = await supabase
    .from("coaching_payments")
    .select(COACHING_PAYMENT_COLUMNS)
    .eq(column, value)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as CoachingPaymentRow | null;
}

async function updatePayment(supabase: Supabase, id: string, patch: Record<string, unknown>) {
  const { error } = await supabase
    .from("coaching_payments")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw new Error(error.message);
}

/** Cancela um link que ainda não foi pago. */
export async function voidCoachingCharge(supabase: Supabase, payment: CoachingPaymentRow) {
  if (payment.stripe_payment_link_id) await stripe.paymentLinks.update(payment.stripe_payment_link_id, { active: false });
  const { error } = await supabase
    .from("coaching_payments")
    .update({ status: "void", updated_at: new Date().toISOString() })
    .eq("id", payment.id)
    .eq("status", "pending");
  if (error) throw new Error(error.message);
}

async function voidPendingCharges(supabase: Supabase, applicationId: string, exceptId?: string) {
  const { data, error } = await supabase
    .from("coaching_payments")
    .select(COACHING_PAYMENT_COLUMNS)
    .eq("application_id", applicationId)
    .eq("status", "pending");
  if (error) throw new Error(error.message);
  for (const payment of (data ?? []) as CoachingPaymentRow[]) {
    if (payment.id !== exceptId) await voidCoachingCharge(supabase, payment);
  }
}

/** Cria o link de pagamento desta pessoa. Um link novo cancela o anterior. */
export async function createCoachingCharge(supabase: Supabase, applicationId: string, plan: CoachingPlan) {
  await voidPendingCharges(supabase, applicationId);

  const price = COACHING_PRICES[plan];
  const { data: created, error } = await supabase
    .from("coaching_payments")
    .insert({ application_id: applicationId, plan, charge_cents: price.chargeCents, installments_total: price.charges })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  const paymentId = created.id as string;
  const metadata = { type: METADATA_TYPE, coaching_payment_id: paymentId };

  try {
    const link = await stripe.paymentLinks.create({
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "brl",
            unit_amount: price.chargeCents,
            product_data: {
              name: "Consultoria de treino com Renato Santiago, 3 meses",
              description:
                plan === "upfront"
                  ? "Pagamento único. Sem renovação automática."
                  : `${price.charges} cobranças mensais no cartão, total de ${formatCents(price.chargeCents * price.charges)}. Para sozinha depois da última.`
            },
            ...(plan === "installments" ? { recurring: { interval: "month" as const } } : {})
          }
        }
      ],
      payment_method_types: plan === "upfront" ? ["card", "pix"] : ["card"],
      // Nome e CPF para a Nota Fiscal, igual ao Premium.
      custom_fields: [
        { key: "full_name", label: { type: "custom", custom: "Nome completo" }, type: "text", text: { minimum_length: 3 } },
        { key: "cpf", label: { type: "custom", custom: "CPF" }, type: "text", text: { minimum_length: 11, maximum_length: 14 } }
      ],
      metadata,
      ...(plan === "upfront"
        ? { customer_creation: "always" as const, payment_intent_data: { metadata } }
        : { subscription_data: { metadata } }),
      // Cada link serve para um pagamento só.
      restrictions: { completed_sessions: { limit: 1 } },
      inactive_message: "Este link já foi usado ou não vale mais. Fale com o Renato no WhatsApp.",
      after_completion: {
        type: "redirect",
        redirect: { url: `${getSiteUrl()}/consultoria/confirmado?session_id={CHECKOUT_SESSION_ID}` }
      }
    });
    await updatePayment(supabase, paymentId, { stripe_payment_link_id: link.id, payment_url: link.url });
    return paymentId;
  } catch (linkError) {
    await supabase.from("coaching_payments").delete().eq("id", paymentId);
    throw linkError;
  }
}

/** Primeiro pagamento confirmado: o lead vira aluno e os outros links dele param de valer. */
async function markFirstPayment(supabase: Supabase, payment: CoachingPaymentRow) {
  if (payment.paid_at || !payment.application_id) return;
  const { error } = await supabase
    .from("coaching_applications")
    .update({ status: "aluno", lost_reason: null, updated_at: new Date().toISOString() })
    .eq("id", payment.application_id);
  if (error) throw new Error(error.message);
  await voidPendingCharges(supabase, payment.application_id, payment.id);
  logInfo("COACHING_PAYMENT", "Consultoria paga: lead virou aluno", { payment_id: payment.id, plan: payment.plan });
}

/** 3x: confere no Stripe quantas cobranças foram pagas e agenda o fim da assinatura. */
async function syncInstallments(supabase: Supabase, payment: CoachingPaymentRow, subscriptionId: string) {
  let subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired" && !subscription.cancel_at) {
    subscription = await stripe.subscriptions.update(subscriptionId, {
      cancel_at: installmentsCancelAt(subscription.start_date, payment.installments_total),
      proration_behavior: "none"
    });
  }
  const invoices = await stripe.invoices.list({ subscription: subscriptionId, status: "paid", limit: 20 });
  const paid = Math.min(invoices.data.filter((invoice) => invoice.amount_paid > 0).length, payment.installments_total);
  if (paid > 0) await markFirstPayment(supabase, payment);
  await updatePayment(supabase, payment.id, {
    status: installmentsStatus(paid, payment.installments_total, subscription.status),
    installments_paid: paid,
    stripe_subscription_id: subscriptionId,
    stripe_customer_id: idOf(subscription.customer),
    ...(paid > 0 && !payment.paid_at ? { paid_at: new Date().toISOString() } : {})
  });
}

async function applySession(supabase: Supabase, payment: CoachingPaymentRow, session: Stripe.Checkout.Session) {
  const field = (key: string) => session.custom_fields?.find((f) => f.key === key)?.text?.value ?? null;
  const customer = {
    stripe_customer_id: idOf(session.customer),
    customer_name: field("full_name"),
    customer_cpf: field("cpf"),
    customer_email: session.customer_details?.email ?? null
  };

  const subscriptionId = idOf(session.subscription);
  if (subscriptionId) {
    await updatePayment(supabase, payment.id, customer);
    await syncInstallments(supabase, payment, subscriptionId);
    return;
  }
  // PIX ainda não caiu: a confirmação chega em async_payment_succeeded.
  if (session.payment_status !== "paid" || payment.paid_at) return;
  await markFirstPayment(supabase, payment);
  await updatePayment(supabase, payment.id, { ...customer, status: "paid", installments_paid: 1, paid_at: new Date().toISOString() });
}

/** Botão "Conferir pagamento": busca a situação direto no Stripe. */
export async function refreshCoachingPayment(supabase: Supabase, payment: CoachingPaymentRow) {
  if (payment.stripe_subscription_id) return syncInstallments(supabase, payment, payment.stripe_subscription_id);
  if (payment.paid_at || !payment.stripe_payment_link_id) return;
  const sessions = await stripe.checkout.sessions.list({ payment_link: payment.stripe_payment_link_id, limit: 10 });
  const completed = sessions.data.find((session) => session.status === "complete");
  if (completed) await applySession(supabase, payment, completed);
}

export type CoachingConfirmation = {
  /** processing = o PIX ainda não caiu. */
  state: "paid" | "processing";
  plan: CoachingPlan;
  firstName: string;
  applicationId: string | null;
  hasAccount: boolean;
};

/**
 * Página de sucesso: confere no Stripe a compra que acabou de ser feita e já
 * registra o pagamento, mesmo que o aviso (webhook) demore. null = não é uma
 * compra da consultoria.
 */
export async function confirmCoachingSession(supabase: Supabase, sessionId: string): Promise<CoachingConfirmation | null> {
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(sessionId)) return null;
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.metadata?.type !== METADATA_TYPE || session.status !== "complete") return null;
  const payment = await readPayment(supabase, "id", session.metadata.coaching_payment_id ?? "");
  if (!payment) return null;
  await applySession(supabase, payment, session);

  const { data: lead, error } = payment.application_id
    ? await supabase.from("coaching_applications").select("name, email, user_id").eq("id", payment.application_id).maybeSingle()
    : { data: null, error: null };
  if (error) throw new Error(error.message);
  const hasAccount = Boolean(lead?.user_id) || (await findAccountIdsByEmail(supabase, [lead?.email])).size > 0;
  return {
    state: session.payment_status === "paid" ? "paid" : "processing",
    plan: payment.plan,
    firstName: (lead?.name as string | undefined)?.trim().split(/\s+/)[0] ?? "",
    applicationId: payment.application_id,
    hasAccount
  };
}

/** Para as próximas cobranças do 3x. O que já foi pago não é devolvido. */
export async function stopCoachingInstallments(supabase: Supabase, payment: CoachingPaymentRow) {
  if (!payment.stripe_subscription_id) return;
  const subscription = await stripe.subscriptions.retrieve(payment.stripe_subscription_id);
  if (subscription.status !== "canceled") await stripe.subscriptions.cancel(payment.stripe_subscription_id);
  await updatePayment(supabase, payment.id, { stopped_by_admin: true });
  await syncInstallments(supabase, payment, payment.stripe_subscription_id);
}

/** Assinaturas da consultoria que ainda cobram (usado na exclusão de conta). */
export async function listRunningCoachingSubscriptions(supabase: Supabase, userId: string): Promise<string[]> {
  const { data, error } = await supabase
    .from("coaching_payments")
    .select("stripe_subscription_id, application:coaching_applications!inner(user_id)")
    .eq("application.user_id", userId)
    .in("status", ["active", "past_due"])
    .not("stripe_subscription_id", "is", null);
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => row.stripe_subscription_id as string);
}

/**
 * Eventos do Stripe que são da consultoria. Devolve true quando tratou o evento
 * (o webhook do Premium não deve olhar para ele).
 */
export async function handleCoachingStripeEvent(supabase: Supabase, event: Stripe.Event): Promise<boolean> {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      const session = event.data.object;
      if (session.metadata?.type !== METADATA_TYPE) return false;
      const payment = await readPayment(supabase, "id", session.metadata.coaching_payment_id ?? "");
      if (payment) await applySession(supabase, payment, session);
      else logError("COACHING_PAYMENT", "Pagamento sem registro no banco", { session_id: session.id });
      return true;
    }
    case "invoice.payment_succeeded":
    case "invoice.payment_failed": {
      const details = event.data.object.parent?.subscription_details;
      if (details?.metadata?.type !== METADATA_TYPE) return false;
      return syncFromSubscription(supabase, details.metadata.coaching_payment_id, idOf(details.subscription));
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      const subscription = event.data.object;
      if (subscription.metadata?.type !== METADATA_TYPE) return false;
      return syncFromSubscription(supabase, subscription.metadata.coaching_payment_id, subscription.id);
    }
    case "charge.refunded": {
      const charge = event.data.object;
      const customerId = idOf(charge.customer);
      const payment = customerId ? await readPayment(supabase, "stripe_customer_id", customerId) : null;
      if (!payment) return false;
      // No 3x só anota: as outras cobranças continuam valendo até o Renato parar.
      await updatePayment(supabase, payment.id, {
        refunded_at: new Date().toISOString(),
        ...(payment.plan === "upfront" && charge.refunded ? { status: "refunded" } : {})
      });
      return true;
    }
    default:
      return false;
  }
}

async function syncFromSubscription(supabase: Supabase, paymentId: string | undefined, subscriptionId: string | null) {
  const payment = paymentId && subscriptionId ? await readPayment(supabase, "id", paymentId) : null;
  if (payment && subscriptionId) await syncInstallments(supabase, payment, subscriptionId);
  else logWarn("COACHING_PAYMENT", "Assinatura da consultoria sem registro no banco", { subscription_id: subscriptionId });
  return true;
}
