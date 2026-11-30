import { NextRequest } from "next/server";
import { stripe, STRIPE_PRICE_IDS } from "@/lib/stripe";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { getSiteUrl } from "@/lib/site-url";
import { logError, logInfo } from "@/lib/server-logger";
import { createSupabaseUserClient } from "@/lib/supabase-user";
import { WEB_PREMIUM_PRICES } from "@/lib/premium-pricing";

export const dynamic = "force-dynamic";

type CheckoutBody = {
  plan?: unknown;
  // "pix" só no plano anual (pagamento único). Padrão: cartão (assinatura).
  method?: unknown;
};

export async function POST(request: NextRequest) {
  try {
    // 1. Autenticação
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
    }

    // 2. Validação do body
    const body: CheckoutBody = await request.json().catch(() => ({}));
    const plan = body.plan;

    if (plan !== "monthly" && plan !== "annual") {
      return jsonError("Plano inválido. Use 'monthly' ou 'annual'.", 400);
    }

    const method = body.method === "pix" ? "pix" : "card";
    if (method === "pix" && plan !== "annual") {
      return jsonError("O PIX está disponível apenas no plano anual.", 400);
    }

    const priceId = STRIPE_PRICE_IDS[plan];
    if (method === "card" && !priceId) {
      logError("STRIPE_CHECKOUT", "Price ID não configurado para o plano", { plan });
      return jsonError("Configuração de preço indisponível. Tente novamente.", 500);
    }

    // 3. Verifica se o usuário já tem assinatura ativa (evita checkout duplo)
    const supabase = createSupabaseUserClient(request);
    if (supabase) {
      const { data: activeRows } = await supabase
        .from("subscriptions")
        .select("id, status, payment_method, stripe_subscription_id, current_period_end")
        .eq("user_id", auth.user.id)
        .or("status.eq.active,status.eq.past_due");

      // PIX anual vencido ainda pode estar "active" até o cron passar: ignora.
      const nowMs = Date.now();
      const stillValid = (activeRows ?? []).filter((row) => {
        const isPix = !row.stripe_subscription_id && row.payment_method === "pix";
        if (!isPix) return true;
        return Boolean(row.current_period_end) && new Date(row.current_period_end as string).getTime() > nowMs;
      });
      // Renovar o PIX anual (somar +365 dias) é permitido para quem já tem PIX.
      const onlyPixAccess = stillValid.every((row) => !row.stripe_subscription_id && row.payment_method === "pix");
      const existingSub = method === "pix" && onlyPixAccess ? null : stillValid[0] ?? null;

      if (existingSub) {
        logInfo("STRIPE_CHECKOUT", "Usuário já possui assinatura ativa", {
          user_id: auth.user.id,
          status: existingSub.status,
        });
        return jsonError("Você já possui uma assinatura ativa.", 409);
      }
    }

    const siteUrl = getSiteUrl();

    // Campos personalizados coletados na página do Stripe (Nota Fiscal)
    const billingFields = [
      {
        key: "full_name",
        label: { type: "custom" as const, custom: "Nome completo" },
        type: "text" as const,
        text: { minimum_length: 3 },
      },
      {
        key: "cpf",
        label: { type: "custom" as const, custom: "CPF" },
        type: "text" as const,
        text: { minimum_length: 11, maximum_length: 14 },
      },
    ];

    // 4a. PIX anual: pagamento único de 12 meses
    if (method === "pix") {
      const pixMetadata = { user_id: auth.user.id, plan: "annual", type: "premium_pix" };
      const pixSession = await stripe.checkout.sessions.create({
        mode: "payment",
        payment_method_types: ["pix"],
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: "brl",
              unit_amount: Math.round(WEB_PREMIUM_PRICES.annual * 100),
              product_data: {
                name: "Hora do Treino Premium — 12 meses",
                description: "Pagamento único via PIX. Sem renovação automática.",
              },
            },
          },
        ],
        // A tabela de assinaturas exige o cliente do Stripe.
        customer_creation: "always",
        custom_fields: billingFields,
        customer_email: auth.user.email ?? undefined,
        metadata: pixMetadata,
        payment_intent_data: { metadata: pixMetadata },
        success_url: `${siteUrl}/checkout/sucesso?session_id={CHECKOUT_SESSION_ID}&plan=annual&pix=1`,
        cancel_url: `${siteUrl}/premium?canceled=true`,
        locale: "pt-BR",
      });

      logInfo("STRIPE_CHECKOUT", "Sessão de checkout PIX anual criada", {
        user_id: auth.user.id,
        session_id: pixSession.id,
      });

      return jsonSuccess({ url: pixSession.url });
    }

    // 4b. Cartão: assinatura (mensal ou anual) com renovação automática
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      payment_method_types: ["card"],
      line_items: [{ price: priceId, quantity: 1 }],

      // Campos personalizados coletados diretamente na página do Stripe
      custom_fields: billingFields,

      customer_email: auth.user.email ?? undefined,
      metadata: {
        user_id: auth.user.id,
        plan,
      },
      subscription_data: {
        metadata: {
          user_id: auth.user.id,
          plan,
        },
      },

      // URLs de retorno
      success_url: `${siteUrl}/checkout/sucesso?session_id={CHECKOUT_SESSION_ID}&plan=${plan}`,
      cancel_url: `${siteUrl}/premium?canceled=true`,

      // Idioma e moeda
      locale: "pt-BR",

      // Permite o usuário ajustar a quantidade? Não.
      allow_promotion_codes: false,
    });

    logInfo("STRIPE_CHECKOUT", "Sessão de checkout criada", {
      user_id: auth.user.id,
      plan,
      session_id: session.id,
    });

    return jsonSuccess({ url: session.url });
  } catch (error) {
    logError("STRIPE_CHECKOUT", "Erro ao criar sessão de checkout", { error });
    return jsonError("Não foi possível iniciar o checkout. Tente novamente.", 500);
  }
}
