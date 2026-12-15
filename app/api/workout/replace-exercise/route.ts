import { NextRequest, NextResponse } from "next/server";
import { resolveWorkoutAge } from "@/lib/age";
import { normalizeBodyTypeFields } from "@/lib/body-type";
import {
  getPrimaryExerciseMuscle,
  normalizeExerciseEquipmentList,
  normalizeExerciseRecord
} from "@/lib/exercise-library";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { getSupabaseErrorCode } from "@/lib/supabase-errors";
import { createSupabaseUserClient } from "@/lib/supabase-user";
import { isPremium } from "@/lib/subscription";
import type { ExerciseRecord, QuizAnswers, WorkoutPlan } from "@/lib/types";
import { getUserAnswersByUserId } from "@/lib/user-answers";
import {
  adaptReplacementPrescription,
  callAIForReplacement,
  filterReplacementCandidates,
  pickPrepReplacement,
  rankReplacementOptions
} from "@/lib/workout-ai";
import { buildWorkoutSectionItems } from "@/lib/workout-section-items";
import { getUserLevelRow } from "@/lib/user-level-store";
import { applyPhaseLevel } from "@/lib/user-level";
import { resolveExerciseVideoUrl } from "@/lib/exercise-video";
import { formatMuscleLabel } from "@/lib/workout-strategy";

export const dynamic = "force-dynamic";

const SESSION_EXPIRED_MESSAGE = "Sua sessão expirou. Faça login novamente.";
const REPLACE_ERROR_MESSAGE = "Não foi possível substituir o exercício agora. Tente novamente.";
const WORKOUT_NOT_FOUND_MESSAGE = "Treino não encontrado.";
const EXERCISE_NOT_FOUND_MESSAGE = "Exercício não encontrado nessa sessão.";
const FREE_LIMIT_REACHED_MESSAGE = "Você atingiu o limite de substituições deste plano.";
const NO_CANDIDATES_MESSAGE = "Não há exercícios disponíveis como substitutos para esse perfil.";
const REPLACEMENT_NOT_FOUND_MESSAGE = "A IA não encontrou um substituto válido. Tente novamente.";

const VALID_REASONS = ["too_hard", "too_easy", "no_equipment", "dont_like"] as const;
type ReplacementReason = (typeof VALID_REASONS)[number];

type ReplaceExerciseBody = {
  workoutId?: unknown;
  workoutDayId?: unknown;
  exerciseName?: unknown;
  exerciseIndex?: unknown;
  reason?: unknown;
  // Fase 2 (escolha entre opções):
  // - "options": devolve as opções da IA e NÃO salva nada (Premium: até 3; Free: 1 + quantas ficam bloqueadas)
  // - "confirm": troca pelo exercício escolhido (replacementExerciseId), validado contra a lista de candidatos
  // - ausente: troca direta, a IA escolhe sozinha (usado por mobilidade/aquecimento)
  mode?: unknown;
  replacementExerciseId?: unknown;
};

type ReplaceMode = "auto" | "options" | "confirm";

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError(SESSION_EXPIRED_MESSAGE, 401);
    }

    const userId = auth.user.id;
    const userToken = request.headers.get("authorization")?.replace("Bearer ", "") ?? null;

    const supabase = createSupabaseUserClient(request);
    if (!supabase) {
      return jsonError(REPLACE_ERROR_MESSAGE, 500);
    }

    // --- Validar body ---
    const body = (await request.json().catch(() => ({}))) as ReplaceExerciseBody;

    if (typeof body.workoutId !== "string" || !body.workoutId.trim()) {
      return jsonError("workoutId é obrigatório.", 400);
    }
    if (typeof body.workoutDayId !== "string" || !body.workoutDayId.trim()) {
      return jsonError("workoutDayId é obrigatório.", 400);
    }
    if (typeof body.exerciseName !== "string" || !body.exerciseName.trim()) {
      return jsonError("exerciseName é obrigatório.", 400);
    }
    if (!VALID_REASONS.includes(body.reason as ReplacementReason)) {
      return jsonError("reason inválido. Use: too_hard, too_easy, no_equipment, dont_like.", 400);
    }

    const workoutId = body.workoutId.trim();
    const workoutDayId = body.workoutDayId.trim();
    const exerciseName = body.exerciseName.trim();
    const reason = body.reason as ReplacementReason;
    const mode: ReplaceMode = body.mode === "options" || body.mode === "confirm" ? body.mode : "auto";
    const chosenReplacementId =
      typeof body.replacementExerciseId === "string" && body.replacementExerciseId.trim()
        ? body.replacementExerciseId.trim()
        : null;
    if (mode === "confirm" && !chosenReplacementId) {
      return jsonError("replacementExerciseId é obrigatório para confirmar a troca.", 400);
    }

    // --- Buscar workout do usuário ---
    const { data: workoutRow, error: workoutError } = await supabase
      .from("workouts")
      .select("id, exercises, created_at, type, location")
      .eq("id", workoutId)
      .eq("user_id", userId)
      .maybeSingle();

    if (workoutError) {
      logError("REPLACE_EXERCISE", "Workout lookup failed", {
        user_id: userId,
        workout_id: workoutId,
        error_code: getSupabaseErrorCode(workoutError)
      });
      return jsonError(REPLACE_ERROR_MESSAGE, 500);
    }

    if (!workoutRow) {
      return jsonError(WORKOUT_NOT_FOUND_MESSAGE, 404);
    }

    // --- Parsear o workout ---
    const workout = workoutRow.exercises as WorkoutPlan | null;
    if (!workout || !Array.isArray(workout.sections)) {
      logWarn("REPLACE_EXERCISE", "Workout payload invalid or unreadable", {
        user_id: userId,
        workout_id: workoutId
      });
      return jsonError(WORKOUT_NOT_FOUND_MESSAGE, 404);
    }

    const dayIndex = parseInt(workoutDayId, 10);
    const section = workout.sections[dayIndex];
    if (!section) {
      return jsonError("Sessão não encontrada neste treino.", 404);
    }

    const normalizedTargetName = exerciseName.trim().toLowerCase();
    let exerciseIndex = section.exercises.findIndex(
      (ex) => ex.name.trim().toLowerCase() === normalizedTargetName
    );
    // Mobilidade fica numa lista própria da sessão (section.mobility).
    const mobilityIndex =
      exerciseIndex === -1
        ? (section.mobility ?? []).findIndex((ex) => ex.name.trim().toLowerCase() === normalizedTargetName)
        : -1;
    const isMobilityTarget = mobilityIndex !== -1;

    if (exerciseIndex === -1 && !isMobilityTarget) {
      logWarn("REPLACE_EXERCISE", "Exercise not found in section by name", {
        user_id: userId,
        workout_id: workoutId,
        exercise_name: exerciseName
      });
      return jsonError(EXERCISE_NOT_FOUND_MESSAGE, 404);
    }

    const originalExercise = isMobilityTarget ? (section.mobility ?? [])[mobilityIndex] : section.exercises[exerciseIndex];

    // Mobilidade e aquecimento: troca local (mesmo tipo), só "não gostei" / "equipamento indisponível".
    // Premium: troca livre (não conta no limite). Free: conta e segue o mesmo fluxo (anúncio premiado).
    const isPrepOriginal =
      isMobilityTarget || originalExercise.blockType === "mobility" || originalExercise.type === "mobility" || originalExercise.blockType === "warmup";
    if (isPrepOriginal && reason !== "dont_like" && reason !== "no_equipment") {
      return jsonError("Para mobilidade e aquecimento use: no_equipment ou dont_like.", 400);
    }
    // Mobilidade/aquecimento continuam com troca direta (sem tela de escolha).
    if (isPrepOriginal && mode !== "auto") {
      return jsonError("Mobilidade e aquecimento usam a troca direta.", 400);
    }

    // --- Verificar limite de substituições baseado no plano real do usuário ---
    // Free:    2 substituições por programa de treino
    // Premium: ilimitadas
    //
    // IMPORTANTE: ao gerar um programa novo, o app REAPROVEITA a mesma linha de
    // `workouts` (mesmo id) e só atualiza o created_at. Por isso contamos apenas as
    // substituições feitas DEPOIS do início do programa atual — senão as trocas de
    // programas antigos continuariam contando e o limite nunca zeraria.
    const userIsPremium = await isPremium(userId, userToken);
    const programStartedAt =
      typeof (workoutRow as { created_at?: unknown }).created_at === "string"
        ? ((workoutRow as { created_at: string }).created_at)
        : null;

    if (!userIsPremium) {
      // Free: conta total de substituições no programa
      let freeCountQuery = supabase
        .from("workout_exercise_replacements")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .eq("workout_id", workoutId);
      if (programStartedAt) {
        freeCountQuery = freeCountQuery.gte("created_at", programStartedAt);
      }
      const { count: replacementCount, error: countError } = await freeCountQuery;

      if (countError) {
        logError("REPLACE_EXERCISE", "Replacement count query failed", {
          user_id: userId,
          workout_id: workoutId,
          error_code: getSupabaseErrorCode(countError)
        });
        return jsonError(REPLACE_ERROR_MESSAGE, 500);
      }

      if ((replacementCount ?? 0) >= 2) {
        logInfo("REPLACE_EXERCISE", "Free plan replacement limit reached", {
          user_id: userId,
          workout_id: workoutId,
          count: replacementCount
        });
        return NextResponse.json({ success: false, error: "replacement_limit_reached", plan: "free" }, { status: 403 });
      }
    }
    // Premium: substituições ilimitadas (nov/2026) — não há contagem.

    // --- Carregar catálogo de exercícios ---
    const exerciseLibrary = await loadExerciseCatalog(supabase, userId);
    if (!exerciseLibrary.length) {
      logWarn("REPLACE_EXERCISE", "Exercise catalog empty", { user_id: userId });
      return jsonError(REPLACE_ERROR_MESSAGE, 500);
    }

    // --- Buscar respostas do usuário para o filtro ---
    const [savedAnswers, levelRow] = await Promise.all([
      getUserAnswersByUserId(supabase, userId),
      getUserLevelRow(supabase, userId).catch(() => null)
    ]);
    // Nível único: substituto segue a fase de evolução do app (sobe ou cai com o XP).
    const answers = applyPhaseLevel(buildRuntimeQuizAnswers(savedAnswers), levelRow?.current_phase);
    // Treino Extra: o substituto segue o local escolhido no questionário do extra
    // (ex.: programa em casa, extra no condomínio), não o local do programa.
    const extraRow = workoutRow as { type?: string | null; location?: string | null };
    if (extraRow.type === "extra" && extraRow.location) {
      answers.location = extraRow.location as typeof answers.location;
    }

    // --- Encontrar o ExerciseRecord original pelo nome ---
    const originalNameKey = originalExercise.name.trim().toLowerCase();
    const originalRecord = exerciseLibrary.find(
      (exercise) => exercise.name.trim().toLowerCase() === originalNameKey
    );

    if (!originalRecord) {
      logWarn("REPLACE_EXERCISE", "Original exercise not found in catalog", {
        user_id: userId,
        workout_id: workoutId,
        exercise_name: originalExercise.name
      });
      return jsonError(NO_CANDIDATES_MESSAGE, 422);
    }

    // --- Coletar IDs dos exercícios da sessão atual (via catálogo por nome) ---
    const sessionExerciseIds = section.exercises
      .map((exercise) => {
        const nameKey = exercise.name.trim().toLowerCase();
        return exerciseLibrary.find((record) => record.name.trim().toLowerCase() === nameKey)?.id ?? null;
      })
      .filter((id): id is string => id !== null);

    // --- Carregar lista de exercícios descartados pelo usuário ---
    // Esses exercícios não podem voltar como substitutos até o usuário
    // removê-los manualmente da lista (user_excluded_exercises).
    const { data: excludedRows, error: excludedReadError } = await supabase
      .from("user_excluded_exercises")
      .select("exercise_id")
      .eq("user_id", userId);

    if (excludedReadError) {
      logWarn("REPLACE_EXERCISE", "Excluded exercises read failed (non-blocking)", {
        user_id: userId,
        error_code: getSupabaseErrorCode(excludedReadError)
      });
    }

    const excludedExerciseIds = (excludedRows ?? []).map((row) => row.exercise_id as string);

    let replacementRecord: ExerciseRecord | undefined;

    if (isPrepOriginal) {
      const namesInWorkout = [...section.exercises, ...(section.mobility ?? [])].map((ex) => ex.name);
      const picked = pickPrepReplacement(originalRecord, namesInWorkout, answers, exerciseLibrary, excludedExerciseIds, reason);
      if (!picked) {
        logWarn("REPLACE_EXERCISE", "No prep replacement candidates found", {
          user_id: userId,
          workout_id: workoutId,
          exercise_name: originalExercise.name
        });
        return jsonError(NO_CANDIDATES_MESSAGE, 422);
      }
      replacementRecord = picked;
    } else {
      // --- Filtrar candidatos (removendo também os já descartados) ---
      // Treino com modelo: a troca mantém o tipo da vaga e, se o parceiro do bloco
      // combinado for máquina, evita outra máquina (regra: nunca máquina + máquina).
      const blockPartners = originalExercise.blockId
        ? section.exercises.filter((exercise, index) => index !== exerciseIndex && exercise.blockId === originalExercise.blockId)
        : [];
      const partnerIsMachine = blockPartners.some((partner) => {
        const record = exerciseLibrary.find((exercise) => exercise.name.trim().toLowerCase() === partner.name.trim().toLowerCase());
        return normalizeExerciseEquipmentList(
          (record?.equipment ?? record?.metadata?.equipment) as string | string[] | null | undefined
        ).some((item) => item === "machine" || item.includes("maquina"));
      });
      let candidates = filterReplacementCandidates(
        originalRecord,
        sessionExerciseIds,
        answers,
        exerciseLibrary,
        excludedExerciseIds,
        reason,
        { slotType: originalExercise.slotType ?? null, avoidMachine: partnerIsMachine }
      );

      // --- "Aparelho/material indisponível": evitar o MESMO equipamento ---
      // Ex.: original usa halteres → prioriza substitutos sem halteres. "machine" é
      // IGNORADO de propósito: a categoria não distingue qual máquina (faltar o leg
      // press não significa faltar a cadeira extensora), então outra máquina continua
      // valendo como substituta. Se não sobrar nenhum candidato, volta para a lista
      // completa para nunca travar a troca.
      if (reason === "no_equipment" && candidates.length) {
        const originalEquipment = normalizeExerciseEquipmentList(
          (originalRecord.equipment ?? originalRecord.metadata?.equipment) as string | string[] | null | undefined
        ).filter((item) => item !== "bodyweight" && item !== "machine");

        if (originalEquipment.length) {
          const blocked = new Set(originalEquipment);
          const withDifferentEquipment = candidates.filter(
            (candidate) => !candidate.equipment.some((item) => blocked.has(item))
          );
          if (withDifferentEquipment.length) {
            candidates = withDifferentEquipment;
          } else {
            logInfo("REPLACE_EXERCISE", "No candidate with different equipment, using full list", {
              user_id: userId,
              exercise_name: originalExercise.name,
              original_equipment: originalEquipment
            });
          }
        }
      }

      if (!candidates.length) {
        logWarn("REPLACE_EXERCISE", "No replacement candidates found", {
          user_id: userId,
          workout_id: workoutId,
          exercise_name: originalExercise.name
        });
        return jsonError(NO_CANDIDATES_MESSAGE, 422);
      }

      const originalForAI = {
        id: originalRecord.id,
        name: originalRecord.name,
        primaryMuscle: getPrimaryExerciseMuscle(originalRecord) ?? "",
        type: originalRecord.type ?? null,
        difficulty: originalRecord.difficulty ?? null
      };

      const candidateIdSet = new Set(candidates.map((c) => c.id));

      // --- Fase 2: buscar opções (não salva nada) ---
      if (mode === "options") {
        // Premium escolhe entre 3; Free recebe só a minha escolha (as outras aparecem bloqueadas).
        const optionIds = await rankReplacementOptions(originalForAI, reason, candidates, answers, userIsPremium ? 3 : 1);
        const options = optionIds
          .map((id) => exerciseLibrary.find((exercise) => exercise.id === id))
          .filter((record): record is ExerciseRecord => Boolean(record))
          .map((record) => ({
            id: record.id,
            name: record.name,
            difficulty: record.difficulty ?? null,
            primaryMuscle: getPrimaryExerciseMuscle(record) ? formatMuscleLabel(getPrimaryExerciseMuscle(record)) : null,
            videoUrl: resolveExerciseVideoUrl(record)
          }));
        if (!options.length) {
          return jsonError(NO_CANDIDATES_MESSAGE, 422);
        }
        // Free: quantas opções a mais o Premium veria (no máximo 2), sem revelar quais são.
        const lockedCount = userIsPremium ? 0 : Math.min(2, Math.max(0, candidates.length - options.length));
        logInfo("REPLACE_EXERCISE", "Replacement options offered", {
          user_id: userId,
          workout_id: workoutId,
          original_exercise_id: originalRecord.id,
          options_count: options.length,
          locked_count: lockedCount,
          reason
        });
        return jsonSuccess({ options, lockedCount });
      }

      // --- Fase 2: confirmar a escolha do aluno ---
      if (mode === "confirm") {
        if (!chosenReplacementId || !candidateIdSet.has(chosenReplacementId)) {
          logWarn("REPLACE_EXERCISE", "Chosen replacement not in candidate list", {
            user_id: userId,
            workout_id: workoutId,
            chosen_id: chosenReplacementId
          });
          return NextResponse.json(
            { success: false, error: "option_unavailable", message: "Essa opção não está mais disponível. Escolha outra." },
            { status: 409 }
          );
        }
        replacementRecord = exerciseLibrary.find((exercise) => exercise.id === chosenReplacementId);
      } else {
        // --- Troca direta: a IA escolhe sozinha (validar contra a lista de candidatos) ---
        let aiResult = await callAIForReplacement(originalForAI, reason, candidates, answers);

        if (!candidateIdSet.has(aiResult.replacementExerciseId)) {
          logWarn("REPLACE_EXERCISE", "AI returned exercise outside candidate list, retrying", {
            user_id: userId,
            workout_id: workoutId,
            returned_id: aiResult.replacementExerciseId,
            returned_name: aiResult.replacementExerciseName,
            candidates_count: candidates.length
          });

          aiResult = await callAIForReplacement(originalForAI, reason, candidates, answers);

          if (!candidateIdSet.has(aiResult.replacementExerciseId)) {
            logError("REPLACE_EXERCISE", "AI replacement not in candidate list after retry", {
              user_id: userId,
              workout_id: workoutId,
              returned_id: aiResult.replacementExerciseId,
              candidates_count: candidates.length
            });
            return NextResponse.json({ success: false, error: "replacement_not_found" }, { status: 422 });
          }
        }

        replacementRecord = exerciseLibrary.find((exercise) => exercise.id === aiResult.replacementExerciseId);
      }
    }

    if (!replacementRecord) {
      return NextResponse.json({ success: false, error: "replacement_not_found" }, { status: 422 });
    }

    // --- Substituir o exercício preservando a estrutura (séries, bloco combinado) ---
    // Repetições, descanso, tipo do bloco e técnica seguem o exercício NOVO
    // (ex.: isométrico "30s" trocado por dinâmico passa a ter repetições).
    const prescription = isPrepOriginal
      ? {}
      : adaptReplacementPrescription(originalExercise, replacementRecord, answers, section.trainingStyle ?? workout.trainingStyle ?? null);
    const updatedExercise = {
      ...originalExercise,
      ...prescription,
      name: replacementRecord.name,
      videoUrl: resolveExerciseVideoUrl(replacementRecord),
      primaryMuscles: replacementRecord.muscle_groups?.length
        ? [replacementRecord.muscle_groups[0]]
        : replacementRecord.muscle
        ? [replacementRecord.muscle]
        : [],
      secondaryMuscles: replacementRecord.muscle_groups?.slice(1) ?? [],
      muscleGroups: replacementRecord.muscle_groups ?? []
    };

    const updatedSections = workout.sections.map((section, index) => {
      if (index !== dayIndex) return section;

      const updatedExercises = isMobilityTarget
        ? section.exercises
        : section.exercises.map((exercise, exIndex) => (exIndex === exerciseIndex ? updatedExercise : exercise));
      const updatedMobility = isMobilityTarget
        ? (section.mobility ?? []).map((exercise, mobIndex) => (mobIndex === mobilityIndex ? updatedExercise : exercise))
        : section.mobility ?? [];

      // Reconstruir items a partir dos exercises atualizados para manter
      // consistência com buildTrainingExerciseRows, que usa items quando presentes.
      const updatedItems = buildWorkoutSectionItems(updatedMobility, updatedExercises);

      return {
        ...section,
        mobility: updatedMobility,
        exercises: updatedExercises,
        items: updatedItems
      };
    });

    const updatedWorkout: WorkoutPlan = { ...workout, sections: updatedSections };

    // --- Salvar workout atualizado ---
    const { data: updatedRows, error: updateError } = await supabase
      .from("workouts")
      .update({ exercises: updatedWorkout })
      .eq("id", workoutId)
      .eq("user_id", userId)
      .select("id");

    if (updateError) {
      logError("REPLACE_EXERCISE", "Workout update failed", {
        user_id: userId,
        workout_id: workoutId,
        error_code: getSupabaseErrorCode(updateError)
      });
      return jsonError(REPLACE_ERROR_MESSAGE, 500);
    }

    if (!updatedRows || updatedRows.length === 0) {
      logError("REPLACE_EXERCISE", "Workout update affected 0 rows — possible RLS block", {
        user_id: userId,
        workout_id: workoutId
      });
      return jsonError(REPLACE_ERROR_MESSAGE, 500);
    }

    // --- Registrar histórico de substituição ---
    // Premium + mobilidade/aquecimento = troca livre: não grava o histórico, que é o que
    // alimenta o contador do limite (assim não consome as 2 trocas da sessão).
    const skipHistory = isPrepOriginal && userIsPremium;
    const { error: historyError } = skipHistory
      ? { error: null }
      : await supabase.from("workout_exercise_replacements").insert({
          user_id: userId,
          workout_id: workoutId,
          workout_day_id: workoutDayId,
          original_exercise_id: originalRecord.id,
          replacement_exercise_id: replacementRecord.id,
          reason,
          plan_type_at_time: userIsPremium ? "premium" : "free"
        });

    if (historyError) {
      logWarn("REPLACE_EXERCISE", "Replacement history insert failed (non-blocking)", {
        user_id: userId,
        workout_id: workoutId,
        error_code: getSupabaseErrorCode(historyError)
      });
    }

    // --- Adicionar à lista de exercícios excluídos do usuário ---
    // Só exclui de vez quando o motivo é "não gostei" ou "equipamento indisponível".
    // "Muito difícil" / "muito fácil" NÃO excluem: o exercício pode voltar quando o
    // nível do aluno mudar, e assim o catálogo não se esgota com trocas ilimitadas.
    const shouldExclude = reason === "dont_like" || reason === "no_equipment";
    const { error: excludeError } = shouldExclude
      ? await supabase.from("user_excluded_exercises").upsert(
          {
            user_id: userId,
            exercise_id: originalRecord.id,
            exercise_name: originalRecord.name
          },
          { onConflict: "user_id,exercise_id", ignoreDuplicates: true }
        )
      : { error: null };

    if (excludeError) {
      logWarn("REPLACE_EXERCISE", "Excluded exercise insert failed (non-blocking)", {
        user_id: userId,
        exercise_id: originalRecord.id,
        error_code: getSupabaseErrorCode(excludeError)
      });
    }

    logInfo("REPLACE_EXERCISE", "Exercise replaced successfully", {
      user_id: userId,
      workout_id: workoutId,
      workout_day_id: workoutDayId,
      original_exercise_id: originalRecord.id,
      replacement_exercise_id: replacementRecord.id,
      reason
    });

    return jsonSuccess({
      replacedExercise: {
        id: replacementRecord.id,
        name: replacementRecord.name
      },
      updatedWorkout
    });
  } catch (error) {
    logError("REPLACE_EXERCISE", "Replace exercise unexpected failure", {
      error_detail: error instanceof Error ? error.message : String(error)
    });
    return jsonError(REPLACE_ERROR_MESSAGE, 500);
  }
}

// --- Helpers locais ---

async function loadExerciseCatalog(
  supabase: NonNullable<ReturnType<typeof createSupabaseUserClient>>,
  userId: string
) {
  const { data, error } = await supabase.from("exercises").select("*");

  if (error) {
    logWarn("REPLACE_EXERCISE", "Exercise catalog load failed", {
      user_id: userId,
      error_code: getSupabaseErrorCode(error)
    });
    return [] as ExerciseRecord[];
  }

  return ((data ?? []) as ExerciseRecord[]).map((exercise) => normalizeExerciseRecord(exercise));
}

function buildRuntimeQuizAnswers(savedAnswers?: QuizAnswers | null): QuizAnswers {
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
    focusRegion: savedAnswers?.focusRegion ?? "balanced",
    trainingStyle: savedAnswers?.trainingStyle ?? "personal",
    trainingStyles: Array.isArray(savedAnswers?.trainingStyles) ? savedAnswers.trainingStyles : undefined
  }) as QuizAnswers;
}

function toNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}
