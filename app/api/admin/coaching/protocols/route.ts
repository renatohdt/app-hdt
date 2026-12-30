import { randomUUID } from "node:crypto";
import { recordAdminAuditLog } from "@/lib/admin-audit";
import { todayInSaoPaulo } from "@/lib/coaching-client-store";
import { requireAdminUser } from "@/lib/server-auth";
import { logError } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { sanitizeSessions, storedSessionsProblem, type StoredSession } from "@/lib/workout-builder";

export const dynamic = "force-dynamic";

// Protocolos de treino da consultoria (tabela programs, kind coaching/template).
// GET   ?id=...              → um protocolo ou modelo, com os treinos
// GET   ?application_id=...  → protocolos do lead + tudo que pode servir de base
// POST  { application_id, source_id? }  cria protocolo (vazio ou copiado)
// POST  { template_from, title }        salva um protocolo como modelo
// PATCH { id, title, starts_on, ends_on, sessions }  salva a montagem
//
// Nada daqui aparece para o aluno: tudo fica como 'draft' e só o servidor lê.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 24 * 60 * 60 * 1000;

export type ProtocolSummary = {
  id: string;
  kind: "coaching" | "template";
  title: string;
  application_id: string | null;
  student: string | null;
  workouts: number;
  updated_at: string;
};

export type ProtocolDetail = {
  id: string;
  application_id: string | null;
  kind: "coaching" | "template";
  title: string;
  student: string | null;
  starts_on: string | null;
  ends_on: string | null;
  updated_at: string;
  sessions: StoredSession[];
  /** Liberado agora para um aluno: o que for salvo aparece na hora no app. */
  live: boolean;
};

type ProtocolRow = {
  id: string;
  kind: "coaching" | "template";
  title: string;
  application_id: string | null;
  starts_on: string | null;
  ends_on: string | null;
  updated_at: string;
  sessions_per_week: number;
  duration_weeks: number;
  content: { weeks?: { sessions?: StoredSession[] }[] } | null;
  application: { name: string } | null;
};

const COLUMNS =
  "id, kind, title, application_id, starts_on, ends_on, updated_at, sessions_per_week, duration_weeks, content, application:coaching_applications(name)";

function readSessions(content: ProtocolRow["content"]): StoredSession[] {
  const sessions = content?.weeks?.[0]?.sessions;
  return Array.isArray(sessions) ? sessions : [];
}

function toContent(sessions: StoredSession[]) {
  return { weeks: [{ week: 1, label: "", sessions }] };
}

function toSummary(row: ProtocolRow): ProtocolSummary {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    application_id: row.application_id,
    student: row.application?.name ?? null,
    workouts: readSessions(row.content).length,
    updated_at: row.updated_at
  };
}

function cleanTitle(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 120) : "";
}

/** undefined = data inválida; null = sem data. */
function parseDate(value: unknown): string | null | undefined {
  if (value === null || value === "" || value === undefined) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : undefined;
}

export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");

    if (id) {
      if (!UUID.test(id)) return jsonError("Protocolo não encontrado.", 404);
      const { data, error } = await supabase
        .from("programs")
        .select(COLUMNS)
        .eq("id", id)
        .in("kind", ["coaching", "template"])
        .maybeSingle();
      if (error) {
        logError("ADMIN COACHING", "Falha ao carregar protocolo", { error: error.message, id });
        return jsonError("Não foi possível carregar o protocolo.", 500);
      }
      if (!data) return jsonError("Protocolo não encontrado.", 404);
      const row = data as unknown as ProtocolRow;
      const { count: liveCount } = await supabase
        .from("coaching_clients")
        .select("id", { count: "exact", head: true })
        .eq("program_id", id)
        .eq("status", "active")
        .gte("ends_on", todayInSaoPaulo());
      const detail: ProtocolDetail = {
        id: row.id,
        application_id: row.application_id,
        kind: row.kind,
        title: row.title,
        student: row.application?.name ?? null,
        starts_on: row.starts_on,
        ends_on: row.ends_on,
        updated_at: row.updated_at,
        sessions: readSessions(row.content),
        live: (liveCount ?? 0) > 0
      };
      return jsonSuccess(detail);
    }

    const applicationId = searchParams.get("application_id") ?? "";
    if (!UUID.test(applicationId)) return jsonError("Lead não informado.", 400);

    const { data, error } = await supabase
      .from("programs")
      .select(COLUMNS)
      .in("kind", ["coaching", "template"])
      .order("updated_at", { ascending: false })
      .limit(200);
    if (error) {
      logError("ADMIN COACHING", "Falha ao listar protocolos", { error: error.message });
      return jsonError("Não foi possível carregar os treinos.", 500);
    }

    const all = (data as unknown as ProtocolRow[]).map(toSummary);
    return jsonSuccess({
      protocols: all.filter((p) => p.kind === "coaching" && p.application_id === applicationId),
      sources: all.filter((p) => p.workouts > 0)
    });
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no GET de protocolos", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível carregar os treinos.", 500);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const isTemplate = body.template_from !== undefined;
    const sourceId = isTemplate ? body.template_from : body.source_id;

    let source: ProtocolRow | null = null;
    if (isTemplate || sourceId) {
      if (typeof sourceId !== "string" || !UUID.test(sourceId)) return jsonError("Treino de origem inválido.", 400);
      const { data, error } = await supabase
        .from("programs")
        .select(COLUMNS)
        .eq("id", sourceId)
        .in("kind", ["coaching", "template"])
        .maybeSingle();
      if (error) {
        logError("ADMIN COACHING", "Falha ao ler treino de origem", { error: error.message });
        return jsonError("Não foi possível copiar o treino.", 500);
      }
      if (!data) return jsonError("Treino de origem não encontrado.", 404);
      source = data as unknown as ProtocolRow;
    }

    let title: string;
    let applicationId: string | null = null;
    let ownerUserId: string | null = null;

    if (isTemplate) {
      title = cleanTitle(body.title);
      if (!title) return jsonError("Dê um nome para o modelo.", 400);
    } else {
      const requested = typeof body.application_id === "string" ? body.application_id : "";
      if (!UUID.test(requested)) return jsonError("Lead não informado.", 400);
      const { data: lead, error } = await supabase
        .from("coaching_applications")
        .select("id, name, user_id")
        .eq("id", requested)
        .maybeSingle();
      if (error) {
        logError("ADMIN COACHING", "Falha ao ler lead", { error: error.message });
        return jsonError("Não foi possível criar o treino.", 500);
      }
      if (!lead) return jsonError("Lead não encontrado.", 404);
      applicationId = lead.id as string;
      ownerUserId = (lead.user_id as string | null) ?? null;
      title = `Treino de ${String(lead.name).trim().split(/\s+/)[0]}`;
    }

    const sessions = source ? sanitizeSessions(readSessions(source.content)) : [];
    const { data, error } = await supabase
      .from("programs")
      .insert({
        slug: `${isTemplate ? "modelo" : "aluno"}-${randomUUID()}`,
        kind: isTemplate ? "template" : "coaching",
        status: "draft",
        title,
        goal: "consultoria",
        price_cents: 0,
        duration_weeks: 12,
        sessions_per_week: Math.max(1, sessions.length),
        application_id: applicationId,
        owner_user_id: ownerUserId,
        content: toContent(sessions)
      })
      .select("id")
      .single();
    if (error) {
      logError("ADMIN COACHING", "Falha ao criar protocolo", { error: error.message });
      return jsonError(isTemplate ? "Não foi possível salvar o modelo." : "Não foi possível criar o treino.", 500);
    }

    await recordAdminAuditLog({
      adminId: admin.user?.id ?? "unknown-admin",
      adminEmail: admin.user?.email ?? null,
      action: "program_created",
      targetType: isTemplate ? "coaching_template" : "coaching_protocol",
      targetId: data.id as string,
      metadata: { application_id: applicationId, source_id: source?.id ?? null }
    });

    return jsonSuccess({ id: data.id as string });
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no POST de protocolos", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível criar o treino.", 500);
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
    if (!UUID.test(id)) return jsonError("Protocolo não informado.", 400);

    const title = cleanTitle(body.title);
    if (!title) return jsonError("Dê um nome para o protocolo.", 400);

    const startsOn = parseDate(body.starts_on);
    const endsOn = parseDate(body.ends_on);
    if (startsOn === undefined || endsOn === undefined) return jsonError("Data inválida.", 400);
    if (startsOn && endsOn && endsOn < startsOn) return jsonError("O fim precisa ser depois do início.", 400);

    // Sem a lista de treinos, não salva: evita apagar tudo por engano.
    if (!Array.isArray(body.sessions)) return jsonError("Treinos não informados.", 400);
    const problem = storedSessionsProblem(body.sessions as StoredSession[]);
    if (problem) return jsonError(problem, 400);
    const sessions = sanitizeSessions(body.sessions);

    const weeks =
      startsOn && endsOn ? Math.max(1, Math.round((Date.parse(endsOn) - Date.parse(startsOn)) / (7 * DAY_MS))) : 12;

    const { data, error } = await supabase
      .from("programs")
      .update({
        title,
        starts_on: startsOn,
        ends_on: endsOn,
        duration_weeks: weeks,
        sessions_per_week: Math.max(1, sessions.length),
        content: toContent(sessions),
        updated_at: new Date().toISOString()
      })
      .eq("id", id)
      .in("kind", ["coaching", "template"])
      .select("id, updated_at")
      .maybeSingle();
    if (error) {
      logError("ADMIN COACHING", "Falha ao salvar protocolo", { error: error.message, id });
      return jsonError("Não foi possível salvar o treino.", 500);
    }
    if (!data) return jsonError("Protocolo não encontrado.", 404);

    await recordAdminAuditLog({
      adminId: admin.user?.id ?? "unknown-admin",
      adminEmail: admin.user?.email ?? null,
      action: "program_updated",
      targetType: "coaching_protocol",
      targetId: id,
      metadata: { workouts: sessions.length }
    });

    return jsonSuccess(data);
  } catch (error) {
    logError("ADMIN COACHING", "Erro inesperado no PATCH de protocolos", { error: error instanceof Error ? error.message : String(error) });
    return jsonError("Não foi possível salvar o treino.", 500);
  }
}
