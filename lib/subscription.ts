import "server-only";

import { createClient, SupabaseClient } from "@supabase/supabase-js";

import { hasActiveProgramEntitlement } from "@/lib/program-store";
import { noStoreFetch } from "@/lib/supabase-user";

// Tipos de plano disponíveis no app
export type SubscriptionPlan = "free" | "monthly" | "annual";

// De onde vem o acesso Premium — decide o que o perfil mostra e onde se gerencia:
// stripe (site), app_store / play_store (lojas, gerenciado nelas),
// referral (cortesia por indicação), program (incluso em programa comprado).
// pix = Premium Anual pago com PIX no site (pagamento único de 12 meses, sem renovação).
export type PremiumSource = "free" | "stripe" | "pix" | "app_store" | "play_store" | "referral" | "program";

export type SubscriptionStatus =
  | "active"
  | "canceled"
  | "past_due"
  | "unpaid"
  | "incomplete";

export type Subscription = {
  id: string;
  user_id: string;
  stripe_customer_id: string;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  plan: "monthly" | "annual";
  status: SubscriptionStatus;
  current_period_start: string | null;
  current_period_end: string | null;
  canceled_at: string | null;
  cancel_at_period_end: boolean;
  customer_name: string | null;
  customer_email: string | null;
  payment_method: "card" | "pix" | null;
  created_at: string;
  updated_at: string;
};

// Cria um cliente Supabase autenticado com o JWT do próprio usuário.
// Usa a política RLS existente "Users can read own subscription" (auth.uid() = user_id).
// Essa abordagem não depende da SUPABASE_SERVICE_ROLE_KEY para leitura.
function getUserAuthClient(userToken: string) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !anonKey) {
    throw new Error("Variáveis de ambiente do Supabase não configuradas.");
  }

  return createClient(supabaseUrl, anonKey, {
    // Sem cache do Next.js: status Premium precisa refletir o banco na hora.
    global: { headers: { Authorization: `Bearer ${userToken}` }, fetch: noStoreFetch },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Cria um cliente Supabase com service_role (bypass de RLS).
// Usado para operações que não têm o token do usuário disponível.
function getServiceRoleClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Variáveis de ambiente do Supabase não configuradas.");
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    global: { fetch: noStoreFetch },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

type UserPremiumFields = {
  referral_premium_until: string | null;
  apple_premium_expires_at: string | null;
  store_premium_source: string | null;
};

// Lê de uma vez só os campos de Premium que ficam na tabela users
// (indicação e lojas Apple/Google). Antes eram 2 a 3 leituras separadas
// da mesma linha a cada consulta de plano.
async function getUserPremiumFields(userId: string, client: SupabaseClient): Promise<UserPremiumFields | null> {
  const { data, error } = await client
    .from("users")
    .select("referral_premium_until, apple_premium_expires_at, store_premium_source")
    .eq("id", userId)
    .maybeSingle();

  if (error || !data) return null;
  return data as UserPremiumFields;
}

function isFutureDate(value: string | null | undefined) {
  return Boolean(value) && new Date(value as string) > new Date();
}

/**
 * Busca a assinatura ativa de um usuário no banco.
 * Retorna null se o usuário for free ou não tiver assinatura.
 *
 * Quando userToken é fornecido, usa o JWT do próprio usuário (mais seguro e
 * independente da SUPABASE_SERVICE_ROLE_KEY). Caso contrário, usa service_role.
 */
export async function getUserSubscription(
  userId: string,
  userToken?: string | null,
  existingClient?: SupabaseClient
): Promise<Subscription | null> {
  const supabase = existingClient ?? (userToken ? getUserAuthClient(userToken) : getServiceRoleClient());

  const { data, error } = await supabase
    .from("subscriptions")
    .select("*")
    .eq("user_id", userId)
    .in("status", ["active", "past_due"])
    .order("current_period_end", { ascending: false, nullsFirst: false })
    .limit(5);

  if (error) {
    console.error("[subscription] Erro ao buscar assinatura:", error.message);
    return null;
  }

  // PIX anual (pagamento único) vence sozinho pela data; assinatura do Stripe
  // é encerrada pelos avisos do Stripe (webhook), então vale o status.
  const valid = ((data ?? []) as Subscription[]).filter((row) => !isExpiredPixAccess(row));
  return valid[0] ?? null;
}

/** PIX anual: pagamento único (sem assinatura no Stripe). */
export function isPixAnnualAccess(row: Pick<Subscription, "stripe_subscription_id" | "payment_method">): boolean {
  return !row.stripe_subscription_id && row.payment_method === "pix";
}

/**
 * Encerra no banco os PIX anuais vencidos (status → canceled), para que todo o
 * app (notificações, indicações, admin) pare de tratar a pessoa como Premium.
 * Roda no cron de hora em hora (/api/cron/auto-notifications). Precisa do
 * cliente ADMIN (service role). Devolve quantos foram encerrados.
 */
export async function expireFinishedPixAccess(supabase: SupabaseClient): Promise<number> {
  const { data, error } = await supabase
    .from("subscriptions")
    .update({ status: "canceled", canceled_at: new Date().toISOString() })
    .eq("payment_method", "pix")
    .is("stripe_subscription_id", null)
    .in("status", ["active", "past_due"])
    .lte("current_period_end", new Date().toISOString())
    .select("id");

  if (error) {
    console.error("[subscription] Erro ao encerrar PIX vencidos:", error.message);
    return 0;
  }
  return data?.length ?? 0;
}

/** PIX anual cujo período de 365 dias já acabou. */
function isExpiredPixAccess(row: Subscription): boolean {
  if (!isPixAnnualAccess(row)) return false;
  if (!row.current_period_end) return true;
  return new Date(row.current_period_end).getTime() <= Date.now();
}

/**
 * Verifica se um usuário tem acesso premium.
 * Considera premium: status 'active' ou 'past_due' (ainda dentro do período de graça).
 */
export async function isPremium(userId: string, userToken?: string | null): Promise<boolean> {
  const client = userToken ? getUserAuthClient(userToken) : getServiceRoleClient();

  const [subscription, premiumFields, programPremium] = await Promise.all([
    getUserSubscription(userId, userToken, client),
    getUserPremiumFields(userId, client),
    hasActiveProgramEntitlement(client, userId),
  ]);
  const referralPremium = isFutureDate(premiumFields?.referral_premium_until);
  const applePremium = isFutureDate(premiumFields?.apple_premium_expires_at);

  return subscription !== null || referralPremium || programPremium || applePremium;
}

/**
 * Retorna o tipo de plano atual do usuário.
 */
export async function getPlanType(userId: string, userToken?: string | null): Promise<SubscriptionPlan> {
  const subscription = await getUserSubscription(userId, userToken);

  if (!subscription) return "free";
  return subscription.plan;
}

/**
 * Retorna informações resumidas do plano para exibição na UI.
 * Usado na página de perfil e nos componentes de upsell.
 * Considera premium: assinatura Stripe ativa OU premium por indicação válido.
 */
export async function getSubscriptionSummary(userId: string, userToken?: string | null) {
  const client = userToken ? getUserAuthClient(userToken) : getServiceRoleClient();

  const [subscription, premiumFields, programPremium] = await Promise.all([
    getUserSubscription(userId, userToken, client),
    getUserPremiumFields(userId, client),
    hasActiveProgramEntitlement(client, userId),
  ]);
  const referralPremium = isFutureDate(premiumFields?.referral_premium_until);
  const applePremium = isFutureDate(premiumFields?.apple_premium_expires_at);

  if (!subscription && !referralPremium && !programPremium && !applePremium) {
    return {
      plan: "free" as SubscriptionPlan,
      isPremium: false,
      renewsAt: null,
      cancelsAt: null,
      cancelAtPeriodEnd: false,
      manageable: false,
      source: "free" as PremiumSource,
      accessUntil: null as string | null,
    };
  }

  if (!subscription && (referralPremium || programPremium || applePremium)) {
    // Premium sem assinatura Stripe: via loja (Apple/Google), indicação ou programa.
    // Loja é gerenciada nos Ajustes da App Store / Google Play, não pelo Stripe,
    // por isso manageable = false aqui; `source` diz ao perfil para onde mandar.
    let source: PremiumSource = "program";
    let accessUntil: string | null = null;
    if (applePremium) {
      source = premiumFields?.store_premium_source === "play_store" ? "play_store" : "app_store";
      accessUntil = premiumFields?.apple_premium_expires_at ?? null;
    } else if (referralPremium) {
      source = "referral";
      accessUntil = premiumFields?.referral_premium_until ?? null;
    }

    return {
      plan: "monthly" as SubscriptionPlan,
      isPremium: true,
      renewsAt: null,
      cancelsAt: null,
      cancelAtPeriodEnd: false,
      manageable: false,
      source,
      accessUntil,
    };
  }

  // PIX anual: não renova sozinho; vale até current_period_end.
  if (isPixAnnualAccess(subscription!)) {
    return {
      plan: "annual" as SubscriptionPlan,
      isPremium: true,
      renewsAt: null,
      cancelsAt: null,
      cancelAtPeriodEnd: false,
      manageable: false,
      source: "pix" as PremiumSource,
      accessUntil: subscription!.current_period_end,
    };
  }

  return {
    plan: subscription!.plan as SubscriptionPlan,
    isPremium: true,
    renewsAt: subscription!.cancel_at_period_end
      ? null
      : subscription!.current_period_end,
    cancelsAt: subscription!.cancel_at_period_end
      ? subscription!.current_period_end
      : null,
    cancelAtPeriodEnd: subscription!.cancel_at_period_end,
    manageable: Boolean(subscription!.stripe_subscription_id),
    source: "stripe" as PremiumSource,
    accessUntil: subscription!.current_period_end,
  };
}
