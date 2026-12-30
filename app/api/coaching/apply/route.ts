import {
  missingCoachingAnswers,
  normalizeWhatsapp,
  sanitizeCoachingAnswers,
  scoreCoachingLead
} from "@/lib/coaching";
import { enforceRateLimit, getRequestFingerprint } from "@/lib/rate-limit";
import { getAuthenticatedUser } from "@/lib/server-auth";
import { logError, logInfo } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// Aplicação para a consultoria do Renato.
//
// GET  /api/coaching/apply → { open, alreadyApplied, loggedIn }
//   open: inscrições abertas? (fechadas = vira lista de espera)
//   alreadyApplied: o usuário logado já tem uma aplicação em andamento
// POST /api/coaching/apply → grava a aplicação (com ou sem conta)
//   Do app (logado): nome e e-mail vêm da conta.
//   Da página pública, sem login: nome e e-mail vêm do formulário. Objetivo,
//   local e dias vêm do questionário do app, quando a pessoa cria a conta.
//   Devolve application_id para ligar a conta nova a esta aplicação.
// Só o servidor grava (a tabela não tem policy de acesso direto).

const OPEN_STATUSES = ["nova", "em_conversa", "aprovada"];

async function readApplicationsOpen(supabase: NonNullable<ReturnType<typeof createSupabaseAdminClient>>) {
  const { data } = await supabase.from("coaching_settings").select("applications_open").eq("id", true).maybeSingle();
  return data?.applications_open !== false;
}

export async function GET(request: Request) {
  const supabase = createSupabaseAdminClient();
  if (!supabase) return jsonError("Serviço indisponível.", 500);

  const open = await readApplicationsOpen(supabase);
  const user = await getAuthenticatedUser(request);
  let alreadyApplied = false;

  if (user) {
    const { data } = await supabase
      .from("coaching_applications")
      .select("id")
      .eq("user_id", user.id)
      .in("status", OPEN_STATUSES)
      .limit(1);
    alreadyApplied = Boolean(data?.length);
  }

  return jsonSuccess({ open, alreadyApplied, loggedIn: Boolean(user) });
}

export async function POST(request: Request) {
  try {
    // Até 5 envios por hora por conexão (evita spam e robôs).
    const fingerprint = getRequestFingerprint(request, "anon");
    const limit = enforceRateLimit(`coaching-apply:${fingerprint}`, 5, 60 * 60 * 1000);
    if (!limit.allowed) {
      return jsonError("Muitas tentativas. Tente de novo mais tarde.", 429);
    }

    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Serviço indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const user = await getAuthenticatedUser(request);
    const source: "app" | "site" = user ? "app" : "site";

    if (body.contact_consent !== true) {
      return jsonError("Para continuar, autorize o contato pelo WhatsApp.", 400);
    }

    const whatsapp = normalizeWhatsapp(body.whatsapp);
    if (!whatsapp) {
      return jsonError("Confira seu WhatsApp com DDD (ex.: 11 91234-5678).", 400);
    }

    const answers = sanitizeCoachingAnswers(body.answers, source);
    const missing = missingCoachingAnswers(answers);
    if (missing.length) {
      return jsonError("Responda todas as perguntas para enviar.", 400);
    }

    let name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
    let email = typeof body.email === "string" ? body.email.trim().toLowerCase().slice(0, 120) : "";

    if (user) {
      const { data: userRow } = await supabase.from("users").select("name").eq("id", user.id).maybeSingle();
      name = (typeof userRow?.name === "string" && userRow.name.trim()) || name || "Usuário do app";
      email = user.email ?? email;
    } else {
      if (!name) return jsonError("Informe seu nome.", 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return jsonError("Informe um e-mail válido.", 400);
    }

    const open = await readApplicationsOpen(supabase);
    const { score, temperature } = scoreCoachingLead(answers);
    const bestContactTime =
      typeof body.best_contact_time === "string" ? body.best_contact_time.trim().slice(0, 60) || null : null;

    // Inscrições fechadas: guarda do mesmo jeito, marcado como lista de espera.
    const storedAnswers = open ? answers : { ...answers, waitlist: true };

    // Já existe uma aplicação em andamento (mesma conta ou mesmo WhatsApp)?
    // Atualiza as respostas em vez de criar outra linha.
    let existingQuery = supabase
      .from("coaching_applications")
      .select("id, user_id, email")
      .in("status", OPEN_STATUSES)
      .order("created_at", { ascending: false })
      .limit(1);
    existingQuery = user
      ? existingQuery.or(`user_id.eq.${user.id},whatsapp.eq.${whatsapp}`)
      : existingQuery.eq("whatsapp", whatsapp);
    const { data: existing } = await existingQuery;
    const current = existing?.[0] as { id: string; user_id: string | null; email: string | null } | undefined;

    // Sem login não mexe na identidade de um lead que já está ligado a uma conta.
    const keepIdentity = !user && Boolean(current?.user_id);
    const row = {
      ...(keepIdentity ? {} : { user_id: user?.id ?? null, source, name, email: email || null }),
      whatsapp,
      best_contact_time: bestContactTime,
      answers: storedAnswers,
      score,
      temperature,
      contact_consent: true,
      updated_at: new Date().toISOString()
    };

    const result = current
      ? await supabase.from("coaching_applications").update(row).eq("id", current.id).select("id").single()
      : await supabase.from("coaching_applications").insert({ ...row, name, whatsapp }).select("id").single();

    if (result.error) {
      logError("COACHING", "Falha ao gravar aplicação", { error: result.error.message, source });
      return jsonError("Não foi possível enviar agora. Tente de novo.", 500);
    }

    logInfo("COACHING", "Aplicação recebida", {
      application_id: result.data?.id,
      source,
      temperature,
      waitlist: !open,
      updated: Boolean(current)
    });

    // O id só volta para quem fez a aplicação (nova, ou a mesma com o mesmo e-mail):
    // saber o WhatsApp de alguém não basta para ligar outra conta ao lead dele.
    const canLink = !user && (!current || (!current.user_id && current.email === email));
    return jsonSuccess({ application_id: canLink ? (result.data?.id ?? null) : null, waitlist: !open }, 201);
  } catch (error) {
    logError("COACHING", "Erro inesperado na aplicação", {
      error: error instanceof Error ? error.message : String(error)
    });
    return jsonError("Não foi possível enviar agora. Tente de novo.", 500);
  }
}
