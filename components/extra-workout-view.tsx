"use client";

// Treino Extra exibido DENTRO da tela de Treinos, como uma aba (igual aos Treinos A/B/C).
// Antes ele abria numa janela de tela cheia que cobria o menu inferior: o cronômetro
// ficava escondido, não dava para navegar no app e a substituição não funcionava.
// Aqui usamos as mesmas peças do treino do programa: cards de exercício, blocos
// combinados, última carga, barra de progresso colada no menu e cronômetro.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Clock, Loader2, Play, Zap } from "lucide-react";
import { createPortal } from "react-dom";
import { Card } from "@/components/ui";
import { ExpandableExerciseCard } from "@/components/expandable-exercise-card";
import { WorkoutProgressDock } from "@/components/workout-progress-dock";
import { WorkoutCompletionPopup } from "@/components/workout-completion-popup";
import { StartWorkoutConfirm } from "@/components/start-workout-confirm";
import { FeedbackFields, StatsRow } from "@/components/active-workout-watcher";
import { invalidateWorkoutCache } from "@/components/use-workout-app-state";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { trackEvent } from "@/lib/analytics-client";
import { buildTrainingExerciseRows, formatDurationLabel, type AppWorkoutData, type TrainingExerciseRow } from "@/lib/app-workout";
import { groupExerciseRows } from "@/lib/exercise-groups";
import { normalizeExerciseName } from "@/lib/exercise-weight-store";
import { scheduleIdleWorkoutNotification } from "@/lib/workout-idle-notification";
import {
  buildTimingPayload,
  clearActiveWorkout,
  clearExerciseDrafts,
  collectWeightsFromDrafts,
  formatDurationMinutes,
  getSessionDurationSeconds,
  isAutoFinishDue,
  markTrainedToday,
  readActiveWorkout,
  requestScreenWakeLock,
  subscribeActiveWorkout,
  writeActiveWorkout,
  type ActiveWorkoutSession
} from "@/lib/active-workout-session";
import type { WorkoutPlan } from "@/lib/types";
import { EXTRA_WORKOUT_FINISHED_EVENT, EXTRA_WORKOUT_UPDATED_EVENT, setExtraTabOpen } from "@/lib/extra-workout-events";

export const EXTRA_WORKOUT_KEY = "extra_A";


export type ExtraWorkoutViewPayload = {
  workout: WorkoutPlan;
  workoutId: string;
  expiresAt: string | null;
};

const STYLE_LABELS: Record<string, string> = {
  musculacao: "Musculação",
  funcional: "Funcional",
  hiit: "HIIT",
  calistenia: "Calistenia"
};

// Linha de exercício + em qual seção do treino ele está (a substituição precisa saber).
type ExtraRow = TrainingExerciseRow & { sectionIndex: number };

function formatCountdown(expiresAt: string | null, now: number) {
  if (!expiresAt) return "";
  const diff = new Date(expiresAt).getTime() - now;
  if (diff <= 0) return "Expirado";
  const h = Math.floor(diff / 3_600_000);
  const m = Math.floor((diff % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}min` : `${m}min`;
}

export function ExtraWorkoutView({
  data,
  payload,
  onWorkoutChange,
  onExpired,
  onFinished
}: {
  data: AppWorkoutData;
  payload: ExtraWorkoutViewPayload;
  /** Treino atualizado (ex.: depois de substituir um exercício). */
  onWorkoutChange: (workout: WorkoutPlan) => void;
  /** Passou das 4 horas sem treino em andamento: o extra some. */
  onExpired: () => void;
  /** Treino registrado e comemoração fechada: volta para os Treinos A/B/C. */
  onFinished: () => void;
}) {
  const userId = data.user.id;
  const { workout, workoutId, expiresAt } = payload;

  const [openExerciseId, setOpenExerciseId] = useState<string | null>(null);
  const [exerciseProgress, setExerciseProgress] = useState<Record<string, { done: number; total: number }>>({});
  const [activeSession, setActiveSession] = useState<ActiveWorkoutSession | null>(null);
  const [pendingStartAction, setPendingStartAction] = useState<(() => void) | null>(null);
  const exploringRef = useRef(false);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);
  const [showFinish, setShowFinish] = useState(false);
  const autoPromptedRef = useRef(false);
  const [liked, setLiked] = useState<boolean | null>(null);
  const [intensity, setIntensity] = useState<number | null>(null);
  const [completing, setCompleting] = useState(false);
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [celebration, setCelebration] = useState<{ summary: string | null; xpGained: number | null } | null>(null);
  const [replacedNames, setReplacedNames] = useState<Set<string>>(new Set());
  const [lastWeightsMap, setLastWeightsMap] = useState<Record<string, number>>({});
  const [now, setNow] = useState(() => Date.now());
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    setExtraTabOpen(true);
    return () => setExtraTabOpen(false);
  }, []);

  // Todos os exercícios do extra, na ordem, com a seção de cada um.
  const rows = useMemo<ExtraRow[]>(
    () =>
      workout.sections.flatMap((section, sectionIndex) =>
        buildTrainingExerciseRows(section).map((row) => ({ ...row, sectionIndex }))
      ),
    [workout]
  );
  const groups = useMemo(
    () => groupExerciseRows(rows, (a, b) => a.sectionIndex === b.sectionIndex),
    [rows]
  );

  // Contagem regressiva das 4 horas.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);
  const countdown = formatCountdown(expiresAt, now);

  useEffect(() => {
    const sync = () => setActiveSession(readActiveWorkout());
    sync();
    return subscribeActiveWorkout(sync);
  }, []);

  const extraSession =
    activeSession && activeSession.userId === userId && activeSession.workoutType === "extra" && !isAutoFinishDue(activeSession)
      ? activeSession
      : null;
  const hasExtraSession = Boolean(extraSession);

  // Expirou e não há treino em andamento: sai da aba do Extra.
  useEffect(() => {
    if (countdown === "Expirado" && !hasExtraSession && !celebration) onExpired();
  }, [countdown, hasExtraSession, celebration, onExpired]);

  // Última carga usada em cada exercício (mesma busca do treino do programa).
  useEffect(() => {
    if (!rows.length) return;
    const names = rows.map((row) => row.name).join(",");
    fetchWithAuth(`/api/exercise-weight/batch?exercises=${encodeURIComponent(names)}`)
      .then((res) => res.json())
      .then((result) => {
        if (result?.success && result.data) setLastWeightsMap(result.data as Record<string, number>);
      })
      .catch(() => {});
  }, [rows]);

  // Barra de progresso: anda a cada série marcada.
  const progress = useMemo(() => {
    let setsDone = 0;
    let setsTotal = 0;
    let exercisesDone = 0;
    const segments: number[] = [];
    rows.forEach((row) => {
      const reported = exerciseProgress[row.id];
      const total = reported?.total ?? Math.max(row.plannedSetsCount ?? 1, 1);
      const done = Math.min(reported?.done ?? 0, total);
      setsDone += done;
      setsTotal += total;
      segments.push(total);
      if (total > 0 && done >= total) exercisesDone += 1;
    });
    return { setsDone, setsTotal, exercisesDone, exercisesTotal: rows.length, segments };
  }, [exerciseProgress, rows]);
  const allSetsDone = progress.setsTotal > 0 && progress.setsDone >= progress.setsTotal;

  const handleProgressChange = useCallback((exerciseId: string, done: number, total: number) => {
    setExerciseProgress((prev) => {
      const current = prev[exerciseId];
      if (current && current.done === done && current.total === total) return prev;
      return { ...prev, [exerciseId]: { done, total } };
    });
  }, []);

  // Mantém os totais do treino salvo atualizados (pílula e fechamento automático).
  useEffect(() => {
    const saved = readActiveWorkout();
    if (!saved || saved.userId !== userId || saved.workoutType !== "extra") return;
    if (
      saved.setsDone === progress.setsDone &&
      saved.setsTotal === progress.setsTotal &&
      saved.exercisesDone === progress.exercisesDone &&
      saved.exercisesTotal === progress.exercisesTotal
    ) {
      return;
    }
    writeActiveWorkout({
      ...saved,
      setsDone: progress.setsDone,
      setsTotal: progress.setsTotal,
      exercisesDone: progress.exercisesDone,
      exercisesTotal: progress.exercisesTotal
    });
  }, [progress, userId]);

  // Tela sempre acesa durante o extra em andamento.
  useEffect(() => {
    if (!hasExtraSession) return;
    let lock: { release: () => Promise<void> } | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== "visible") return;
      const acquired = await requestScreenWakeLock();
      if (cancelled) {
        void acquired?.release().catch(() => {});
        return;
      }
      lock = acquired;
    };
    void acquire();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void acquire();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void lock?.release().catch(() => {});
    };
  }, [hasExtraSession]);

  // Marcou todas as séries: pergunta se quer finalizar (uma vez; se desmarcar algo, pode perguntar de novo).
  useEffect(() => {
    if (!allSetsDone) {
      autoPromptedRef.current = false;
      return;
    }
    if (hasExtraSession && !autoPromptedRef.current) {
      autoPromptedRef.current = true;
      setShowFinish(true);
    }
  }, [allSetsDone, hasExtraSession]);

  function isExerciseDone(exerciseId: string) {
    const reported = exerciseProgress[exerciseId];
    return Boolean(reported && reported.total > 0 && reported.done >= reported.total);
  }

  // Inicia (ou atualiza) o extra em andamento. Só um treino aberto por vez.
  function startOrTouch(hadActivity: boolean, fromStartButton = false): boolean {
    const time = Date.now();
    const saved = readActiveWorkout();
    const savedActive = saved && saved.userId === userId && !isAutoFinishDue(saved, time) ? saved : null;
    if (savedActive && savedActive.workoutType !== "extra") {
      setBlockedMessage("Você tem um treino do programa em andamento. Finalize-o antes de começar o extra.");
      return false;
    }
    const base = savedActive;
    // Explorando: marcar séries não inicia o extra (só o botão "Iniciar treino").
    if (!base && exploringRef.current && !fromStartButton) return false;
    setBlockedMessage(null);
    writeActiveWorkout({
      v: 1,
      userId,
      workoutType: "extra",
      workoutId,
      workoutKey: EXTRA_WORKOUT_KEY,
      workoutTitle: "Treino Extra",
      estimatedLabel: estimatedLabel || null,
      startedAt: base?.startedAt ?? time,
      lastActivityAt: time,
      hadActivity: Boolean(base?.hadActivity) || hadActivity,
      setsDone: progress.setsDone,
      setsTotal: progress.setsTotal,
      exercisesDone: progress.exercisesDone,
      exercisesTotal: rows.length,
      exercises: rows.map((row) => ({ id: row.id, name: row.name }))
    });
    void scheduleIdleWorkoutNotification({ lastActivityAt: time, workoutTitle: "Treino Extra", askPermission: !base });
    if (!base) {
      trackEvent("cta_click", userId, { source: hadActivity ? "extra_workout_started_by_set" : "extra_workout_started" });
    }
    return true;
  }

  function handleStart() {
    exploringRef.current = false;
    if (!startOrTouch(false, true)) return;
    if (!openExerciseId) {
      const first = rows.find((row) => !isExerciseDone(row.id));
      if (first) setOpenExerciseId(first.id);
    }
  }

  // Antes de MARCAR uma série sem extra em andamento: pergunta se vai começar agora.
  function handleBeforeSetActivity(proceed: () => void) {
    const saved = readActiveWorkout();
    const hasSession = Boolean(saved && saved.userId === userId && !isAutoFinishDue(saved));
    if (hasSession || exploringRef.current) {
      proceed();
      return;
    }
    setPendingStartAction(() => proceed);
    trackEvent("cta_click", userId, { source: "extra_workout_start_confirm_shown" });
  }

  // Bloco combinado: após marcar uma série, vai direto ao próximo exercício do bloco.
  function findNextInCombinedGroup(exerciseId: string) {
    const group = groups.find((items) => items.length > 1 && items.some((item) => item.exercise.id === exerciseId));
    if (!group) return null;
    const position = group.findIndex((item) => item.exercise.id === exerciseId);
    for (let step = 1; step < group.length; step += 1) {
      const candidate = group[(position + step) % group.length].exercise;
      if (!isExerciseDone(candidate.id)) return candidate.id;
    }
    return null;
  }

  function vibrate() {
    try {
      navigator.vibrate?.(20);
    } catch {
      // sem vibração neste aparelho
    }
  }

  function handleSetActivity(
    exerciseId: string,
    info: { completedSets: number; totalSets: number; isComplete: boolean; marked?: boolean }
  ) {
    if (!startOrTouch(true)) return;
    if (info.marked) {
      const nextInBlock = findNextInCombinedGroup(exerciseId);
      if (nextInBlock) {
        vibrate();
        setOpenExerciseId(nextInBlock);
        return;
      }
    }
    if (!info.isComplete) return;
    vibrate();
    const index = rows.findIndex((row) => row.id === exerciseId);
    const ordered = [...rows.slice(index + 1), ...rows.slice(0, Math.max(index, 0))];
    const next = ordered.find((row) => row.id !== exerciseId && !isExerciseDone(row.id));
    setOpenExerciseId(next?.id ?? null);
  }

  // Substituição: o servidor devolve o treino atualizado.
  async function handleExerciseReplaced(newName: string, updatedWorkout?: WorkoutPlan) {
    if (newName) setReplacedNames((prev) => new Set([...prev, newName]));
    let next = updatedWorkout ?? null;
    if (!next) {
      try {
        const res = await fetchWithAuth("/api/workout/extra");
        const json = (await res.json()) as { data?: { workout?: WorkoutPlan | null } };
        next = json?.data?.workout ?? null;
      } catch {
        next = null;
      }
    }
    if (next) {
      onWorkoutChange(next);
      window.dispatchEvent(new CustomEvent(EXTRA_WORKOUT_UPDATED_EVENT, { detail: { workout: next } }));
    }
  }

  async function handleConfirmFinish() {
    if (completing) return;
    setCompleting(true);
    setCompleteError(null);
    try {
      const saved = readActiveWorkout();
      const session = saved && saved.userId === userId && saved.workoutType === "extra" ? saved : null;
      const res = await fetchWithAuth("/api/workout/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workoutType: "extra",
          workoutId,
          workoutKey: EXTRA_WORKOUT_KEY,
          exerciseWeights: collectWeightsFromDrafts(
            userId,
            EXTRA_WORKOUT_KEY,
            rows.map((row) => ({ id: row.id, name: row.name }))
          ),
          liked,
          intensityLevel: intensity,
          timing: session
            ? buildTimingPayload(
                { ...session, setsDone: progress.setsDone, setsTotal: progress.setsTotal },
                allSetsDone ? "all_done" : "manual"
              )
            : null
        })
      });
      if (!res.ok) {
        setCompleteError("Não conseguimos registrar agora. Verifique a internet e tente de novo.");
        return;
      }
      // XP ganho (selo no popup). Se a leitura falhar, o popup aparece sem o selo.
      const body = (await res.json().catch(() => null)) as { data?: { xp_result?: { xpGained?: number } | null } } | null;
      const xpGained = body?.data?.xp_result?.xpGained ?? null;

      const seconds = session ? getSessionDurationSeconds(session, "manual") : null;
      const summary =
        session && seconds !== null
          ? [
              formatDurationMinutes(seconds),
              `${progress.setsDone} séries`,
              `${progress.exercisesDone}/${progress.exercisesTotal} exercícios`
            ].join(" · ")
          : null;

      invalidateWorkoutCache();
      markTrainedToday(userId);
      clearExerciseDrafts(userId, EXTRA_WORKOUT_KEY);
      if (session) clearActiveWorkout();
      trackEvent("extra_workout_completed", userId, { with_feedback: liked !== null && intensity !== null });
      window.dispatchEvent(new CustomEvent(EXTRA_WORKOUT_FINISHED_EVENT));
      setShowFinish(false);
      setCelebration({ summary, xpGained });
    } catch {
      setCompleteError("Não conseguimos registrar agora. Verifique a internet e tente de novo.");
    } finally {
      setCompleting(false);
    }
  }

  const estimatedLabel = formatDurationLabel(workout.estimatedDurationMinutes, workout.durationRange ?? null);
  const styleLabel = workout.trainingStyle ? STYLE_LABELS[workout.trainingStyle] ?? "" : "";

  return (
    <>
      <Card className="space-y-2 border-yellow-500/25 p-5 shadow-none sm:p-6">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Zap className="h-5 w-5 shrink-0 text-yellow-400" aria-hidden />
              <h2 className="text-[22px] font-semibold leading-tight text-white">Treino Extra</h2>
            </div>
            {countdown && countdown !== "Expirado" ? (
              <p className="mt-1 flex items-center gap-1 text-[11px] text-white/45">
                <Clock className="h-3 w-3" aria-hidden />
                Expira em {countdown}
              </p>
            ) : null}
          </div>
          {estimatedLabel ? (
            <div className="shrink-0 text-right">
              <p className="text-[0.65rem] font-semibold uppercase tracking-[0.18em] text-yellow-400/85">Tempo estimado</p>
              <p className="mt-0.5 text-base font-semibold text-white">{estimatedLabel}</p>
            </div>
          ) : null}
        </div>
        {styleLabel || workout.sections[0]?.sessionFormat ? (
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-yellow-400/80">
            {[styleLabel, workout.sections[0]?.sessionFormat?.label].filter(Boolean).join(" · ")}
          </p>
        ) : null}
        {workout.sections[0]?.sessionFormat?.protocol ? (
          <p className="text-xs text-white/55">{workout.sections[0].sessionFormat.protocol}</p>
        ) : null}
        {workout.sections[0]?.sessionFormat?.description ? (
          <p className="text-xs leading-snug text-white/45">{workout.sections[0].sessionFormat.description}</p>
        ) : null}
      </Card>

      <div className="space-y-3">
        {groups.map((group) => {
          const isCombinedGroup = group.length > 1;
          const cards = group.map(({ exercise, index }, position) => {
            const partners = isCombinedGroup ? group.filter((_, i) => i !== position) : [];
            const nextInGroup = isCombinedGroup ? group[(position + 1) % group.length] : null;
            return (
              <ExpandableExerciseCard
                key={exercise.id}
                data={data}
                workoutKey={EXTRA_WORKOUT_KEY}
                exercise={exercise}
                index={index}
                expanded={openExerciseId === exercise.id}
                onToggle={(id) => setOpenExerciseId((prev) => (prev === id ? null : id))}
                workoutId={workoutId}
                workoutDayId={String(exercise.sectionIndex)}
                exerciseIndex={index}
                exerciseName={exercise.name}
                replacementLimitReached={false}
                replacementCount={0}
                isPremiumUser
                isReplaced={replacedNames.has(exercise.name)}
                onExerciseReplaced={handleExerciseReplaced}
                initialWeightKg={lastWeightsMap[normalizeExerciseName(exercise.name)] ?? null}
                onProgressChange={handleProgressChange}
                onSetActivity={handleSetActivity}
                onBeforeSetActivity={handleBeforeSetActivity}
                combinedPartnerNames={partners.map((item) => item.exercise.name)}
                nextCombinedExerciseId={nextInGroup?.exercise.id ?? null}
                combinedRestHint={
                  isCombinedGroup && nextInGroup
                    ? position === group.length - 1
                      ? { kind: "rest", backToName: nextInGroup.exercise.name }
                      : { kind: "pending", nextName: nextInGroup.exercise.name }
                    : null
                }
              />
            );
          });
          return (
            <Fragment key={group.map((item) => item.exercise.id).join("|")}>
              {isCombinedGroup ? (
                <div className="space-y-2 rounded-[30px] border border-primary/30 bg-primary/[0.05] p-2">
                  <p className="px-3 pt-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-primary">
                    {[
                      group[0].exercise.technique || "Combinado",
                      group[0].exercise.plannedSetsCount
                        ? `${group[0].exercise.plannedSetsCount} ${group[0].exercise.plannedSetsCount === 1 ? "rodada" : "rodadas"}`
                        : null,
                      "descanse só no final"
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                  {cards}
                </div>
              ) : (
                cards
              )}
            </Fragment>
          );
        })}

        {blockedMessage ? (
          <p className="rounded-[18px] border border-red-500/20 bg-red-500/8 px-4 py-3 text-center text-sm text-red-300">
            {blockedMessage}
          </p>
        ) : null}

        {/* Antes do treino: "Iniciar treino". Durante: barra de progresso colada no menu (com o cronômetro). */}
        {completing && !showFinish ? null : extraSession ? (
          <WorkoutProgressDock
            title="Treino Extra"
            startedAt={extraSession.startedAt}
            setsDone={progress.setsDone}
            setsTotal={progress.setsTotal}
            exercisesDone={progress.exercisesDone}
            exercisesTotal={progress.exercisesTotal}
            segments={progress.segments}
            onFinish={() => setShowFinish(true)}
          />
        ) : (
          <div className="pointer-events-none fixed inset-x-0 bottom-[calc(5.9rem+var(--app-safe-bottom)+var(--admob-banner-h))] z-30 flex justify-center">
            <button
              type="button"
              onClick={handleStart}
              className="pointer-events-auto inline-flex h-[3.25rem] items-center gap-2.5 rounded-full bg-gradient-to-b from-primary to-primaryStrong px-7 text-[15px] font-bold text-black shadow-[0_12px_34px_rgba(34,197,94,0.45)] transition active:scale-95"
            >
              <Play className="h-4 w-4 fill-current" />
              Iniciar treino
            </button>
          </div>
        )}
        {/* Espaço para o último exercício não ficar escondido atrás da barra/botão. */}
        <div className="h-16" aria-hidden />
      </div>

      {pendingStartAction ? (
        <StartWorkoutConfirm
          onConfirm={() => {
            const proceed = pendingStartAction;
            setPendingStartAction(null);
            exploringRef.current = false;
            trackEvent("cta_click", userId, { source: "extra_workout_start_confirmed" });
            // Inicia o tempo do treino já na confirmação (o cronômetro da mobilidade não marca série).
            startOrTouch(true);
            proceed();
          }}
          onExplore={() => {
            setPendingStartAction(null);
            exploringRef.current = true;
            trackEvent("cta_click", userId, { source: "extra_workout_start_exploring" });
          }}
        />
      ) : null}

      {showFinish && extraSession ? (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 px-4 pb-[calc(2rem+var(--app-safe-bottom))] sm:items-center sm:pb-0">
          <div className="max-h-[calc(100dvh-2rem-var(--app-safe-top))] w-full max-w-sm overflow-y-auto rounded-[24px] border border-white/10 bg-[#111] p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-white">{allSetsDone ? "Treino completo! 💪" : "Finalizar treino?"}</h3>
            <p className="mt-1 text-sm leading-6 text-white/62">
              {allSetsDone
                ? "Todas as séries marcadas. Mandou bem!"
                : progress.setsDone > 0
                  ? `Você fez ${progress.exercisesDone} de ${progress.exercisesTotal} exercícios. Quer finalizar mesmo assim?`
                  : "Você ainda não marcou nenhuma série. Quer finalizar mesmo assim?"}
            </p>
            <StatsRow
              items={[
                { value: formatDurationMinutes(getSessionDurationSeconds(extraSession, "manual")), label: "tempo" },
                { value: `${progress.setsDone}/${progress.setsTotal}`, label: "séries" },
                { value: `${progress.exercisesDone}/${progress.exercisesTotal}`, label: "exercícios" }
              ]}
            />
            <FeedbackFields liked={liked} intensity={intensity} onLiked={setLiked} onIntensity={setIntensity} />
            {completeError ? <p className="mt-3 text-sm text-red-300">{completeError}</p> : null}
            <div className="mt-5 flex flex-col gap-3 min-[380px]:flex-row">
              <button
                type="button"
                onClick={() => setShowFinish(false)}
                disabled={completing}
                className="h-12 flex-1 rounded-2xl border border-white/15 text-sm font-semibold text-white disabled:opacity-60"
              >
                Continuar treinando
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmFinish()}
                disabled={completing}
                className="inline-flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl bg-primary text-sm font-bold text-black disabled:opacity-60"
              >
                {completing ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                {completing ? "Salvando..." : "Confirmar"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {mounted && celebration
        ? createPortal(
            <WorkoutCompletionPopup
              summary={celebration.summary}
              xpGained={celebration.xpGained}
              onClose={() => {
                setCelebration(null);
                onFinished();
              }}
            />,
            document.body
          )
        : null}
    </>
  );
}
