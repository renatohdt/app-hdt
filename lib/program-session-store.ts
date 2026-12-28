import { logWarn } from "@/lib/server-logger";
import type { WorkoutSessionLogEntry } from "@/lib/workout-sessions";

// Sessões concluídas de um PROGRAMA (consultoria / programa comprado).
// Ficam na mesma tabela workout_session_logs que os treinos da IA, mas com
// program_id no lugar de workout_id. Assim calendário, XP, conquistas e a
// contagem total de treinos continuam funcionando sem mudança.
// Fica num arquivo separado para não mexer no fluxo dos treinos da IA.

type SupabaseLike = {
  from: (table: string) => any;
};

type ProgramSessionRow = {
  id: string;
  program_id: string;
  workout_key: string | null;
  session_number: number;
  completed_at: string;
  created_at: string | null;
};

const SELECT_FIELDS = "id, program_id, workout_key, session_number, completed_at, created_at";

function mapRow(row: ProgramSessionRow): WorkoutSessionLogEntry {
  return {
    id: row.id,
    // O tipo do app espera um id de "treino": para programa usamos o id do programa.
    workoutId: row.program_id,
    workoutKey: row.workout_key ?? null,
    sessionNumber: row.session_number,
    status: "completed",
    completedAt: row.completed_at,
    createdAt: row.created_at ?? null
  };
}

/** Quantas sessões da semana (plan_cycle_id) já foram concluídas e qual foi a última. */
export async function getProgramWeekSessionStats(
  supabase: SupabaseLike,
  input: { userId: string; programId: string; planCycleId: string }
): Promise<{ completedSessions: number; lastLog: WorkoutSessionLogEntry | null; logs: WorkoutSessionLogEntry[] }> {
  const { data, error } = await supabase
    .from("workout_session_logs")
    .select(SELECT_FIELDS)
    .eq("user_id", input.userId)
    .eq("program_id", input.programId)
    .eq("plan_cycle_id", input.planCycleId)
    .order("session_number", { ascending: true });

  if (error) {
    logWarn("PROGRAM", "Falha ao ler sessões do programa", {
      user_id: input.userId,
      program_id: input.programId,
      error: error.message
    });
    return { completedSessions: 0, lastLog: null, logs: [] };
  }

  const logs = ((data ?? []) as ProgramSessionRow[]).map(mapRow);
  return {
    completedSessions: logs.length,
    lastLog: logs.length ? logs[logs.length - 1] : null,
    logs
  };
}

/**
 * Consultoria: o treino gira A → B → C → A até o plano acabar, sem "semana
 * concluída". Devolve quantas sessões da volta atual já foram feitas.
 */
export function rotateCompletedSessions(completedSessions: number, totalSessions: number): number {
  return totalSessions > 0 ? completedSessions % totalSessions : 0;
}

/** Grava uma sessão concluída do programa. */
export async function createProgramSessionLog(
  supabase: SupabaseLike,
  input: {
    userId: string;
    programId: string;
    planCycleId: string;
    workoutKey: string | null;
    sessionNumber: number;
    completedAt: string;
    completedDaySp?: string | null;
  }
): Promise<{ data: WorkoutSessionLogEntry | null; error: unknown }> {
  const payload: Record<string, unknown> = {
    user_id: input.userId,
    program_id: input.programId,
    workout_id: null,
    plan_cycle_id: input.planCycleId,
    workout_key: input.workoutKey,
    session_number: input.sessionNumber,
    status: "completed",
    completed_at: input.completedAt
  };
  if (input.completedDaySp) payload.completed_day_sp = input.completedDaySp;

  const { data, error } = await supabase
    .from("workout_session_logs")
    .insert(payload)
    .select(SELECT_FIELDS)
    .single();

  if (error || !data) {
    return { data: null, error: error ?? { message: "Program session insert failed" } };
  }
  return { data: mapRow(data as ProgramSessionRow), error: null };
}
