import "server-only";

import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { logError, logWarn } from "@/lib/server-logger";

// =============================================
// Histórico das assinaturas das lojas (App Store e Google Play)
//
// Chamado pelo webhook do RevenueCat a cada aviso recebido. Faz duas coisas:
//  1) grava o aviso em `store_subscription_events` (histórico bruto). O id do
//     evento é único: se o RevenueCat reenviar o mesmo aviso, ele é ignorado.
//  2) atualiza a "ficha" da assinatura em `store_subscriptions` (estado atual:
//     início, plano, status, cancelamento, reembolso, expiração).
//
// IMPORTANTE: isto NÃO decide quem é Premium (isso continua em
// users.apple_premium_expires_at). Serve só para o admin "Assinantes".
// Nunca lança erro: se algo falhar, registra no log e o webhook segue normal.
// =============================================

// Campos do evento do RevenueCat que usamos aqui.
export type RevenueCatStoreEvent = {
  id?: string;
  type?: string;
  app_user_id?: string;
  product_id?: string | null;
  period_type?: string | null;
  purchased_at_ms?: number | null;
  expiration_at_ms?: number | null;
  event_timestamp_ms?: number | null;
  store?: string | null;
  environment?: string | null;
  cancel_reason?: string | null;
  original_transaction_id?: string | null;
  transaction_id?: string | null;
  // Valor na moeda em que a pessoa pagou (ex.: 19.90 BRL). Negativo em reembolso.
  price_in_purchased_currency?: number | null;
  currency?: string | null;
};

type StoreSubscriptionStatus = "active" | "cancelled" | "billing_issue" | "expired" | "refunded";

type StoreSubscriptionRow = {
  id: string;
  started_at: string | null;
  status: StoreSubscriptionStatus;
  last_event_at: string | null;
};

function toIso(ms?: number | null): string | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function mapStore(store?: string | null): "app_store" | "play_store" | "other" {
  if (store === "APP_STORE" || store === "MAC_APP_STORE") return "app_store";
  if (store === "PLAY_STORE") return "play_store";
  return "other";
}

// Descobre o plano pelo ID do produto (ex.: "com.horadotreino.premium.annual").
// No Google Play o ID pode vir com o plano base junto ("...monthly:base-plan").
export function planFromProductId(productId?: string | null): "monthly" | "annual" | null {
  const id = (productId ?? "").toLowerCase();
  if (!id) return null;
  if (/(annual|anual|year|yearly|12m)/.test(id)) return "annual";
  if (/(monthly|mensal|month|1m)/.test(id)) return "monthly";
  return null;
}

// Reembolso na loja chega como CANCELLATION com motivo CUSTOMER_SUPPORT
// (ou como REFUND em versões antigas).
function isRefund(type: string, cancelReason?: string | null) {
  return type === "REFUND" || (type === "CANCELLATION" && cancelReason === "CUSTOMER_SUPPORT");
}

export async function recordStoreSubscriptionEvent(
  userId: string,
  event: RevenueCatStoreEvent
): Promise<void> {
  try {
    const type = event.type ?? "";
    const eventId = event.id;
    if (!eventId || !type) return;

    const supabase = createSupabaseAdminClient();
    if (!supabase) return;

    const store = mapStore(event.store);
    const sandbox = event.environment === "SANDBOX";
    const eventAt = toIso(event.event_timestamp_ms) ?? toIso(event.purchased_at_ms) ?? new Date().toISOString();
    const purchasedAt = toIso(event.purchased_at_ms);
    const expiresAt = toIso(event.expiration_at_ms);
    const price =
      typeof event.price_in_purchased_currency === "number" ? event.price_in_purchased_currency : null;
    // Sem o id da assinatura na loja, agrupamos por usuário + produto (raro).
    const originalTx =
      event.original_transaction_id ||
      event.transaction_id ||
      `sem-id:${userId}:${event.product_id ?? "desconhecido"}`;

    // ---------- 1) Histórico (ignora aviso repetido) ----------
    const { error: insertError } = await supabase.from("store_subscription_events").insert({
      event_id: eventId,
      user_id: userId,
      type,
      store,
      original_transaction_id: originalTx,
      product_id: event.product_id ?? null,
      period_type: event.period_type ?? null,
      sandbox,
      price,
      currency: event.currency ?? null,
      cancel_reason: event.cancel_reason ?? null,
      event_at: eventAt,
      expires_at: expiresAt,
    });

    if (insertError) {
      // 23505 = já recebemos este evento antes → nada a fazer.
      if (insertError.code === "23505") return;
      logError("STORE_SUBS", "Erro ao gravar evento da loja", { error: insertError.message, type });
      return;
    }

    // ---------- 2) Ficha da assinatura ----------
    let { data: existing } = await supabase
      .from("store_subscriptions")
      .select("id, started_at, status, last_event_at")
      .eq("store", store)
      .eq("original_transaction_id", originalTx)
      .maybeSingle<StoreSubscriptionRow>();

    // Ficha importada do RevenueCat (backfill) pode ter outro identificador da
    // assinatura. Se este usuário já tem uma ficha importada nesta loja, ela é
    // reaproveitada (evita o mesmo assinante aparecer duplicado no admin).
    if (!existing) {
      const { data: backfilled } = await supabase
        .from("store_subscriptions")
        .select("id, started_at, status, last_event_at")
        .eq("user_id", userId)
        .eq("store", store)
        .eq("origin", "backfill")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle<StoreSubscriptionRow>();
      if (backfilled) {
        const { error: adoptError } = await supabase
          .from("store_subscriptions")
          .update({ original_transaction_id: originalTx, origin: "webhook" })
          .eq("id", backfilled.id);
        if (!adoptError) existing = backfilled;
      }
    }

    // Avisos podem chegar fora de ordem. Se este for mais antigo que o último já
    // aplicado, só aproveitamos a data de início (se faltar) e paramos.
    const isOlder = Boolean(existing?.last_event_at && existing.last_event_at > eventAt);

    const patch: Record<string, unknown> = {
      user_id: userId,
      store,
      original_transaction_id: originalTx,
      sandbox,
    };

    if (!existing?.started_at && (type === "INITIAL_PURCHASE" || type === "RENEWAL") && purchasedAt) {
      patch.started_at = purchasedAt;
    }

    if (!isOlder) {
      patch.last_event_type = type;
      patch.last_event_at = eventAt;
      if (event.product_id) {
        patch.product_id = event.product_id;
        const plan = planFromProductId(event.product_id);
        if (plan) patch.plan = plan;
      }
      if (expiresAt && type !== "PRODUCT_CHANGE") patch.expires_at = expiresAt;
      if (event.currency) patch.currency = event.currency;

      if (isRefund(type, event.cancel_reason)) {
        patch.status = "refunded";
        patch.refunded_at = eventAt;
      } else {
        switch (type) {
          case "INITIAL_PURCHASE":
          case "RENEWAL":
          case "UNCANCELLATION":
          case "REFUND_REVERSED":
            patch.status = "active";
            patch.cancelled_at = null;
            patch.cancel_reason = null;
            patch.expired_at = null;
            if (type === "INITIAL_PURCHASE" || type === "RENEWAL") {
              if (purchasedAt) patch.current_period_start = purchasedAt;
              if (price !== null && price > 0) patch.last_price = price;
            }
            if (type === "REFUND_REVERSED") patch.refunded_at = null;
            break;
          case "CANCELLATION":
            // Desligou a renovação (ou a cobrança falhou de vez): acesso segue até expires_at.
            if (existing?.status !== "refunded") patch.status = "cancelled";
            patch.cancelled_at = eventAt;
            patch.cancel_reason = event.cancel_reason ?? null;
            break;
          case "BILLING_ISSUE":
            if (existing?.status !== "refunded") patch.status = "billing_issue";
            break;
          case "EXPIRATION":
          case "SUBSCRIPTION_PAUSED":
            if (existing?.status !== "refunded") patch.status = "expired";
            patch.expired_at = eventAt;
            break;
          default:
            // PRODUCT_CHANGE, SUBSCRIPTION_EXTENDED, TRANSFER...: só registra o evento
            // (a expiração já foi atualizada acima quando veio no aviso).
            break;
        }
      }
    }

    // Assinatura nova sem status definido (ex.: primeiro aviso foi um CANCELLATION
    // porque a compra é anterior a este histórico): considera ativa até expirar.
    if (!existing && !patch.status) patch.status = "active";

    const { error: upsertError } = await supabase
      .from("store_subscriptions")
      .upsert(patch, { onConflict: "store,original_transaction_id" });

    if (upsertError) {
      logError("STORE_SUBS", "Erro ao atualizar ficha da assinatura da loja", {
        error: upsertError.message,
        type,
      });
    }
  } catch (error) {
    logWarn("STORE_SUBS", "Falha inesperada ao registrar evento da loja", { error: String(error) });
  }
}
