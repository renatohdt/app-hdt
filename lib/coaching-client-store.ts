import "server-only";

import type { AppCoachingInfo } from "@/lib/app-workout";
import { logWarn } from "@/lib/server-logger";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

// Aluno da consultoria (tabela coaching_clients, lida só pelo servidor).
// Decide se o app mostra o treino do Renato ou o treino do app.

export type CoachingClientRow = {
  id: string;
  user_id: string;
  application_id: string | null;
  program_id: string | null;
  status: "active" | "ended";
  starts_on: string;
  ends_on: string;
  view_source: "coaching" | "app";
  end_notice_seen_at: string | null;
};

const COLUMNS =
  "id, user_id, application_id, program_id, status, starts_on, ends_on, view_source, end_notice_seen_at";

/** Data de hoje em São Paulo (AAAA-MM-DD): o plano vale até o fim do último dia. */
export function todayInSaoPaulo(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(now);
}

/** Registro mais recente da pessoa na consultoria (ativo primeiro). null = nunca foi aluno. */
export async function getCoachingClient(userId: string): Promise<CoachingClientRow | null> {
  const admin = createSupabaseAdminClient();
  if (!admin) return null;
  const { data, error } = await admin
    .from("coaching_clients")
    .select(COLUMNS)
    .eq("user_id", userId)
    .order("status", { ascending: true }) // 'active' vem antes de 'ended'
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) {
    // Falha aqui não pode derrubar o treino de quem não é aluno.
    logWarn("COACHING", "Falha ao ler aluno da consultoria", { user_id: userId, error: error.message });
    return null;
  }
  return ((data ?? [])[0] as CoachingClientRow | undefined) ?? null;
}

/** Plano valendo hoje e com treino liberado. */
export function isCoachingActive(client: CoachingClientRow | null, today = todayInSaoPaulo()): boolean {
  return Boolean(
    client && client.status === "active" && client.program_id && client.starts_on <= today && client.ends_on >= today
  );
}

/** Consultoria já acabou (encerrada pelo Renato ou plano vencido). */
export function isCoachingEnded(client: CoachingClientRow | null, today = todayInSaoPaulo()): boolean {
  return Boolean(client && (client.status === "ended" || client.ends_on < today));
}

export async function hasActiveCoaching(userId: string): Promise<boolean> {
  return isCoachingActive(await getCoachingClient(userId));
}

/**
 * O que a tela precisa saber. null = não é nem foi aluno: nada muda no app.
 * hasAppWorkout: já criou treino no app. Sem isso, nada sobre "Treino do App"
 * pode aparecer durante a consultoria.
 */
export function resolveCoachingInfo(
  client: CoachingClientRow | null,
  input: { isPremium: boolean; hasAppWorkout: boolean }
): AppCoachingInfo | null {
  if (isCoachingActive(client)) {
    const canSwitch = input.isPremium && input.hasAppWorkout;
    return {
      status: "active",
      source: canSwitch && client!.view_source === "app" ? "app" : "coaching",
      canSwitch,
      hasAppWorkout: input.hasAppWorkout,
      showEndNotice: false
    };
  }
  if (isCoachingEnded(client)) {
    return {
      status: "ended",
      source: "app",
      canSwitch: false,
      hasAppWorkout: input.hasAppWorkout,
      showEndNotice: !client!.end_notice_seen_at
    };
  }
  return null;
}
