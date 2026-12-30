import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logError, logInfo } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /api/coaching/link { application_id }
// Liga a conta que acabou de ser criada à aplicação feita antes, sem conta.
// Só vale para aplicação que ainda não tem dono: nunca troca a conta de um lead.
export async function POST(request: Request) {
  const auth = await requireAuthenticatedUser(request);
  if (auth.response || !auth.user) return auth.response ?? jsonError("Faça login novamente.", 401);
  const supabase = createSupabaseAdminClient();
  if (!supabase) return jsonError("Serviço indisponível.", 500);

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const applicationId = typeof body.application_id === "string" ? body.application_id : "";
  if (!UUID.test(applicationId)) return jsonError("Aplicação não informada.", 400);

  const { data, error } = await supabase
    .from("coaching_applications")
    .update({ user_id: auth.user.id, updated_at: new Date().toISOString() })
    .eq("id", applicationId)
    .is("user_id", null)
    .select("id");
  if (error) {
    logError("COACHING", "Falha ao ligar a conta à aplicação", { application_id: applicationId, error: error.message });
    return jsonError("Não foi possível ligar a conta à aplicação.", 500);
  }
  if (data?.length) logInfo("COACHING", "Conta ligada à aplicação", { application_id: applicationId });
  return jsonSuccess({ linked: Boolean(data?.length) });
}
