import { recordAdminAuditLog } from "@/lib/admin-audit";
import { todayInSaoPaulo } from "@/lib/coaching-client-store";
import { findAccountIdsByEmail } from "@/lib/coaching-accounts";
import { requireAdminUser } from "@/lib/server-auth";
import { logError } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import type { StoredSession } from "@/lib/workout-builder";

export const dynamic = "force-dynamic";

// Transforma o lead em aluno e controla o plano dele.
// GET   ?application_id=...                                   → situação do lead
// POST  { application_id, email?, program_id, starts_on, ends_on }  libera o treino no app
// PATCH { id, program_id?, starts_on?, ends_on?, end? }        troca treino/datas ou encerra

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AdminCoachingClient = {
  account: { id: string; name: string; email: string | null } | null;
  client: {
    id: string;
    program_id: string | null;
    program_title: string | null;
    status: "active" | "ended";
    starts_on: string;
    ends_on: string;
    /** scheduled = começa no futuro; expired = o plano venceu. */
    phase: "scheduled" | "active" | "expired" | "ended";
    sessions_done: number;
    last_session_at: string | null;
  } | null;
  today: string;
  /** Pagou e este pagamento ainda não virou plano. */
  unused_payment: boolean;
};


type Supabase = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;

/** Pagamento confirmado que ainda não foi usado em nenhum plano. */
function unusedPayments(supabase: Supabase, applicationId: string) {
  return supabase
    .from("coaching_payments")
    .select("id")
    .eq("application_id", applicationId)
    .is("client_id", null)
    .not("paid_at", "is", null)
    .in("status", ["paid", "active", "past_due"]);
}

/** Liga o pagamento ao plano que ele liberou. Falha aqui não desfaz a liberação. */
async function usePayments(supabase: Supabase, applicationId: string, clientId: string) {
  const { error } = await supabase
    .from("coaching_payments")
    .update({ client_id: clientId, updated_at: new Date().toISOString() })
    .eq("application_id", applicationId)
    .is("client_id", null)
    .not("paid_at", "is", null);
  if (error) logError("ADMIN COACHING", "Falha ao ligar pagamento ao plano", { client_id: clientId, error: error.message });
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function datesProblem(startsOn: unknown, endsOn: unknown): string | null {
  if (!isDate(startsOn) || !isDate(endsOn)) return "Informe o início e o fim do plano.";
  if (endsOn < startsOn) return "O fim do plano precisa ser depois do início.";
  return null;
}

/** O treino precisa ser deste lead e ter pelo menos um exercício. */
async function programProblem(supabase: Supabase, programId: unknown, applicationId: string): Promise<string | null> {
  if (typeof programId !== "string" || !UUID.test(programId)) return "Escolha o treino que vai ser liberado.";
  const { data, error } = await supabase
    .from("programs")
    .select("id, content")
    .eq("id", programId)
    .eq("kind", "coaching")
    .eq("application_id", applicationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return "Treino não encontrado para este aluno.";
  const content = data.content as { weeks?: { sessions?: StoredSession[] }[] } | null;
  const sessions = content?.weeks?.[0]?.sessions ?? [];
  return sessions.some((s) => (s.exercises ?? []).length > 0) ? null : "Esse treino ainda está vazio. Monte e salve antes de liberar.";
}

async function readLead(supabase: Supabase, applicationId: string) {
  const { data, error } = await supabase
    .from("coaching_applications")
    .select("id, name, email, user_id, status")
    .eq("id", applicationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: string; name: string; email: string | null; user_id: string | null; status: string } | null;
}

async function readAccount(
  supabase: Supabase,
  filter: { id?: string | null; email?: string | null }
): Promise<AdminCoachingClient["account"]> {
  const email = filter.email?.trim().toLowerCase();
  const id = filter.id || (email ? (await findAccountIdsByEmail(supabase, [email])).get(email) : null);
  if (!id) return null;

  // Nome em public.users; e-mail na área de login (auth.users).
  const [profile, login] = await Promise.all([
    supabase.from("users").select("id, name").eq("id", id).is("deleted_at", null).maybeSingle(),
    supabase.auth.admin.getUserById(id)
  ]);
  if (profile.error) throw new Error(profile.error.message);
  if (!profile.data) return null;
  return { id, name: profile.data.name as string, email: login.data?.user?.email ?? null };
}

export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const applicationId = new URL(request.url).searchParams.get("application_id") ?? "";
    if (!UUID.test(applicationId)) return jsonError("Lead não informado.", 400);
    const lead = await readLead(supabase, applicationId);
    if (!lead) return jsonError("Lead não encontrado.", 404);

    const [account, unused, clientResult] = await Promise.all([
      readAccount(supabase, { id: lead.user_id, email: lead.email }),
      unusedPayments(supabase, applicationId),
      supabase
        .from("coaching_clients")
        .select("id, user_id, program_id, status, starts_on, ends_on, program:programs(title)")
        .eq("application_id", applicationId)
        .order("status", { ascending: true })
        .order("created_at", { ascending: false })
        .limit(1)
    ]);
    if (clientResult.error) throw new Error(clientResult.error.message);
    if (unused.error) throw new Error(unused.error.message);

    const row = clientResult.data?.[0] as unknown as
      | {
          id: string;
          user_id: string;
          program_id: string | null;
          status: "active" | "ended";
          starts_on: string;
          ends_on: string;
          program: { title: string } | null;
        }
      | undefined;

    let client: AdminCoachingClient["client"] = null;
    if (row) {
      const today = todayInSaoPaulo();
      // Só sessões de treinos da consultoria (os do app não têm program_id).
      const sessions = await supabase
        .from("workout_session_logs")
        .select("completed_at", { count: "exact" })
        .eq("user_id", row.user_id)
        .not("program_id", "is", null)
        .gte("completed_at", `${row.starts_on}T00:00:00-03:00`)
        .order("completed_at", { ascending: false })
        .limit(1);
      client = {
        id: row.id,
        program_id: row.program_id,
        program_title: row.program?.title ?? null,
        status: row.status,
        starts_on: row.starts_on,
        ends_on: row.ends_on,
        phase:
          row.status === "ended" ? "ended" : row.ends_on < today ? "expired" : row.starts_on > today ? "scheduled" : "active",
        sessions_done: sessions.count ?? 0,
        last_session_at: (sessions.data?.[0]?.completed_at as string | undefined) ?? null
      };
    }
    return jsonSuccess({ account, client, today: todayInSaoPaulo(), unused_payment: Boolean(unused.data?.length) } satisfies AdminCoachingClient);
  } catch (error) {
    logError("ADMIN COACHING", "Erro ao carregar aluno", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível carregar os dados do aluno.", 500);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const applicationId = typeof body.application_id === "string" ? body.application_id : "";
    if (!UUID.test(applicationId)) return jsonError("Lead não informado.", 400);
    const problem = datesProblem(body.starts_on, body.ends_on);
    if (problem) return jsonError(problem, 400);

    const lead = await readLead(supabase, applicationId);
    if (!lead) return jsonError("Lead não encontrado.", 404);

    const typedEmail = typeof body.email === "string" ? body.email.trim() : "";
    const account = await readAccount(supabase, typedEmail ? { email: typedEmail } : { id: lead.user_id, email: lead.email });
    if (!account) {
      return jsonError("Não achei uma conta no app com esse e-mail. Peça para a pessoa criar a conta e confira o e-mail.", 404);
    }

    const invalidProgram = await programProblem(supabase, body.program_id, applicationId);
    if (invalidProgram) return jsonError(invalidProgram, 400);

    const now = new Date().toISOString();
    // Plano antigo que venceu sem ser encerrado: fecha para poder abrir o novo.
    const { error: closeError } = await supabase
      .from("coaching_clients")
      .update({ status: "ended", updated_at: now })
      .eq("user_id", account.id)
      .eq("status", "active")
      .lt("ends_on", todayInSaoPaulo());
    if (closeError) throw new Error(closeError.message);

    const { data, error } = await supabase
      .from("coaching_clients")
      .insert({
        user_id: account.id,
        application_id: applicationId,
        program_id: body.program_id,
        starts_on: body.starts_on,
        ends_on: body.ends_on
      })
      .select("id")
      .single();
    if (error) {
      if (error.code === "23505") return jsonError("Essa conta já tem uma consultoria ativa.", 409);
      throw new Error(error.message);
    }

    await usePayments(supabase, applicationId, data.id as string);

    // Liga o lead e o treino à conta (o treino some junto se a conta for excluída).
    const [leadUpdate, programUpdate] = await Promise.all([
      supabase
        .from("coaching_applications")
        .update({ status: "aluno", user_id: account.id, updated_at: now })
        .eq("id", applicationId),
      supabase.from("programs").update({ owner_user_id: account.id }).eq("application_id", applicationId).eq("kind", "coaching")
    ]);
    if (leadUpdate.error || programUpdate.error) {
      logError("ADMIN COACHING", "Aluno criado, mas falhou ao ligar lead/treino", {
        client_id: data.id,
        error: leadUpdate.error?.message ?? programUpdate.error?.message
      });
    }

    await recordAdminAuditLog({
      adminId: admin.user?.id ?? "unknown-admin",
      adminEmail: admin.user?.email ?? null,
      action: "program_created",
      targetType: "coaching_client",
      targetId: data.id as string,
      metadata: { application_id: applicationId, program_id: body.program_id, starts_on: body.starts_on, ends_on: body.ends_on }
    });
    return jsonSuccess({ id: data.id as string });
  } catch (error) {
    logError("ADMIN COACHING", "Erro ao liberar aluno", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível liberar o treino.", 500);
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const id = typeof body.id === "string" ? body.id : "";
    if (!UUID.test(id)) return jsonError("Aluno não informado.", 400);
    const { data: current, error: readError } = await supabase
      .from("coaching_clients")
      .select("id, application_id, status, starts_on, ends_on")
      .eq("id", id)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!current) return jsonError("Aluno não encontrado.", 404);
    if (current.status !== "active") return jsonError("Essa consultoria já foi encerrada.", 409);

    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (body.end === true) {
      patch.status = "ended";
    } else {
      const startsOn = body.starts_on ?? current.starts_on;
      const endsOn = body.ends_on ?? current.ends_on;
      const problem = datesProblem(startsOn, endsOn);
      if (problem) return jsonError(problem, 400);
      patch.starts_on = startsOn;
      patch.ends_on = endsOn;
      // Plano prorrogado depois do aviso de fim: o próximo fim avisa de novo.
      if ((endsOn as string) >= todayInSaoPaulo()) patch.end_notice_seen_at = null;
      if (body.program_id !== undefined) {
        const invalid = await programProblem(supabase, body.program_id, current.application_id as string);
        if (invalid) return jsonError(invalid, 400);
        patch.program_id = body.program_id;
        // Treino novo do Renato: o aluno volta a ver o dele primeiro.
        patch.view_source = "coaching";
      }
    }

    const { error } = await supabase.from("coaching_clients").update(patch).eq("id", id);
    if (error) throw new Error(error.message);
    // Prorrogou o plano: o pagamento da renovação foi usado.
    if (current.application_id && typeof patch.ends_on === "string" && patch.ends_on > (current.ends_on as string)) {
      await usePayments(supabase, current.application_id as string, id);
    }

    await recordAdminAuditLog({
      adminId: admin.user?.id ?? "unknown-admin",
      adminEmail: admin.user?.email ?? null,
      action: "program_updated",
      targetType: "coaching_client",
      targetId: id,
      metadata: { ended: body.end === true, program_id: body.program_id ?? null, starts_on: patch.starts_on, ends_on: patch.ends_on }
    });
    return jsonSuccess({ ok: true });
  } catch (error) {
    logError("ADMIN COACHING", "Erro ao salvar aluno", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível salvar.", 500);
  }
}
