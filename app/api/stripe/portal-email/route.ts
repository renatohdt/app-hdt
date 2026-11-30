import { NextRequest } from "next/server";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logInfo, logError } from "@/lib/server-logger";
import { getUserSubscription } from "@/lib/subscription";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { sendUserEmailOnce } from "@/lib/email";
import { cardUpdateLinkEmail } from "@/lib/email-templates";

export const dynamic = "force-dynamic";

// Janela anti-abuso: no máximo 1 e-mail por usuário a cada 10 minutos.
// O índice único do email_log (user_id, kind, dedupe_key) garante isso.
const WINDOW_MS = 10 * 60 * 1000;

// Assinante do Stripe usando o app (Android/iOS): em vez de abrir o portal do
// Stripe dentro do app (regra das lojas), enviamos por e-mail um link para o
// Perfil no navegador, que abre o portal de pagamento sozinho.
export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
    }

    const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? null;
    const subscription = await getUserSubscription(auth.user.id, token);
    if (!subscription) {
      return jsonError("Nenhuma assinatura ativa encontrada.", 404);
    }

    const supabase = createSupabaseAdminClient();
    if (!supabase) {
      return jsonError("Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.", 500);
    }
    const result = await sendUserEmailOnce(supabase, {
      userId: auth.user.id,
      kind: "card_update_link",
      dedupeKey: `w${Math.floor(Date.now() / WINDOW_MS)}`,
      build: cardUpdateLinkEmail
    });

    if (result === "failed") {
      return jsonError("Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.", 500);
    }

    logInfo("STRIPE_PORTAL", "Link de troca de cartão por e-mail", { user_id: auth.user.id, result });
    // "skipped" = já enviado nesta janela de 10 minutos.
    return jsonSuccess({ sent: result === "sent", alreadySent: result === "skipped" });
  } catch (error) {
    logError("STRIPE_PORTAL", "Erro ao enviar link de troca de cartão", { error });
    return jsonError("Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.", 500);
  }
}
