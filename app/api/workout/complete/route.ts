import { NextRequest, NextResponse } from "next/server";
import { resolveWorkoutAge } from "@/lib/age";
import { normalizeBodyTypeFields } from "@/lib/body-type";
import { diagnoseUser } from "@/lib/diagnosis";
import { jsonError } from "@/lib/server-response";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { queueMilestoneEmailIfReached } from "@/lib/strategic-emails";
import { getPlanType, isPremium } from "@/lib/subscription";
import {
  getSupabaseErrorCode,
  getSupabaseErrorMessage,
  isSupabaseMissingRelationError,
  isSupabaseUniqueConstraintError,
  isSupabaseUniqueViolation
} from "@/lib/supabase-errors";
import { createSupabaseUserClient } from "@/lib/supabase-user";
import type { QuizAnswers, WorkoutPlan } from "@/lib/types";
import { getUserAnswersByUserId } from "@/lib/user-answers";
import { normalizeWorkoutPayload } from "@/lib/workout-payload";
import { fetchLatestWorkoutRecord, fetchUserStandardWorkouts, resolveProgramCycleStart, getUnifiedProgramCompletedCount, type WorkoutRecordRow } from "@/lib/workout-record-store";
import {
  createWorkoutSessionLog,
  getAllTimeWorkoutCount,
  getUserWorkoutSessionForLocalDay,
  getWorkoutSessionStats
} from "@/lib/workout-session-store";
import {
  buildWorkoutSessionProgress,
  normalizeWorkoutKey,
  type WorkoutSessionLogEntry,
  resolveWorkoutPlanSessionConfig
} from "@/lib/workout-sessions";
import {
  saveExerciseWeightLogs,
  countWeightIncreases,
  normalizeExerciseName,
  type ExerciseWeightInput,
  type WeightSetEntry
} from "@/lib/exercise-weight-store";
import { applySessionXp, type XpUpdateResult } from "@/lib/user-level-store";
import { getActiveProgramEntitlement, getProgramById } from "@/lib/program-store";
import { clampProgramWeek, mapProgramWeekToWorkoutPlan } from "@/lib/program-workout-mapper";
import { createProgramSessionLog, getProgramWeekSessionStats, rotateCompletedSessions } from "@/lib/program-session-store";
import { getCoachingClient, isCoachingActive } from "@/lib/coaching-client-store";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { getRecentSessionDates } from "@/lib/workout-session-store";
import type { WorkoutDifficulty } from "@/lib/user-level";

type ExerciseWeightPayload = {
  exerciseName: string;
  sets: { setNumber: number; weightKg: string; reps: string; completed: boolean }[];
};

type CompleteWorkoutBody = {
  workoutKey?: unknown;
  exerciseWeights?: unknown;
  workoutDifficulty?: unknown; // "muito_facil" | "adequado" | "muito_dificil"
  liked?: unknown;
  intensityLevel?: unknown;
  workoutType?: unknown; // "extra" para treinos extras
  workoutId?: unknown;   // ID do treino extra
  timing?: unknown;      // tempo real do treino (início, fim, séries feitas, motivo)
};

export const dynamic = "force-dynamic";

const SESSION_EXPIRED_MESSAGE = "Sua sessão expirou. Faça login novamente.";
const COMPLETE_WORKOUT_ERROR_MESSAGE = "Não foi possível registrar a conclusão do treino.";
const LOAD_CURRENT_WORKOUT_ERROR_MESSAGE = "Não foi possível carregar seu treino atual.";
const WORKOUT_NOT_FOUND_MESSAGE = "Treino não encontrado.";
const INVALID_WORKOUT_MESSAGE = "Treino selecionado inválido.";
const PLAN_ALREADY_COMPLETED_MESSAGE = "Todas as sessões deste plano já foram concluídas.";
const SESSION_LOG_UNAVAILABLE_MESSAGE = "O registro de sessões ainda não está disponível neste ambiente.";
const COMPLETE_MARK_ERROR_MESSAGE = "Não foi possível marcar o treino como concluído.";
const ALREADY_COMPLETED_TODAY_MESSAGE = "Você já treinou hoje. Agora é descansar e voltar amanhã.";

const DAILY_COMPLETION_CONSTRAINT = "workout_session_logs_user_completed_day_sp_key";
const SESSION_NUMBER_CONSTRAINTS = [
  "workout_session_logs_unique_plan_cycle_session_idx",
  "workout_session_logs_unique_legacy_cycle_session_idx"
] as const;

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError(SESSION_EXPIRED_MESSAGE, 401);
    }

    const userToken = request.headers.get("authorization")?.replace("Bearer ", "") ?? null;

    const supabase = createSupabaseUserClient(request);
    if (!supabase) {
      return jsonError(COMPLETE_WORKOUT_ERROR_MESSAGE, 500);
    }

    const body = (await request.json().catch(() => ({}))) as CompleteWorkoutBody;
    const selectedWorkoutKey = normalizeWorkoutKey(typeof body.workoutKey === "string" ? body.workoutKey : null);
    const exerciseWeightsPayload = Array.isArray(body.exerciseWeights)
      ? (body.exerciseWeights as ExerciseWeightPayload[])
      : [];
    const VALID_DIFFICULTIES = ["muito_facil", "adequado", "muito_dificil"] as const;
    const workoutDifficulty: WorkoutDifficulty | null =
      VALID_DIFFICULTIES.includes(body.workoutDifficulty as WorkoutDifficulty)
        ? (body.workoutDifficulty as WorkoutDifficulty)
        : null;
    const liked: boolean | null = typeof body.liked === "boolean" ? body.liked : null;
    const intensityLevel: number | null =
      typeof body.intensityLevel === "number" &&
      Number.isInteger(body.intensityLevel) &&
      body.intensityLevel >= 1 &&
      body.intensityLevel <= 5
        ? body.intensityLevel
        : null;
    // Treino aberto há mais de 7 dias: não registra (senão contaria como treino de
    // hoje e bloquearia o treino real do dia pela regra de 1 por dia).
    if (isStaleTimingPayload(body.timing)) {
      logWarn("WORKOUT", "Treino antigo demais recusado", { user_id: auth.user.id });
      return jsonError("Esse treino ficou aberto há muitos dias e foi descartado.", 410);
    }

    // Tempo real do treino. No fechamento automático (50 min sem atividade) o
    // treino é registrado no momento da ÚLTIMA atividade — inclusive o dia —,
    // e não na hora em que a pessoa reabriu o app.
    const timing = parseTimingPayload(body.timing);
    const completionReference = timing?.backdatedCompletedAt ?? null;
    // Treino extra — fluxo separado e isolado do treino regular
    if (body.workoutType === "extra") {
      return handleExtraWorkoutCompletion({
        supabase,
        userId: auth.user.id,
        workoutId: typeof body.workoutId === "string" ? body.workoutId : null,
        exerciseWeightsPayload,
        liked,
        intensityLevel,
        workoutDifficulty,
        completedAt: completionReference ?? new Date().toISOString(),
        timing
      });
    }

    // Modo programa (consultoria / programa comprado): a sessão é registrada no
    // PROGRAMA, não no treino da IA. Mesmo critério do GET /api/workout para
    // decidir qual treino a pessoa está vendo.
    const [programEntitlement, coachingClient] = await Promise.all([
      getActiveProgramEntitlement(supabase, auth.user.id),
      getCoachingClient(auth.user.id)
    ]);
    // Consultoria: igual ao GET, a não ser que o aluno Premium esteja no treino do app.
    const coachingOn =
      isCoachingActive(coachingClient) &&
      (coachingClient!.view_source === "coaching" ||
        !(await isPremium(auth.user.id, request.headers.get("authorization")?.replace("Bearer ", "") ?? null).catch(() => false)));
    if (coachingOn || programEntitlement) {
      return handleProgramWorkoutCompletion({
        supabase,
        userId: auth.user.id,
        entitlement: coachingOn
          ? { id: coachingClient!.id, program_id: coachingClient!.program_id!, current_week: 1 }
          : programEntitlement!,
        rotating: coachingOn,
        selectedWorkoutKey,
        exerciseWeightsPayload,
        liked,
        intensityLevel,
        workoutDifficulty,
        completionReference,
        timing
      });
    }

    const { data: latestWorkoutRecord, error: workoutError } = await fetchLatestWorkoutRecord(supabase, {
      userId: auth.user.id,
      includeCreatedAt: true,
      scope: "WORKOUT"
    });

    if (workoutError) {
      logError("WORKOUT", "Workout completion lookup failed", {
        user_id: auth.user.id,
        error_code: getSupabaseErrorCode(workoutError)
      });
      return jsonError(LOAD_CURRENT_WORKOUT_ERROR_MESSAGE, 500);
    }

    if (!latestWorkoutRecord) {
      return jsonError(WORKOUT_NOT_FOUND_MESSAGE, 404);
    }

    const savedAnswers = await getUserAnswersByUserId(supabase, auth.user.id);

    // Premium com mais de um local: a sessão vai para o programa do LOCAL ATIVO —
    // o mesmo que o GET /api/workout mostra na tela. (Antes ia para o programa
    // criado por último, que podia ser de outro local.) Free: um único programa.
    let workoutRecord = latestWorkoutRecord;
    const activeLocation = (savedAnswers as { location?: string } | null)?.location;
    if (activeLocation && (await isPremium(auth.user.id, request.headers.get("authorization")?.replace("Bearer ", "") ?? null).catch(() => false))) {
      const scoped = await fetchLatestWorkoutRecord(supabase, {
        userId: auth.user.id,
        includeCreatedAt: true,
        scope: "WORKOUT",
        location: activeLocation
      });
      if (scoped.data) workoutRecord = scoped.data;
    }
    const answers = buildRuntimeQuizAnswers(savedAnswers);
    const diagnosis = diagnoseUser(answers);
    const normalizedWorkout = normalizeWorkoutSafely(workoutRecord.exercises, {
      diagnosis,
      answers
    });

    if (!normalizedWorkout) {
      return jsonError(LOAD_CURRENT_WORKOUT_ERROR_MESSAGE, 404);
    }

    const validWorkoutKeys = normalizedWorkout.sections
      .map((section) => normalizeWorkoutKey(section.title))
      .filter((value): value is string => Boolean(value));
    const workoutKey = selectedWorkoutKey ?? validWorkoutKeys[0] ?? null;

    if (selectedWorkoutKey && !validWorkoutKeys.includes(selectedWorkoutKey)) {
      return jsonError(INVALID_WORKOUT_MESSAGE, 400);
    }

    const workoutState = resolveWorkoutPlanState({
      workoutRecord,
      workout: normalizedWorkout,
      answers
    });
    const [sessionStats, todayCompletion, prevTotalWorkouts] = await Promise.all([
      getWorkoutSessionStats(supabase, workoutState.sessionFilter),
      getUserWorkoutSessionForLocalDay(supabase, {
        userId: auth.user.id,
        referenceDate: completionReference
      }),
      getAllTimeWorkoutCount(supabase, auth.user.id)
    ]);

    // Contagem UNIFICADA (soma de todos os locais desde o início do ciclo), ANTES
    // desta sessão. A conclusão do PROGRAMA e o número exibido usam essa soma;
    // o número da sessão (A/B/C) e os logs continuam por local.
    const standardWorkoutsC = await fetchUserStandardWorkouts(supabase, auth.user.id);
    const cycleStartC = resolveProgramCycleStart(
      (savedAnswers as { programCycleStartedAt?: string })?.programCycleStartedAt,
      standardWorkoutsC
    );
    const unifiedCompletedBefore = await getUnifiedProgramCompletedCount(
      supabase,
      auth.user.id,
      cycleStartC,
      standardWorkoutsC.map((w) => w.id)
    );

    if (todayCompletion.log) {
      return buildAlreadyCompletedTodayResponse({
        totalSessions: workoutState.sessionConfig.totalSessions,
        sessionStats,
        completion: todayCompletion.log,
        workoutKeys: validWorkoutKeys
      });
    }

    // Ciclo concluído = soma das sessões de todos os locais desde o início do ciclo.
    const unifiedBeforeForCheck = standardWorkoutsC.length ? unifiedCompletedBefore : sessionStats.completedSessions;
    if (unifiedBeforeForCheck >= workoutState.sessionConfig.totalSessions) {
      return jsonError(PLAN_ALREADY_COMPLETED_MESSAGE, 409);
    }

    const completedAt = completionReference ?? new Date().toISOString();
    let activeSessionStats = sessionStats;
    let sessionNumber = getNextSessionNumber(activeSessionStats);
    let completionResult = await createWorkoutSessionLog(supabase, {
      workoutId: workoutRecord.id,
      userId: auth.user.id,
      workoutHash: workoutRecord.hash ?? null,
      workoutKey,
      planCycleId: workoutState.sessionConfig.planCycleId,
      sessionNumber,
      completedAt,
      completedDaySp: todayCompletion.dayKey
    });

    logInfo("WORKOUT", "Workout completion attempt", {
      user_id: auth.user.id,
      workout_id: workoutRecord.id,
      workout_key: workoutKey,
      plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
      completed_day_sp: todayCompletion.dayKey,
      session_number_calculated: sessionNumber,
      completed_sessions_before: activeSessionStats.completedSessions,
      completed_sessions_after: activeSessionStats.completedSessions,
      already_completed_today: false
    });

    if (completionResult.error || !completionResult.data) {
      const alreadyCompletedTodayConflict = isAlreadyCompletedTodayConflict(completionResult.error);
      const sessionNumberConflict = isSessionNumberConflict(completionResult.error);

      logWarn("WORKOUT", "Workout completion insert rejected", {
        user_id: auth.user.id,
        workout_id: workoutRecord.id,
        workout_key: workoutKey,
        plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
        completed_day_sp: todayCompletion.dayKey,
        session_number_calculated: sessionNumber,
        completed_sessions_before: activeSessionStats.completedSessions,
        completed_sessions_after: activeSessionStats.completedSessions,
        already_completed_today: alreadyCompletedTodayConflict,
        supabase_error_code: getSupabaseErrorCode(completionResult.error),
        supabase_error_message: getSupabaseErrorMessage(completionResult.error)
      });

      if (isSupabaseUniqueViolation(completionResult.error)) {
        const [refreshedStats, refreshedTodayCompletion] = await Promise.all([
          getWorkoutSessionStats(supabase, workoutState.sessionFilter),
          getUserWorkoutSessionForLocalDay(supabase, {
            userId: auth.user.id,
            referenceDate: completionReference
          })
        ]);
        const alreadyCompletedToday = alreadyCompletedTodayConflict || Boolean(refreshedTodayCompletion.log);

        logInfo("WORKOUT", "Workout completion conflict refreshed", {
          user_id: auth.user.id,
          workout_id: workoutRecord.id,
          workout_key: workoutKey,
          plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
          completed_day_sp: todayCompletion.dayKey,
          session_number_calculated: sessionNumber,
          completed_sessions_before: activeSessionStats.completedSessions,
          completed_sessions_after: refreshedStats.completedSessions,
          already_completed_today: alreadyCompletedToday
        });

        if (alreadyCompletedToday) {
          return buildAlreadyCompletedTodayResponse({
            totalSessions: workoutState.sessionConfig.totalSessions,
            sessionStats: refreshedStats,
            completion: refreshedTodayCompletion.log ?? null,
            workoutKeys: validWorkoutKeys
          });
        }

        if (sessionNumberConflict) {
          const repairedSessionNumber = getNextSessionNumber(refreshedStats);

          if (
            repairedSessionNumber > sessionNumber &&
            refreshedStats.completedSessions < workoutState.sessionConfig.totalSessions
          ) {
            logWarn("WORKOUT", "Workout completion retrying with repaired session_number", {
              user_id: auth.user.id,
              workout_id: workoutRecord.id,
              workout_key: workoutKey,
              plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
              completed_day_sp: todayCompletion.dayKey,
              session_number_calculated: repairedSessionNumber,
              completed_sessions_before: refreshedStats.completedSessions,
              completed_sessions_after: refreshedStats.completedSessions,
              already_completed_today: false
            });

            activeSessionStats = refreshedStats;
            sessionNumber = repairedSessionNumber;
            completionResult = await createWorkoutSessionLog(supabase, {
              workoutId: workoutRecord.id,
              userId: auth.user.id,
              workoutHash: workoutRecord.hash ?? null,
              workoutKey,
              planCycleId: workoutState.sessionConfig.planCycleId,
              sessionNumber,
              completedAt,
              completedDaySp: todayCompletion.dayKey
            });

            if (completionResult.error || !completionResult.data) {
              const [retryStats, retryTodayCompletion] = await Promise.all([
                getWorkoutSessionStats(supabase, workoutState.sessionFilter),
                getUserWorkoutSessionForLocalDay(supabase, {
                  userId: auth.user.id,
                  referenceDate: completionReference
                })
              ]);
              const retryAlreadyCompletedToday =
                isAlreadyCompletedTodayConflict(completionResult.error) || Boolean(retryTodayCompletion.log);

              logError("WORKOUT", "Workout completion retry failed", {
                user_id: auth.user.id,
                workout_id: workoutRecord.id,
                workout_key: workoutKey,
                plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
                completed_day_sp: todayCompletion.dayKey,
                session_number_calculated: sessionNumber,
                completed_sessions_before: activeSessionStats.completedSessions,
                completed_sessions_after: retryStats.completedSessions,
                already_completed_today: retryAlreadyCompletedToday,
                supabase_error_code: getSupabaseErrorCode(completionResult.error),
                supabase_error_message: getSupabaseErrorMessage(completionResult.error)
              });

              if (retryAlreadyCompletedToday) {
                return buildAlreadyCompletedTodayResponse({
                  totalSessions: workoutState.sessionConfig.totalSessions,
                  sessionStats: retryStats,
                  completion: retryTodayCompletion.log ?? null,
                  workoutKeys: validWorkoutKeys
                });
              }
            } else {
              const retriedStats = await getWorkoutSessionStats(supabase, workoutState.sessionFilter);

              logInfo("WORKOUT", "Workout completion saved after retry", {
                user_id: auth.user.id,
                workout_id: workoutRecord.id,
                workout_key: workoutKey,
                plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
                completed_day_sp: todayCompletion.dayKey,
                session_number_calculated: sessionNumber,
                completed_sessions_before: activeSessionStats.completedSessions,
                completed_sessions_after: retriedStats.completedSessions,
                already_completed_today: false
              });

              const retriedTotalWorkouts = await getAllTimeWorkoutCount(supabase, auth.user.id);
              queueMilestoneEmailIfReached(auth.user.id, prevTotalWorkouts, retriedTotalWorkouts);

              return buildWorkoutCompletionSuccessResponse({
                totalSessions: workoutState.sessionConfig.totalSessions,
                sessionStats: retriedStats,
                completion: completionResult.data,
                workoutKeys: validWorkoutKeys,
                prevTotalWorkouts,
                newTotalWorkouts: retriedTotalWorkouts
              });

            }
          }
        }

        if (refreshedStats.completedSessions >= workoutState.sessionConfig.totalSessions) {
          return jsonError(PLAN_ALREADY_COMPLETED_MESSAGE, 409);
        }
      }

      if (isSupabaseMissingRelationError(completionResult.error, "workout_session_logs")) {
        return jsonError(SESSION_LOG_UNAVAILABLE_MESSAGE, 503);
      }

      logError("WORKOUT", "Workout completion save failed", {
        user_id: auth.user.id,
        workout_id: workoutRecord.id,
        workout_key: workoutKey,
        plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
        completed_day_sp: todayCompletion.dayKey,
        session_number_calculated: sessionNumber,
        completed_sessions_before: activeSessionStats.completedSessions,
        completed_sessions_after: activeSessionStats.completedSessions,
        already_completed_today: false,
        supabase_error_code: getSupabaseErrorCode(completionResult.error),
        supabase_error_message: getSupabaseErrorMessage(completionResult.error)
      });
      return jsonError(COMPLETE_MARK_ERROR_MESSAGE, 500);
    }

    if (liked !== null && intensityLevel !== null) {
      try {
        await supabase
          .from("workout_session_feedbacks")
          .insert({
            user_id: auth.user.id,
            session_log_id: completionResult.data.id,
            liked,
            intensity_level: intensityLevel,
          });
      } catch {
        // feedback é secundário, não quebra o fluxo
      }
    }

    if (timing) {
      await saveSessionTiming(supabase, completionResult.data.id, timing);
    }

    const updatedStats = await getWorkoutSessionStats(supabase, workoutState.sessionFilter);

    logInfo("WORKOUT", "Workout completion saved", {
      user_id: auth.user.id,
      workout_id: workoutRecord.id,
      workout_key: workoutKey,
      plan_cycle_id_used: workoutState.sessionConfig.planCycleId,
      completed_day_sp: todayCompletion.dayKey,
      session_number_calculated: sessionNumber,
      completed_sessions_before: activeSessionStats.completedSessions,
      completed_sessions_after: updatedStats.completedSessions,
      already_completed_today: false
    });

    const [newTotalWorkouts, prevWeightIncreases] = await Promise.all([
      getAllTimeWorkoutCount(supabase, auth.user.id),
      countWeightIncreases(supabase, auth.user.id)
    ]);
    // E-mail de parabéns ao cruzar 10 treinos (enviado depois da resposta).
    queueMilestoneEmailIfReached(auth.user.id, prevTotalWorkouts, newTotalWorkouts);

    const weightEntries = buildWeightLogEntries({
      payload: exerciseWeightsPayload,
      userId: auth.user.id,
      workoutKey,
      sessionLogId: completionResult.data.id,
      completedAt
    });

    let newWeightIncreases = prevWeightIncreases;

    if (weightEntries.length) {
      await saveExerciseWeightLogs(supabase, weightEntries);
      newWeightIncreases = await countWeightIncreases(supabase, auth.user.id);
    }

    // ── Calcula e aplica XP de evolução de nível ─────────────────────────
    // Busca as datas recentes de sessão para checar streak/semana/mês
    const recentSessionDates = await getRecentSessionDates(supabase, auth.user.id, 60);

    const xpResult = await applySessionXp(supabase, auth.user.id, {
      completedAt,
      newWeightIncreases:  newWeightIncreases - prevWeightIncreases,
      workoutDifficulty,
      recentSessionDates,
      weeklyTarget:        answers.days ?? 3,
    }).catch(() => null); // não deixa o XP derrubar o fluxo principal

    // Detecta se o programa foi concluído nesta sessão
    // O bloco do programa termina quando a SOMA das sessões (todos os locais)
    // atinge o total. unifiedAfter = contagem antes + esta sessão recém-concluída.
    const unifiedCompletedAfter = unifiedCompletedBefore + 1;
    const programCompleted = standardWorkoutsC.length
      ? unifiedCompletedAfter >= workoutState.sessionConfig.totalSessions
      : updatedStats.completedSessions >= workoutState.sessionConfig.totalSessions;

    // Busca o plano apenas quando o programa for concluído (evita chamada desnecessária no fluxo normal)
    const userPlan = programCompleted ? await getPlanType(auth.user.id, userToken).catch(() => null) : null;

    return buildWorkoutCompletionSuccessResponse({
      totalSessions: workoutState.sessionConfig.totalSessions,
      sessionStats: updatedStats,
      unifiedCompletedSessions: unifiedCompletedAfter,
      completion: completionResult.data,
      workoutKeys: validWorkoutKeys,
      prevTotalWorkouts,
      newTotalWorkouts,
      prevWeightIncreases,
      newWeightIncreases,
      programCompleted,
      userPlan,
      xpResult,
    });
  } catch (err) {
    logError("WORKOUT", "Workout completion unexpected failure", {
      error: err instanceof Error ? err.message : String(err)
    });
    return jsonError(COMPLETE_WORKOUT_ERROR_MESSAGE, 500);
  }
}

function buildRuntimeQuizAnswers(savedAnswers?: QuizAnswers | null) {
  return normalizeBodyTypeFields({
    goal: savedAnswers?.goal ?? "lose_weight",
    experience: savedAnswers?.experience ?? "no_training",
    gender: savedAnswers?.gender ?? "male",
    // Idade calculada (data de nascimento primeiro; senão a idade base salva).
    age: resolveWorkoutAge(savedAnswers),
    weight: toNumber(savedAnswers?.weight),
    height: toNumber(savedAnswers?.height),
    profession: typeof savedAnswers?.profession === "string" ? savedAnswers.profession : "",
    days: toNumber(savedAnswers?.days) || 3,
    time: toNumber(savedAnswers?.time) || 45,
    equipment: Array.isArray(savedAnswers?.equipment) ? savedAnswers.equipment : [],
    wrist: savedAnswers?.wrist,
    body_type_raw: savedAnswers?.body_type_raw,
    body_type: savedAnswers?.body_type,
    location: savedAnswers?.location ?? "home",
    focusRegion: savedAnswers?.focusRegion ?? "balanced"
  }) as QuizAnswers;
}

function normalizeWorkoutSafely(
  rawWorkout: unknown,
  input: {
    diagnosis: ReturnType<typeof diagnoseUser>;
    answers: QuizAnswers;
  }
) {
  try {
    return normalizeWorkoutPayload(rawWorkout, {
      diagnosis: input.diagnosis,
      answers: input.answers
    });
  } catch {
    return null;
  }
}

function resolveWorkoutPlanState(input: {
  workoutRecord: WorkoutRecordRow;
  workout: WorkoutPlan;
  answers: QuizAnswers;
}) {
  const sessionConfig = resolveWorkoutPlanSessionConfig({
    answers: input.answers,
    workout: input.workout,
    storedTotalSessions: input.workoutRecord.total_sessions,
    fallbackWeeklyFrequency: input.workout.sessionCount ?? input.workout.sections.length
  });

  return {
    sessionConfig,
    sessionFilter: {
      workoutId: input.workoutRecord.id,
      workoutHash: input.workoutRecord.hash ?? null,
      planCycleId: sessionConfig.planCycleId,
      cycleStartedAt: input.workoutRecord.created_at ?? null
    }
  };
}

function toNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

function buildAlreadyCompletedTodayResponse(input: {
  totalSessions: number;
  sessionStats: {
    completedSessions: number;
    lastLog: WorkoutSessionLogEntry | null;
  };
  completion: WorkoutSessionLogEntry | null;
  workoutKeys: string[];
}) {
  return NextResponse.json(
    {
      success: false,
      error: ALREADY_COMPLETED_TODAY_MESSAGE,
      message: ALREADY_COMPLETED_TODAY_MESSAGE,
      already_completed_today: true,
      data: {
        sessionProgress: buildWorkoutSessionProgress({
          totalSessions: input.totalSessions,
          completedSessions: input.sessionStats.completedSessions,
          lastCompletedAt: input.sessionStats.lastLog?.completedAt ?? null,
          lastCompletedWorkoutKey: input.sessionStats.lastLog?.workoutKey ?? null,
          lastCompletedSessionNumber: input.sessionStats.lastLog?.sessionNumber ?? null
        }),
        completion: input.completion ? serializeWorkoutCompletion(input.completion) : null,
        nextWorkoutKey: resolveNextWorkoutKey(input.workoutKeys, input.sessionStats.lastLog?.workoutKey ?? null)
      }
    },
    {
      status: 409
    }
  );
}

function buildWorkoutCompletionSuccessResponse(input: {
  totalSessions: number;
  sessionStats: {
    completedSessions: number;
    lastLog: WorkoutSessionLogEntry | null;
  };
  // Contagem unificada (soma dos locais) para EXIBIR; se ausente, usa a do local.
  unifiedCompletedSessions?: number;
  completion: WorkoutSessionLogEntry;
  workoutKeys: string[];
  prevTotalWorkouts: number;
  newTotalWorkouts: number;
  prevWeightIncreases?: number;
  newWeightIncreases?: number;
  programCompleted?: boolean;
  userPlan?: string | null;
  xpResult?: XpUpdateResult | null;
}) {
  return NextResponse.json({
    success: true,
    data: {
      sessionProgress: buildWorkoutSessionProgress({
        totalSessions: input.totalSessions,
        completedSessions: input.unifiedCompletedSessions ?? input.sessionStats.completedSessions,
        lastCompletedAt: input.sessionStats.lastLog?.completedAt ?? input.completion.completedAt,
        lastCompletedWorkoutKey: input.sessionStats.lastLog?.workoutKey ?? input.completion.workoutKey,
        lastCompletedSessionNumber: input.unifiedCompletedSessions ?? input.sessionStats.lastLog?.sessionNumber ?? input.completion.sessionNumber
      }),
      completion: serializeWorkoutCompletion(input.completion),
      nextWorkoutKey: resolveNextWorkoutKey(
        input.workoutKeys,
        input.sessionStats.lastLog?.workoutKey ?? input.completion.workoutKey
      ),
      prevTotalWorkouts: input.prevTotalWorkouts,
      newTotalWorkouts: input.newTotalWorkouts,
      prevWeightIncreases: input.prevWeightIncreases ?? 0,
      newWeightIncreases: input.newWeightIncreases ?? 0,
      // Sinaliza ao frontend se o programa foi concluído e qual o plano do usuário
      // O frontend usa isso para exibir parabéns + upsell (free) ou novo treino (premium)
      program_completed: input.programCompleted ?? false,
      user_plan: input.userPlan ?? null,
      // Resultado do sistema de XP — usado pelo frontend para exibir popup de evolução de fase
      xp_result: input.xpResult
        ? {
            xpGained:        input.xpResult.xpGained,
            prevXp:          input.xpResult.prevXp,
            newXp:           input.xpResult.newXp,
            prevPhase:       input.xpResult.prevPhase,
            newPhase:        input.xpResult.newPhase,
            phasedUp:        input.xpResult.phasedUp,
            dotProgress:     input.xpResult.dotProgress,
            isReadyButWaiting: input.xpResult.isReadyButWaiting,
            phaseUpMessage:  input.xpResult.phaseUpMessage ?? null,
          }
        : null,
    }
  });
}

function buildWeightLogEntries(input: {
  payload: ExerciseWeightPayload[];
  userId: string;
  workoutKey: string | null;
  sessionLogId: string;
  completedAt: string;
}): ExerciseWeightInput[] {
  const entries: ExerciseWeightInput[] = [];

  for (const item of input.payload) {
    if (typeof item.exerciseName !== "string" || !Array.isArray(item.sets)) continue;

    const completedSets = item.sets.filter((s) => s.completed && s.weightKg);
    if (!completedSets.length) continue;

    const maxWeightKg = Math.max(
      ...completedSets.map((s) => parseFloat(s.weightKg) || 0)
    );

    if (maxWeightKg <= 0) continue;

    const setsData: WeightSetEntry[] = item.sets.map((s) => ({
      setNumber: s.setNumber,
      weightKg: parseFloat(s.weightKg) || 0,
      reps: s.reps,
      completed: s.completed ?? false,
    }));

    entries.push({
      userId: input.userId,
      exerciseName: item.exerciseName,
      exerciseNameNormalized: normalizeExerciseName(item.exerciseName),
      workoutSessionLogId: input.sessionLogId,
      maxWeightKg,
      setsData,
      workoutKey: input.workoutKey,
      completedAt: input.completedAt,
    });
  }

  return entries;
}

function getNextSessionNumber(sessionStats: {
  completedSessions: number;
  lastLog: WorkoutSessionLogEntry | null;
}) {
  return Math.max(sessionStats.completedSessions, sessionStats.lastLog?.sessionNumber ?? 0) + 1;
}

function resolveNextWorkoutKey(workoutKeys: string[], lastCompletedWorkoutKey?: string | null) {
  if (!workoutKeys.length) {
    return null;
  }

  const normalizedLastCompletedKey = normalizeWorkoutKey(lastCompletedWorkoutKey);

  if (!normalizedLastCompletedKey) {
    return workoutKeys[0] ?? null;
  }

  const currentIndex = workoutKeys.findIndex((workoutKey) => normalizeWorkoutKey(workoutKey) === normalizedLastCompletedKey);

  if (currentIndex < 0) {
    return workoutKeys[0] ?? null;
  }

  return workoutKeys[(currentIndex + 1) % workoutKeys.length] ?? workoutKeys[0] ?? null;
}

function isAlreadyCompletedTodayConflict(error: unknown) {
  return (
    isSupabaseUniqueConstraintError(error, DAILY_COMPLETION_CONSTRAINT) ||
    getSupabaseErrorMessage(error).includes("completed_day_sp")
  );
}

function isSessionNumberConflict(error: unknown) {
  return (
    SESSION_NUMBER_CONSTRAINTS.some((constraint) => isSupabaseUniqueConstraintError(error, constraint)) ||
    getSupabaseErrorMessage(error).includes("session_number")
  );
}

function serializeWorkoutCompletion(completion: WorkoutSessionLogEntry) {
  return {
    workoutKey: completion.workoutKey ?? null,
    sessionNumber: completion.sessionNumber,
    completedAt: completion.completedAt
  };
}


async function handleExtraWorkoutCompletion(input: {
  supabase: NonNullable<ReturnType<typeof import("@/lib/supabase-user").createSupabaseUserClient>>;
  userId: string;
  workoutId: string | null;
  exerciseWeightsPayload: ExerciseWeightPayload[];
  liked: boolean | null;
  intensityLevel: number | null;
  workoutDifficulty: WorkoutDifficulty | null;
  completedAt: string;
  timing: SessionTimingInput | null;
}) {
  if (!input.workoutId) {
    return jsonError("ID do treino extra não informado.", 400);
  }

  // Confirma que o treino extra pertence ao usuário e está ativo
  const { data: extraWorkout, error: lookupError } = await input.supabase
    .from("workouts")
    .select("id")
    .eq("id", input.workoutId)
    .eq("user_id", input.userId)
    .eq("type", "extra")
    .is("deleted_at", null)
    .maybeSingle();

  if (lookupError || !extraWorkout) {
    return jsonError("Treino extra não encontrado.", 404);
  }

  const workoutKey = "extra_A";

  // Obtém a data local do usuário para completed_day_sp
  const todaySession = await getUserWorkoutSessionForLocalDay(input.supabase as any, {
    userId: input.userId,
    referenceDate: input.completedAt
  });

  // Usa createWorkoutSessionLog que tem fallbacks para colunas ausentes
  const sessionResult = await createWorkoutSessionLog(input.supabase as any, {
    workoutId: input.workoutId,
    userId: input.userId,
    workoutHash: null,
    workoutKey,
    planCycleId: null,
    sessionNumber: 1,
    completedAt: input.completedAt,
    completedDaySp: todaySession.dayKey
  });

  if (!sessionResult.data) {
    logError("EXTRA_WORKOUT", "Completion log insert failed", {
      user_id: input.userId,
      workout_id: input.workoutId,
      error_code: getSupabaseErrorCode(sessionResult.error),
      error_message: (sessionResult.error as any)?.message ?? null
    });
    return jsonError("Não foi possível registrar a conclusão do treino extra.", 500);
  }

  const logData = sessionResult.data;

  if (input.timing) {
    await saveSessionTiming(input.supabase, logData.id, input.timing);
  }

  if (input.liked !== null && input.intensityLevel !== null) {
    try {
      await input.supabase
        .from("workout_session_feedbacks")
        .insert({
          user_id: input.userId,
          session_log_id: logData.id,
          liked: input.liked,
          intensity_level: input.intensityLevel
        });
    } catch {
      // feedback é secundário, não quebra o fluxo
    }
  }

  const weightEntries = buildWeightLogEntries({
    payload: input.exerciseWeightsPayload,
    userId: input.userId,
    workoutKey,
    sessionLogId: logData.id,
    completedAt: input.completedAt
  });

  // Aumentos de carga: conta antes e depois de salvar os pesos (mesma regra do treino normal).
  const prevWeightIncreases = await countWeightIncreases(input.supabase as any, input.userId).catch(() => 0);
  let newWeightIncreases = prevWeightIncreases;

  if (weightEntries.length) {
    try {
      await saveExerciseWeightLogs(input.supabase as any, weightEntries);
      newWeightIncreases = await countWeightIncreases(input.supabase as any, input.userId);
    } catch {
      // peso é secundário, não quebra o fluxo
    }
  }

  // XP conta normalmente para o treino extra — com a meta semanal real do usuário
  // (antes era fixa em 3, o que podia dar ou tirar a semana perfeita errado).
  const savedAnswers = await getUserAnswersByUserId(input.supabase, input.userId).catch(() => null);
  const weeklyTarget = buildRuntimeQuizAnswers(savedAnswers).days ?? 3;
  const recentSessionDates = await getRecentSessionDates(input.supabase as any, input.userId, 60).catch(() => [] as string[]);
  const xpResult = await applySessionXp(input.supabase as any, input.userId, {
    completedAt: input.completedAt,
    newWeightIncreases: Math.max(0, newWeightIncreases - prevWeightIncreases),
    workoutDifficulty: input.workoutDifficulty,
    recentSessionDates,
    weeklyTarget
  }).catch(() => null);

  logInfo("EXTRA_WORKOUT", "Completion saved", { user_id: input.userId, workout_id: input.workoutId });

  return NextResponse.json({
    success: true,
    data: {
      workoutType: "extra",
      completion: {
        workoutKey: logData.workoutKey,
        sessionNumber: logData.sessionNumber,
        completedAt: logData.completedAt
      },
      xp_result: xpResult
    }
  });
}

// ── Tempo real do treino ────────────────────────────────────────────────────

type SessionTimingInput = {
  startedAt: string;
  /** Preenchido só no fechamento automático: momento da última atividade. */
  backdatedCompletedAt: string | null;
  durationSeconds: number | null;
  completionRatio: number | null;
  setsDone: number | null;
  setsTotal: number | null;
  endReason: "manual" | "all_done" | "auto_idle";
  /** false quando o tempo é estimado/suspeito — a IA ignora essas sessões. */
  reliable: boolean;
};

const TIMING_MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000;
const TIMING_MIN_RELIABLE_SECONDS = 2 * 60;
const TIMING_MAX_RELIABLE_SECONDS = 4 * 60 * 60;
const TIMING_MAX_SECONDS = 12 * 60 * 60;

function toSmallInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999 ? value : null;
}

/** Início do treino mais antigo que o limite de registro retroativo (7 dias). */
function isStaleTimingPayload(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const startedAt = (raw as Record<string, unknown>).startedAt;
  const startedMs = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
  return Number.isFinite(startedMs) && startedMs < Date.now() - TIMING_MAX_BACKDATE_MS;
}

function parseTimingPayload(raw: unknown): SessionTimingInput | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const endReason =
    t.endReason === "manual" || t.endReason === "all_done" || t.endReason === "auto_idle" ? t.endReason : null;
  if (!endReason) return null;

  const now = Date.now();
  const startedMs = typeof t.startedAt === "string" ? Date.parse(t.startedAt) : Number.NaN;
  if (!Number.isFinite(startedMs) || startedMs > now + 2 * 60 * 1000 || startedMs < now - TIMING_MAX_BACKDATE_MS) {
    return null;
  }

  // Fim no passado só é aceito no fechamento automático (= última atividade).
  let endedMs = now;
  let backdatedCompletedAt: string | null = null;
  if (endReason === "auto_idle") {
    const parsedEnd = typeof t.endedAt === "string" ? Date.parse(t.endedAt) : Number.NaN;
    if (Number.isFinite(parsedEnd) && parsedEnd >= startedMs && parsedEnd <= now) {
      endedMs = parsedEnd;
      backdatedCompletedAt = new Date(parsedEnd).toISOString();
    }
  }

  const hadActivity = t.hadActivity === true;
  const rawDuration = Math.max(0, Math.round((endedMs - Math.min(startedMs, endedMs)) / 1000));
  // Fechado automaticamente sem nenhuma série marcada: não sabemos quanto durou.
  const durationSeconds = endReason === "auto_idle" && !hadActivity ? null : Math.min(rawDuration, TIMING_MAX_SECONDS);
  const reliable =
    durationSeconds !== null &&
    durationSeconds >= TIMING_MIN_RELIABLE_SECONDS &&
    durationSeconds <= TIMING_MAX_RELIABLE_SECONDS;

  const setsDone = toSmallInt(t.setsDone);
  const setsTotal = toSmallInt(t.setsTotal);
  const completionRatio =
    setsDone !== null && setsTotal ? Math.round(Math.min(1, setsDone / setsTotal) * 1000) / 1000 : null;

  return {
    startedAt: new Date(Math.min(startedMs, endedMs)).toISOString(),
    backdatedCompletedAt,
    durationSeconds,
    completionRatio,
    setsDone,
    setsTotal,
    endReason,
    reliable
  };
}

async function saveSessionTiming(
  supabase: NonNullable<ReturnType<typeof createSupabaseUserClient>>,
  sessionLogId: string,
  timing: SessionTimingInput
) {
  try {
    const { error } = await supabase
      .from("workout_session_logs")
      .update({
        started_at: timing.startedAt,
        duration_seconds: timing.durationSeconds,
        completion_ratio: timing.completionRatio,
        sets_done: timing.setsDone,
        sets_total: timing.setsTotal,
        end_reason: timing.endReason,
        timing_reliable: timing.reliable
      })
      .eq("id", sessionLogId);

    if (error) {
      logWarn("WORKOUT", "Workout session timing not saved", {
        session_log_id: sessionLogId,
        error_code: getSupabaseErrorCode(error)
      });
    }
  } catch {
    // tempo é secundário, não quebra o fluxo
  }
}

// ── Conclusão de treino no MODO PROGRAMA ──────────────────────────────────
// Usado por quem tem programa ativo (consultoria ou programa comprado). Grava a
// sessão com program_id; cargas, feedback, tempo, XP e contagem total seguem
// os mesmos caminhos do treino da IA. Não mexe em nada do ciclo da IA.
async function handleProgramWorkoutCompletion(input: {
  supabase: NonNullable<ReturnType<typeof import("@/lib/supabase-user").createSupabaseUserClient>>;
  userId: string;
  entitlement: { id: string; program_id: string; current_week: number };
  /** Consultoria: treino em rodízio, nunca "semana concluída". */
  rotating: boolean;
  selectedWorkoutKey: string | null;
  exerciseWeightsPayload: ExerciseWeightPayload[];
  liked: boolean | null;
  intensityLevel: number | null;
  workoutDifficulty: WorkoutDifficulty | null;
  completionReference: string | null;
  timing: SessionTimingInput | null;
}) {
  const { supabase, userId } = input;

  // O programa pode não estar "publicado" (consultoria é individual): lê com o cliente admin.
  const admin = createSupabaseAdminClient();
  if (!admin) return jsonError(COMPLETE_WORKOUT_ERROR_MESSAGE, 500);

  const program = await getProgramById(admin, input.entitlement.program_id);
  if (!program) {
    logError("WORKOUT", "Programa do entitlement não encontrado na conclusão", {
      user_id: userId,
      program_id: input.entitlement.program_id
    });
    return jsonError(LOAD_CURRENT_WORKOUT_ERROR_MESSAGE, 404);
  }

  // Semana que a pessoa está vendo (o GET guarda a semana escolhida em current_week).
  const week = clampProgramWeek(program, input.entitlement.current_week);
  const plan = mapProgramWeekToWorkoutPlan(program, week, new Map());
  const planCycleId = plan.planCycleId ?? `program:${program.id}:w${week}`;
  const totalSessions = Math.max(plan.sections.length, 1);

  const validWorkoutKeys = plan.sections
    .map((section) => normalizeWorkoutKey(section.title))
    .filter((value): value is string => Boolean(value));
  const workoutKey = input.selectedWorkoutKey ?? validWorkoutKeys[0] ?? null;
  if (input.selectedWorkoutKey && !validWorkoutKeys.includes(input.selectedWorkoutKey)) {
    return jsonError(INVALID_WORKOUT_MESSAGE, 400);
  }

  // Progresso mostrado na tela: na consultoria, só o da volta atual (A, B, C).
  const forDisplay = <T extends { completedSessions: number }>(stats: T): T =>
    input.rotating ? { ...stats, completedSessions: rotateCompletedSessions(stats.completedSessions, totalSessions) } : stats;

  const [weekStats, todayCompletion, prevTotalWorkouts] = await Promise.all([
    getProgramWeekSessionStats(supabase, { userId, programId: program.id, planCycleId }),
    getUserWorkoutSessionForLocalDay(supabase, { userId, referenceDate: input.completionReference }),
    getAllTimeWorkoutCount(supabase, userId)
  ]);

  // 1 treino por dia, igual ao treino da IA.
  if (todayCompletion.log) {
    return buildAlreadyCompletedTodayResponse({
      totalSessions,
      sessionStats: forDisplay(weekStats),
      completion: todayCompletion.log,
      workoutKeys: validWorkoutKeys
    });
  }

  if (!input.rotating && weekStats.completedSessions >= totalSessions) {
    return jsonError(PLAN_ALREADY_COMPLETED_MESSAGE, 409);
  }

  const completedAt = input.completionReference ?? new Date().toISOString();
  let sessionNumber = weekStats.completedSessions + 1;
  let completionResult = await createProgramSessionLog(supabase, {
    userId,
    programId: program.id,
    planCycleId,
    workoutKey,
    sessionNumber,
    completedAt,
    completedDaySp: todayCompletion.dayKey
  });

  // Conflito: outra aba/dispositivo concluiu ao mesmo tempo. Recalcula uma vez.
  if (completionResult.error && isSupabaseUniqueViolation(completionResult.error)) {
    const [refreshedStats, refreshedToday] = await Promise.all([
      getProgramWeekSessionStats(supabase, { userId, programId: program.id, planCycleId }),
      getUserWorkoutSessionForLocalDay(supabase, { userId, referenceDate: input.completionReference })
    ]);
    if (isAlreadyCompletedTodayConflict(completionResult.error) || refreshedToday.log) {
      return buildAlreadyCompletedTodayResponse({
        totalSessions,
        sessionStats: forDisplay(refreshedStats),
        completion: refreshedToday.log ?? null,
        workoutKeys: validWorkoutKeys
      });
    }
    if (!input.rotating && refreshedStats.completedSessions >= totalSessions) {
      return jsonError(PLAN_ALREADY_COMPLETED_MESSAGE, 409);
    }
    sessionNumber = refreshedStats.completedSessions + 1;
    completionResult = await createProgramSessionLog(supabase, {
      userId,
      programId: program.id,
      planCycleId,
      workoutKey,
      sessionNumber,
      completedAt,
      completedDaySp: todayCompletion.dayKey
    });
  }

  if (completionResult.error || !completionResult.data) {
    logError("WORKOUT", "Program workout completion save failed", {
      user_id: userId,
      program_id: program.id,
      plan_cycle_id_used: planCycleId,
      workout_key: workoutKey,
      supabase_error_code: getSupabaseErrorCode(completionResult.error),
      supabase_error_message: getSupabaseErrorMessage(completionResult.error)
    });
    return jsonError(COMPLETE_MARK_ERROR_MESSAGE, 500);
  }

  const sessionLog = completionResult.data;

  if (input.liked !== null && input.intensityLevel !== null) {
    try {
      await supabase.from("workout_session_feedbacks").insert({
        user_id: userId,
        session_log_id: sessionLog.id,
        liked: input.liked,
        intensity_level: input.intensityLevel
      });
    } catch {
      // feedback é secundário, não quebra o fluxo
    }
  }

  if (input.timing) {
    await saveSessionTiming(supabase, sessionLog.id, input.timing);
  }

  const [newTotalWorkouts, prevWeightIncreases] = await Promise.all([
    getAllTimeWorkoutCount(supabase, userId),
    countWeightIncreases(supabase, userId)
  ]);
  queueMilestoneEmailIfReached(userId, prevTotalWorkouts, newTotalWorkouts);

  const weightEntries = buildWeightLogEntries({
    payload: input.exerciseWeightsPayload,
    userId,
    workoutKey,
    sessionLogId: sessionLog.id,
    completedAt
  });
  let newWeightIncreases = prevWeightIncreases;
  if (weightEntries.length) {
    await saveExerciseWeightLogs(supabase, weightEntries);
    newWeightIncreases = await countWeightIncreases(supabase, userId);
  }

  const recentSessionDates = await getRecentSessionDates(supabase, userId, 60);
  const xpResult = await applySessionXp(supabase, userId, {
    completedAt,
    newWeightIncreases: newWeightIncreases - prevWeightIncreases,
    workoutDifficulty: input.workoutDifficulty,
    recentSessionDates,
    weeklyTarget: program.sessions_per_week || totalSessions
  }).catch(() => null);

  const updatedStats = await getProgramWeekSessionStats(supabase, { userId, programId: program.id, planCycleId });

  logInfo("WORKOUT", "Program workout completion saved", {
    user_id: userId,
    program_id: program.id,
    plan_cycle_id_used: planCycleId,
    workout_key: workoutKey,
    session_number_calculated: sessionNumber,
    completed_sessions_after: updatedStats.completedSessions
  });

  return buildWorkoutCompletionSuccessResponse({
    totalSessions,
    sessionStats: forDisplay(updatedStats),
    completion: sessionLog,
    workoutKeys: validWorkoutKeys,
    prevTotalWorkouts,
    newTotalWorkouts,
    prevWeightIncreases,
    newWeightIncreases,
    // "Ciclo da IA concluído" não se aplica ao programa (a tela mostra "Semana concluída").
    programCompleted: false,
    userPlan: null,
    xpResult
  });
}
