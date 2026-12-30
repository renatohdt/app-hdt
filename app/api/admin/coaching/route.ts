import { COACHING_STATUSES, type CoachingStatus } from "@/lib/coaching";
import { todayInSaoPaulo } from "@/lib/coaching-client-store";
import { daysBetween, type CoachingStudentRow, type StudentPayment, type StudentPhase } from "@/lib/coaching-students";
import { findAccountIdsByEmail } from "@/lib/coaching-accounts";
import { requireAdminUser } from "@/lib/server-auth";
import { logError, logInfo } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { getSubscriptionSummary } from "@/lib/subscription";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// CRM da consultoria no admin.
// GET   /api/admin/coaching → { open, today, applications[], students[] }
//       applications = leads (com Premium e treinos de quem já usa o app)
//       students     = alunos e ex-alunos, com plano, treino e frequência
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
  /** Conta ligada ao lead ou achada pelo e-mail informado. */
  has_account: boolean;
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

    const applications = (rows ?? []) as Omit<AdminCoachingApplication, "has_account" | "premium" | "total_workouts" | "last_workout_at">[];
    const idsByEmail = await findAccountIdsByEmail(supabase, applications.filter((a) => !a.user_id).map((a) => a.email));
    const accountOf = (a: { user_id: string | null; email: string | null }) =>
      a.user_id ?? idsByEmail.get(a.email?.trim().toLowerCase() ?? "") ?? null;
    const userIds = Array.from(new Set(applications.map(accountOf).filter((id): id is string => Boolean(id))));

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
      const accountId = accountOf(a);
      const extra = accountId ? enrich.get(accountId) : undefined;
      return {
        ...a,
        has_account: Boolean(accountId),
        premium: extra?.premium ?? null,
        total_workouts: extra ? extra.total : null,
        last_workout_at: extra?.last ?? null
      };
    });

    const today = todayInSaoPaulo();
    const students = await listStudents(supabase, applications, today);

    return jsonSuccess({ open: settings?.applications_open !== false, today, applications: result, students });
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no GET", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível carregar os leads.", 500);
  }
}

type ClientRow = {
  application_id: string | null;
  user_id: string;
  program_id: string | null;
  status: "active" | "ended";
  starts_on: string;
  ends_on: string;
  program: { ends_on: string | null } | null;
};

/** Alunos e ex-alunos: quem tem plano, mais quem está na etapa "Alunos" sem treino liberado. */
async function listStudents(
  supabase: NonNullable<ReturnType<typeof createSupabaseAdminClient>>,
  applications: { id: string; user_id: string | null; name: string; whatsapp: string; status: CoachingStatus }[],
  today: string
): Promise<CoachingStudentRow[]> {
  const paymentsResult = await supabase
    .from("coaching_payments")
    .select("application_id, client_id, status, installments_paid, installments_total, stopped_by_admin")
    .not("paid_at", "is", null)
    .order("created_at", { ascending: false })
    .limit(1000);
  if (paymentsResult.error) throw new Error(paymentsResult.error.message);
  // Só o pagamento mais recente de cada pessoa.
  const paymentByApplication = new Map<string, StudentPayment>();
  for (const row of paymentsResult.data ?? []) {
    if (!row.application_id || paymentByApplication.has(row.application_id)) continue;
    paymentByApplication.set(row.application_id, {
      status: row.status,
      paid: row.installments_paid,
      total: row.installments_total,
      unused: !row.client_id,
      stopped_by_admin: row.stopped_by_admin
    });
  }

  const { data, error } = await supabase
    .from("coaching_clients")
    .select("application_id, user_id, program_id, status, starts_on, ends_on, program:programs(ends_on)")
    .order("status", { ascending: true }) // 'active' antes de 'ended'
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) throw new Error(error.message);

  // Só o plano que vale para cada aplicação: o ativo ou, sem ele, o mais recente.
  const clientByApplication = new Map<string, ClientRow>();
  for (const row of (data ?? []) as unknown as ClientRow[]) {
    if (row.application_id && !clientByApplication.has(row.application_id)) clientByApplication.set(row.application_id, row);
  }

  return Promise.all(
    applications
      .filter((a) => a.status === "aluno" || clientByApplication.has(a.id))
      .map(async (application) => {
        const client = clientByApplication.get(application.id) ?? null;
        const userId = client?.user_id ?? application.user_id;
        let days: string[] = [];
        if (userId) {
          const logs = await supabase
            .from("workout_session_logs")
            .select("completed_at")
            .eq("user_id", userId)
            .order("completed_at", { ascending: false })
            .limit(7); // 1 treino por dia: cobre a última semana
          if (logs.error) throw new Error(logs.error.message);
          days = (logs.data ?? []).map((l) => todayInSaoPaulo(new Date(l.completed_at as string)));
        }

        let phase: StudentPhase;
        if (!client) phase = "no_workout";
        else if (client.status === "ended") phase = "ended";
        else if (client.ends_on < today) phase = "expired";
        else if (!client.program_id) phase = "no_workout";
        else phase = client.starts_on > today ? "scheduled" : "active";

        return {
          application_id: application.id,
          name: application.name,
          whatsapp: application.whatsapp,
          phase,
          plan_starts_on: client?.starts_on ?? null,
          plan_ends_on: client?.ends_on ?? null,
          workout_ends_on: client?.program?.ends_on ?? null,
          last_training_day: days[0] ?? null,
          trainings_last_7_days: days.filter((day) => daysBetween(day, today) < 7).length,
          payment: paymentByApplication.get(application.id) ?? null
        };
      })
  );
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
