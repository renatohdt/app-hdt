import { COACHING_STATUSES, type CoachingStatus } from "@/lib/coaching";
import { requireAdminUser } from "@/lib/server-auth";
import { logError, logInfo } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { getSubscriptionSummary } from "@/lib/subscription";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// CRM da consultoria no admin.
// GET   /api/admin/coaching → { open, applications[] } com Premium e treinos de quem já usa o app
// PATCH /api/admin/coaching → { id, status?, admin_notes?, lost_reason? }  muda um lead
//                             { applications_open }                         abre/fecha inscrições

export type AdminCoachingApplication = {
  id: string;
  user_id: string | null;
  source: "app" | "site";
  name: string;
  email: string | null;
  whatsapp: string;
  best_contact_time: string | null;
  answers: Record<string, unknown>;
  score: number;
  temperature: "quente" | "morno" | "frio";
  status: CoachingStatus;
  lost_reason: string | null;
  admin_notes: string | null;
  contacted_at: string | null;
  created_at: string;
  updated_at: string;
  // Só para quem já tem conta no app:
  premium: { active: boolean; source: string | null } | null;
  total_workouts: number | null;
  last_workout_at: string | null;
};

export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;

    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const [{ data: settings }, { data: rows, error }] = await Promise.all([
      supabase.from("coaching_settings").select("applications_open").eq("id", true).maybeSingle(),
      supabase
        .from("coaching_applications")
        .select(
          "id, user_id, source, name, email, whatsapp, best_contact_time, answers, score, temperature, status, lost_reason, admin_notes, contacted_at, created_at, updated_at"
        )
        .order("created_at", { ascending: false })
        .limit(500)
    ]);

    if (error) {
      logError("ADMIN COACHING", "Falha ao listar aplicações", { error: error.message });
      return jsonError("Não foi possível carregar os leads.", 500);
    }

    const applications = (rows ?? []) as Omit<AdminCoachingApplication, "premium" | "total_workouts" | "last_workout_at">[];
    const userIds = Array.from(new Set(applications.map((a) => a.user_id).filter((id): id is string => Boolean(id))));

    // Para quem já usa o app: Premium ativo? Quantos treinos? Último treino?
    const enrich = new Map<string, { premium: { active: boolean; source: string | null }; total: number; last: string | null }>();
    await Promise.all(
      userIds.map(async (userId) => {
        const [summary, countResult, lastResult] = await Promise.all([
          getSubscriptionSummary(userId).catch(() => null),
          supabase.from("workout_session_logs").select("id", { count: "exact", head: true }).eq("user_id", userId),
          supabase
            .from("workout_session_logs")
            .select("completed_at")
            .eq("user_id", userId)
            .order("completed_at", { ascending: false })
            .limit(1)
        ]);
        enrich.set(userId, {
          premium: { active: Boolean(summary?.isPremium), source: summary?.isPremium ? String(summary.source) : null },
          total: countResult.count ?? 0,
          last: (lastResult.data?.[0] as { completed_at?: string } | undefined)?.completed_at ?? null
        });
      })
    );

    const result: AdminCoachingApplication[] = applications.map((a) => {
      const extra = a.user_id ? enrich.get(a.user_id) : undefined;
      return {
        ...a,
        premium: extra?.premium ?? null,
        total_workouts: extra ? extra.total : null,
        last_workout_at: extra?.last ?? null
      };
    });

    return jsonSuccess({ open: settings?.applications_open !== false, applications: result });
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no GET", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível carregar os leads.", 500);
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;

    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

    // Abrir/fechar inscrições
    if (typeof body.applications_open === "boolean") {
      const { error } = await supabase
        .from("coaching_settings")
        .upsert({ id: true, applications_open: body.applications_open, updated_at: new Date().toISOString() });
      if (error) return jsonError("Não foi possível salvar.", 500);
      logInfo("ADMIN COACHING", "Inscrições alteradas", { open: body.applications_open });
      return jsonSuccess({ open: body.applications_open });
    }

    const id = typeof body.id === "string" ? body.id : "";
    if (!id) return jsonError("Lead não informado.", 400);

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (body.status !== undefined) {
      if (typeof body.status !== "string" || !COACHING_STATUSES.includes(body.status as CoachingStatus)) {
        return jsonError("Status inválido.", 400);
      }
      patch.status = body.status;
      if (body.status === "em_conversa") patch.contacted_at = new Date().toISOString();
    }
    if (body.admin_notes !== undefined) {
      patch.admin_notes = typeof body.admin_notes === "string" ? body.admin_notes.slice(0, 4000) : null;
    }
    if (body.lost_reason !== undefined) {
      patch.lost_reason = typeof body.lost_reason === "string" ? body.lost_reason.slice(0, 200) : null;
    }
    if (body.mark_contacted === true) patch.contacted_at = new Date().toISOString();

    const { data, error } = await supabase
      .from("coaching_applications")
      .update(patch)
      .eq("id", id)
      .select("id, status, admin_notes, lost_reason, contacted_at, updated_at")
      .single();

    if (error) {
      logError("ADMIN COACHING", "Falha ao atualizar lead", { error: error.message, id });
      return jsonError("Não foi possível salvar.", 500);
    }

    return jsonSuccess(data);
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no PATCH", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível salvar.", 500);
  }
}
