import { requireAuthenticatedUser } from "@/lib/server-auth";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { listRunningCoachingSubscriptions } from "@/lib/coaching-payments";
import { stripe } from "@/lib/stripe";
import { logError, logInfo } from "@/lib/server-logger";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response || !auth.user) {
    return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
  }

  const supabase = createSupabaseAdminClient();
  if (!supabase) {
    return jsonError("Não foi possível excluir sua conta agora.", 500);
  }

  const externalLimitations = [
    "Registros históricos e integrações externas, como plataformas de analytics, anúncios e automação, podem exigir remoção operacional separada fora do app."
  ];

  // Antes de apagar a conta, cancela as assinaturas do Stripe (site/app via Stripe).
  // Sem isso, a conta some mas o Stripe continua cobrando todo mês.
  // Se não conseguir cancelar, NÃO exclui a conta (melhor do que cobrar sem conta).
  // Assinaturas da App Store / Google Play não podem ser canceladas por aqui:
  // a tela de exclusão avisa a pessoa para cancelar na loja.
  const { data: stripeSubs, error: subsError } = await supabase
    .from("subscriptions")
    .select("stripe_subscription_id")
    .eq("user_id", auth.user.id)
    .in("status", ["active", "past_due", "trialing", "unpaid", "incomplete"])
    .not("stripe_subscription_id", "is", null);

  if (subsError) {
    logError("ACCOUNT_DELETE", "Erro ao buscar assinaturas antes de excluir", { user_id: auth.user.id, error: subsError.message });
    return jsonError("Não foi possível excluir sua conta agora. Tente novamente em instantes.", 500);
  }

  // Consultoria em 3x: também para de cobrar.
  let coachingSubs: string[];
  try {
    coachingSubs = await listRunningCoachingSubscriptions(supabase, auth.user.id);
  } catch (coachingError) {
    logError("ACCOUNT_DELETE", "Erro ao buscar cobranças da consultoria antes de excluir", {
      user_id: auth.user.id,
      error: coachingError instanceof Error ? coachingError.message : String(coachingError)
    });
    return jsonError("Não foi possível excluir sua conta agora. Tente novamente em instantes.", 500);
  }

  for (const subscriptionId of [...(stripeSubs ?? []).map((row) => row.stripe_subscription_id as string), ...coachingSubs]) {
    try {
      await stripe.subscriptions.cancel(subscriptionId);
      logInfo("ACCOUNT_DELETE", "Assinatura Stripe cancelada na exclusão de conta", { user_id: auth.user.id });
    } catch (cancelError) {
      // Se ela já estava cancelada no Stripe, segue normalmente.
      const code = (cancelError as { code?: string })?.code;
      const message = cancelError instanceof Error ? cancelError.message : String(cancelError);
      const alreadyCanceled = code === "resource_missing" || /canceled/i.test(message);
      if (!alreadyCanceled) {
        logError("ACCOUNT_DELETE", "Falha ao cancelar assinatura Stripe — conta NÃO excluída", { user_id: auth.user.id, error: message });
        return jsonError(
          "Não conseguimos cancelar sua assinatura agora, por isso sua conta não foi excluída. Tente novamente ou fale com o suporte.",
          500
        );
      }
    }
  }

  const { error } = await supabase.auth.admin.deleteUser(auth.user.id);

  if (error) {
    return jsonError("Não foi possível excluir sua conta agora.", 500);
  }

  return jsonSuccess(
    {
      deleted: true,
      userId: auth.user.id,
      deletedAt: new Date().toISOString(),
      externalLimitations,
      message:
        "Sua conta foi excluida e os dados vinculados ao app foram apagados em cascata. Servicos externos podem exigir tratamento operacional complementar."
    },
    200
  );
}
