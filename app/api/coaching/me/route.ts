import { getCoachingClient, isCoachingActive, isCoachingEnded } from "@/lib/coaching-client-store";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logError } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { isPremium } from "@/lib/subscription";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// Ações do próprio aluno da consultoria.
// PATCH { view_source: "coaching" | "app" }  escolhe qual treino ver (aluno + Premium)
// PATCH { dismiss_end: true }                fecha o aviso de fim da consultoria
export async function PATCH(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
    }
    const userId = auth.user.id;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Não foi possível salvar agora.", 500);

    const body = (await request.json().catch(() => ({}))) as { view_source?: unknown; dismiss_end?: unknown };
    const client = await getCoachingClient(userId);
    const now = new Date().toISOString();
    let patch: Record<string, unknown>;

    if (body.dismiss_end === true) {
      if (!client || !isCoachingEnded(client)) return jsonError("Nada para fechar.", 400);
      patch = { end_notice_seen_at: now, updated_at: now };
    } else if (body.view_source === "coaching" || body.view_source === "app") {
      if (!client || !isCoachingActive(client)) return jsonError("Consultoria não está ativa.", 403);
      if (body.view_source === "app" && !(await isPremium(userId))) {
        return jsonError("Alternar o treino é para quem também é Premium.", 403);
      }
      patch = { view_source: body.view_source, updated_at: now };
    } else {
      return jsonError("Pedido inválido.", 400);
    }

    const { error } = await supabase.from("coaching_clients").update(patch).eq("id", client.id).eq("user_id", userId);
    if (error) {
      logError("COACHING", "Falha ao salvar escolha do aluno", { user_id: userId, error: error.message });
      return jsonError("Não foi possível salvar agora.", 500);
    }
    return jsonSuccess({ ok: true });
  } catch (error) {
    logError("COACHING", "Erro inesperado no PATCH do aluno", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível salvar agora.", 500);
  }
}
