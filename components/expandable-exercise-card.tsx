"use client";

import clsx from "clsx";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowLeftRight, Check, ChevronDown, ChevronRight, Loader2, Maximize2, PlayCircle, TrendingUp, X, Crown } from "lucide-react";
import { Button, Card } from "@/components/ui";
import { UpsellModal, type UpsellReason } from "@/components/upsell-modal";
import { ReplacementPicker, type ReplacementOption } from "@/components/replacement-picker";
import { useConsentPreferences } from "@/components/consent-provider";
import { useAdMobAvailable } from "@/components/RewardedAdButton";
import { preloadRewardedAd, showRewardedAd } from "@/lib/admob";
import { trackEvent } from "@/lib/analytics-client";
import { announceSetCompleted, type CombinedRestHint } from "@/lib/rest-timer-store";
import { type AppWorkoutData, type TrainingExerciseRow } from "@/lib/app-workout";
import { WeightChartModal } from "@/components/weight-chart-modal";
import { PrepSetRow } from "@/components/prep-set-row";
import { parsePrepPrescription } from "@/lib/prep-prescription";
import { CoachTipInline } from "@/components/coach-tips";
import type { CoachTip } from "@/lib/coach-tips";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { parseProviderVideoRef } from "@/lib/exercise-video";
import { resolveVideoPoster, toEmbedUrl } from "@/lib/video-embed";
import {
  exerciseDraftKey,
  readExerciseDraftRaw,
  removeExerciseDraftRaw,
  writeExerciseDraftRaw
} from "@/lib/active-workout-session";

// Vídeos de fornecedor (YMove) tocam no máximo 3 vezes por play.
const PROVIDER_VIDEO_MAX_PLAYS = 3;

// App Android (Capacitor) sem tela cheia nativa: o Capacitor cancela qualquer pedido de tela cheia
// (o YouTube não amplia e o vídeo da YMove some). Nesses aparelhos ampliamos o vídeo "por cima de tudo".
// A versão do app que já sabe fazer tela cheia nativa se identifica com "HDTNativeFullscreen".
function needsOverlayFullscreen() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /Android/i.test(ua) && (/HoraDoTreinoApp/i.test(ua) || /; wv\)/i.test(ua)) && !/HDTNativeFullscreen/i.test(ua);
}

type ExerciseSetEntry = {
  weightKg: string;
  reps: string;
  completed: boolean;
};

type ExerciseExecutionDraft = {
  setEntries: ExerciseSetEntry[];
  completedSets: number;
  preferredRestSeconds: number | null;
  lastCompletedWeightKg: string | null;
  lastCompletedReps: string | null;
};

type FeedbackState = {
  tone: "success" | "info";
  text: string;
};

export function ExpandableExerciseCard({
  data,
  workoutKey,
  exercise,
  index,
  expanded,
  onToggle,
  workoutId,
  workoutDayId,
  exerciseIndex,
  exerciseName,
  replacementLimitReached,
  replacementCount,
  replacementsRemaining,
  isPremiumUser = false,
  isReplaced = false,
  onExerciseReplaced,
  initialWeightKg = null,
  onCompletionChange,
  onProgressChange,
  onSetActivity,
  onBeforeSetActivity,
  coachTip = null,
  onCoachTipDismiss,
  combinedPartnerNames = null,
  nextCombinedExerciseId = null,
  combinedRestHint = null,
  allowReplacement = true
}: {
  data: AppWorkoutData;
  workoutKey: string;
  exercise: TrainingExerciseRow;
  index: number;
  expanded: boolean;
  onToggle: (exerciseId: string) => void;
  workoutId: string;
  workoutDayId: string;
  exerciseIndex: number;
  exerciseName: string;
  replacementLimitReached: boolean;
  replacementCount: number;
  replacementsRemaining?: number;
  isPremiumUser?: boolean;
  isReplaced?: boolean;
  onExerciseReplaced: (newExerciseName: string, updatedWorkout?: import("@/lib/types").WorkoutPlan) => void;
  initialWeightKg?: number | null;
  // Avisa o componente pai (TrainingScreen) sempre que a conclusão deste exercício muda.
  // isComplete = true quando todas as séries planejadas estão marcadas como concluídas.
  onCompletionChange?: (exerciseId: string, isComplete: boolean) => void;
  // Quantas séries estão marcadas (inclusive na carga inicial). Alimenta a barra de progresso.
  onProgressChange?: (exerciseId: string, completedSets: number, totalSets: number) => void;
  // Chamado só quando a PESSOA marca/desmarca séries (inicia o treino e conta como atividade).
  onSetActivity?: (
    exerciseId: string,
    info: { completedSets: number; totalSets: number; isComplete: boolean; marked?: boolean }
  ) => void;
  // Chamado ANTES de MARCAR série(s): o pai pode pedir confirmação ("Vai começar o
  // treino agora?"). A marcação só acontece quando o pai chama proceed().
  onBeforeSetActivity?: (proceed: () => void) => void;
  // Dica do Renato de carga (aumentar/diminuir), só com o treino em andamento.
  coachTip?: CoachTip | null;
  onCoachTipDismiss?: (tipId: string) => void;
  // Nomes dos outros exercícios do mesmo bloco combinado (vazio/null = exercício isolado).
  combinedPartnerNames?: string[] | null;
  // Próximo exercício do bloco combinado: ao tocar em "Exercício combinado com", abre este.
  nextCombinedExerciseId?: string | null;
  // Mensagem do cronômetro ao marcar série neste exercício (só em bloco combinado).
  combinedRestHint?: CombinedRestHint | null;
  // Modo programa/consultoria: o treino é do Renato, sem substituição.
  allowReplacement?: boolean;
}) {
  const storageKey = useMemo(
    () => exerciseDraftKey(data.user.id, workoutKey, exercise.id),
    [data.user.id, exercise.id, workoutKey]
  );
  const [draft, setDraft] = useState<ExerciseExecutionDraft | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [showVideo, setShowVideo] = useState(false);
  // Vídeo de fornecedor externo (YMove): o link é buscado na hora do play e vence em 48h.
  const [providerVideoSrc, setProviderVideoSrc] = useState<string | null>(null);
  const [loadingProviderVideo, setLoadingProviderVideo] = useState(false);
  const [providerVideoError, setProviderVideoError] = useState(false);
  const providerVideoRetried = useRef(false);
  // Toca 3 vezes e para (economiza minutos do plano da YMove).
  const providerVideoRef = useRef<HTMLVideoElement | null>(null);
  const providerVideoPlays = useRef(0);
  // Tela cheia do vídeo YMove. Usa a tela cheia nativa quando o aparelho deixa;
  // senão (ex.: WebView do app), abre o vídeo por cima de tudo, deitado se o celular estiver em pé.
  const [providerFullscreen, setProviderFullscreen] = useState<null | { rotate: boolean }>(null);
  // YouTube no app Android antigo: botão próprio de ampliar (o do player não funciona ali).
  const [overlayFullscreenMode, setOverlayFullscreenMode] = useState(false);
  const [youtubeFullscreen, setYoutubeFullscreen] = useState(false);
  const [showWeightChart, setShowWeightChart] = useState(false);
  const [showReplaceModal, setShowReplaceModal] = useState(false);
  const [replaceReason, setReplaceReason] = useState<string | null>(null);
  const [isReplacing, setIsReplacing] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const [replaceLimitError, setReplaceLimitError] = useState(false);
  const [showUpsell, setShowUpsell] = useState(false);
  const [upsellReason, setUpsellReason] = useState<UpsellReason>("replacement_limit");
  // Tela de escolha do substituto (Fase 2): opções da IA, bloqueadas (Free) e confirmação.
  const [pickerOptions, setPickerOptions] = useState<ReplacementOption[] | null>(null);
  const [pickerLockedCount, setPickerLockedCount] = useState(0);
  const [confirmingChoice, setConfirmingChoice] = useState(false);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [wasReplaced, setWasReplaced] = useState(false);
  // Plano free no app com AdMob: cada troca é liberada com um vídeo curto.
  const adMobAvailable = useAdMobAvailable();
  const { preferences: consentPreferences } = useConsentPreferences();
  const [loadingRewardedAd, setLoadingRewardedAd] = useState(false);
  const replaceRequiresVideo = !isPremiumUser && adMobAvailable;

  // Abriu a janela de troca: já deixa o vídeo carregando.
  useEffect(() => {
    if (showReplaceModal && replaceRequiresVideo) void preloadRewardedAd(consentPreferences.ads);
  }, [showReplaceModal, replaceRequiresVideo, consentPreferences.ads]);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const current = readExerciseDraft(storageKey, exercise.plannedRestSeconds, exercise.plannedRepsLabel, exercise.plannedSetsCount);
    setDraft(current);

    // Usa o peso inicial carregado em batch pelo componente pai (sem chamada de API individual)
    const hasAnyWeight = current.setEntries.some((e) => e.weightKg !== "");
    if (hasAnyWeight || !initialWeightKg) return;

    setDraft((prev) => {
      const base = prev ?? current;
      const anyFilled = base.setEntries.some((e) => e.weightKg !== "");
      if (anyFilled) return base;
      return {
        ...base,
        setEntries: base.setEntries.map((e) => ({ ...e, weightKg: String(initialWeightKg) }))
      };
    });
  }, [exercise.plannedRepsLabel, exercise.plannedRestSeconds, exercise.plannedSetsCount, initialWeightKg, storageKey]);

  useEffect(() => {
    if (!draft || typeof window === "undefined") {
      return;
    }

    writeExerciseDraftRaw(storageKey, JSON.stringify(draft));
  }, [draft, storageKey]);

  useEffect(() => {
    if (!showVideo || !providerVideoSrc) return;
    const handleVisibility = () => {
      if (document.visibilityState === "hidden") providerVideoRef.current?.pause();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [showVideo, providerVideoSrc]);

  useEffect(() => {
    if (!expanded) {
      setProviderFullscreen(null);
      setYoutubeFullscreen(false);
      setShowVideo(false);
      setProviderVideoSrc(null);
      setProviderVideoError(false);
      setFeedback(null);
      return;
    }

    trackEvent("cta_click", data.user.id, {
      source: "exercise_inline_open",
      workout_key: workoutKey,
      exercise_name: exercise.name
    });
  }, [data.user.id, exercise.name, expanded, workoutKey]);

  useEffect(() => {
    if (!expanded || typeof window === "undefined") {
      return;
    }

    let frameA = 0;
    let frameB = 0;

    frameA = window.requestAnimationFrame(() => {
      frameB = window.requestAnimationFrame(() => {
        containerRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "start"
        });
      });
    });

    return () => {
      window.cancelAnimationFrame(frameA);
      window.cancelAnimationFrame(frameB);
    };
  }, [expanded]);

  useEffect(() => {
    if (!expanded || typeof window === "undefined") {
      return;
    }

    window.dispatchEvent(
      new CustomEvent("hdt-rest-suggestion", {
        detail: {
          seconds: draft?.preferredRestSeconds ?? exercise.plannedRestSeconds ?? 60
        }
      })
    );
  }, [draft?.preferredRestSeconds, expanded, exercise.plannedRestSeconds]);

  const draftState =
    draft ?? readExerciseDraft(storageKey, exercise.plannedRestSeconds, exercise.plannedRepsLabel, exercise.plannedSetsCount);
  const muscleBadges = exercise.muscles.length ? exercise.muscles : ["Treino principal"];
  const totalSetRows = Math.max(exercise.plannedSetsCount ?? 1, draftState.setEntries.length, 1);
  const setEntries = ensureSetEntries(draftState.setEntries, totalSetRows);
  // Este exercício está 100% concluído quando todas as séries planejadas estão marcadas.
  const isExerciseComplete = totalSetRows > 0 && setEntries.every((entry) => entry.completed);
  const panelId = `exercise-panel-${exercise.id}`;
  // Em tela cheia o vídeo vai para o topo da página (portal), para não ficar preso dentro do card.
  function renderProviderVideo(node: ReactNode) {
    return providerFullscreen && typeof document !== "undefined" ? createPortal(node, document.body) : node;
  }

  useEffect(() => {
    setOverlayFullscreenMode(needsOverlayFullscreen());
  }, []);

  function renderYoutubeVideo(node: ReactNode) {
    return youtubeFullscreen && typeof document !== "undefined" ? createPortal(node, document.body) : node;
  }

  function handleProviderFullscreen() {
    const video = providerVideoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!video) return;
    // App Android sem tela cheia nativa: abre por cima de tudo, SEM girar (o Android não desenha
    // vídeo girado por CSS — ele sumia). Para ver deitado, a pessoa vira o celular.
    if (needsOverlayFullscreen()) {
      setProviderFullscreen({ rotate: false });
      return;
    }
    // iPhone/iPad: o próprio player do sistema em tela cheia.
    if (typeof video.webkitEnterFullscreen === "function" && !document.fullscreenEnabled) {
      try {
        video.webkitEnterFullscreen();
        return;
      } catch {
        // segue para a alternativa abaixo
      }
    }
    if (document.fullscreenEnabled && typeof video.requestFullscreen === "function") {
      video.requestFullscreen().catch(() => setProviderFullscreen({ rotate: window.innerHeight > window.innerWidth }));
      return;
    }
    setProviderFullscreen({ rotate: window.innerHeight > window.innerWidth });
  }

  const providerVideo = parseProviderVideoRef(exercise.videoUrl);
  const posterUrl = providerVideo ? providerVideo.thumbUrl : resolveVideoPoster(exercise.videoUrl);

  // Play: YouTube abre o iframe; YMove busca um link novo no servidor e toca no mesmo lugar.
  async function handlePlayVideo(forceRefresh = false) {
    if (!exercise.videoUrl) return;
    if (!providerVideo) {
      setShowVideo(true);
      return;
    }
    providerVideoPlays.current = 0;
    if (providerVideoSrc && !forceRefresh) {
      setShowVideo(true);
      return;
    }
    if (loadingProviderVideo) return;
    setLoadingProviderVideo(true);
    setProviderVideoError(false);
    try {
      const params = new URLSearchParams({ provider: providerVideo.provider, id: providerVideo.id });
      const response = await fetchWithAuth(`/api/exercise-video?${params.toString()}`);
      const payload = (await response.json().catch(() => null)) as
        | { success?: boolean; data?: { available?: boolean; videoUrl?: string } }
        | null;
      const src = payload?.data?.available ? payload.data.videoUrl : null;
      if (src) {
        setProviderVideoSrc(src);
        setShowVideo(true);
      } else {
        setProviderVideoError(true);
      }
    } catch {
      setProviderVideoError(true);
    } finally {
      setLoadingProviderVideo(false);
    }
  }

  function handleProviderVideoEnded() {
    providerVideoPlays.current += 1;
    const video = providerVideoRef.current;
    if (video && providerVideoPlays.current < PROVIDER_VIDEO_MAX_PLAYS) {
      video.currentTime = 0;
      void video.play().catch(() => undefined);
      return;
    }
    setShowVideo(false);
  }

  // Se o link vencer no meio do uso, tenta buscar um novo uma única vez.
  function handleProviderVideoError() {
    setProviderVideoSrc(null);
    setShowVideo(false);
    if (!providerVideoRetried.current) {
      providerVideoRetried.current = true;
      void handlePlayVideo(true);
    } else {
      setProviderVideoError(true);
    }
  }
  const isMobilityExercise = exercise.isMobility;
  // Aquecimento (ex.: manguito): amarelo + etiqueta, para o aluno entender que ainda não é o treino.
  const isWarmupExercise = exercise.blockType === "warmup";
  // Mobilidade/aquecimento: sem carga; podem ser trocados (premium: troca livre).
  const isPrepExercise = isMobilityExercise || isWarmupExercise;
  const replacementFree = isPrepExercise && isPremiumUser;
  const replaceReasonOptions = isPrepExercise
    ? REPLACE_REASONS.filter((option) => option.value === "dont_like" || option.value === "no_equipment")
    : REPLACE_REASONS;
  const isCombinedExercise = matchesCombinedTechnique(exercise.blockType ?? exercise.technique);
  const hasTechniqueTag = shouldShowTechniqueTag(exercise.technique, exercise.isMobility || isWarmupExercise || isCombinedExercise);
  const techniqueDescription = getTechniqueDescription(exercise.technique);
  // Bloco combinado: etiqueta com a técnica (Bi-set, Tri-set...) e a frase "Exercício combinado com: ...".
  const combinedPartners = combinedPartnerNames?.filter(Boolean) ?? [];
  const combinedBadgeLabel = isCombinedExercise ? exercise.technique || "Combinado" : null;
  const combinedWithLabel =
    isCombinedExercise && combinedPartners.length
      ? `Combinado com: ${combinedPartners.join(" + ")}`
      : null;
  // Descanso dentro do bloco: só existe no fim da rodada (no último exercício do bloco).
  const combinedRestLabel =
    isCombinedExercise && combinedRestHint
      ? combinedRestHint.kind === "pending"
        ? "Sem descanso, vá para o próximo"
        : `Descanso: ${exercise.rest} ao final da rodada`
      : null;
  const plannedRepsLabel = exercise.plannedRepsLabel?.trim() || "-";
  const isIsometric = exercise.blockType === "isometria";
  // Mobilidade: lê se a série é por tempo ("40 segundos") ou por repetição ("10-15 repetições").
  // Aquecimento continua com o layout normal (Kg/Feitas).
  const prepPrescription = isMobilityExercise ? parsePrepPrescription(exercise.plannedRepsLabel) : null;
  const isTimedPrescription = isIsometric || prepPrescription?.kind === "time";

  // Informa o componente pai sempre que a conclusão deste exercício muda
  // (inclusive na carga inicial, lida do sessionStorage). Sem chamadas de rede.
  useEffect(() => {
    onCompletionChange?.(exercise.id, isExerciseComplete);
  }, [exercise.id, isExerciseComplete, onCompletionChange]);

  const completedSetCount = setEntries.filter((entry) => entry.completed).length;
  useEffect(() => {
    onProgressChange?.(exercise.id, completedSetCount, totalSetRows);
  }, [completedSetCount, exercise.id, onProgressChange, totalSetRows]);

  function updateDraft(next: Partial<ExerciseExecutionDraft>) {
    setDraft((current) => {
      const base = current ?? draftState;
      const hasChanges = Object.entries(next).some(([key, value]) => base[key as keyof ExerciseExecutionDraft] !== value);

      if (!hasChanges) {
        return base;
      }

      return {
        ...base,
        ...next
      };
    });
  }

  function updateSetEntry(setIndex: number, next: Partial<ExerciseSetEntry>) {
    const nextEntries = setEntries.map((entry, index) => (index === setIndex ? { ...entry, ...next } : entry));

    updateDraft({
      setEntries: nextEntries,
      completedSets: nextEntries.filter((entry) => entry.completed).length
    });
  }

  function handleToggleSetCompletion(setIndex: number) {
    const marking = !(setEntries[setIndex]?.completed ?? false);
    if (marking && onBeforeSetActivity) {
      onBeforeSetActivity(() => applyToggleSetCompletion(setIndex));
      return;
    }
    applyToggleSetCompletion(setIndex);
  }

  function applyToggleSetCompletion(setIndex: number) {
    const currentEntry = setEntries[setIndex] ?? createEmptySetEntry();
    const nextCompleted = !currentEntry.completed;
    const nextEntries = setEntries.map((entry, index) => (index === setIndex ? { ...entry, completed: nextCompleted } : entry));
    const completedSets = nextEntries.filter((entry) => entry.completed).length;

    const nextDraft = {
      ...draftState,
      setEntries: nextEntries,
      completedSets,
      lastCompletedWeightKg: nextCompleted ? currentEntry.weightKg || draftState.lastCompletedWeightKg : draftState.lastCompletedWeightKg,
      lastCompletedReps: nextCompleted
        ? currentEntry.reps || draftState.lastCompletedReps || extractSuggestedReps(exercise.plannedRepsLabel)
        : draftState.lastCompletedReps
    } satisfies ExerciseExecutionDraft;

    setDraft(nextDraft);
    onSetActivity?.(exercise.id, {
      completedSets,
      totalSets: nextEntries.length,
      isComplete: nextEntries.length > 0 && nextEntries.every((entry) => entry.completed),
      marked: nextCompleted
    });
    // Sem mensagem no card ao marcar/desmarcar: a confirmação de série feita
    // aparece na barra do treino (junto com o cronômetro).
    setFeedback(null);

    // Mobilidade não tem descanso: não oferece o cronômetro de descanso.
    if (nextCompleted && !isMobilityExercise) {
      // Avisa a barra do treino para oferecer o cronômetro com o tempo deste exercício.
      announceSetCompleted(draftState.preferredRestSeconds ?? exercise.plannedRestSeconds ?? 60, combinedRestHint);
      trackEvent("cta_click", data.user.id, {
        source: "complete_set_inline",
        workout_key: workoutKey,
        exercise_name: exercise.name,
        completed_sets: nextDraft.completedSets
      });
    }
  }

  // Check geral: marca (ou desmarca) todas as séries do exercício de uma vez.
  function handleToggleAllSets() {
    if (!isExerciseComplete && onBeforeSetActivity) {
      onBeforeSetActivity(applyToggleAllSets);
      return;
    }
    applyToggleAllSets();
  }

  function applyToggleAllSets() {
    const markAll = !isExerciseComplete;
    const nextEntries = setEntries.map((entry) => ({ ...entry, completed: markAll }));
    const lastWithWeight = [...nextEntries].reverse().find((entry) => entry.weightKg);
    const nextDraft = {
      ...draftState,
      setEntries: nextEntries,
      completedSets: markAll ? nextEntries.length : 0,
      lastCompletedWeightKg: markAll ? lastWithWeight?.weightKg || draftState.lastCompletedWeightKg : draftState.lastCompletedWeightKg,
      lastCompletedReps: markAll
        ? draftState.lastCompletedReps || extractSuggestedReps(exercise.plannedRepsLabel)
        : draftState.lastCompletedReps
    } satisfies ExerciseExecutionDraft;

    setDraft(nextDraft);
    onSetActivity?.(exercise.id, {
      completedSets: nextDraft.completedSets,
      totalSets: nextEntries.length,
      isComplete: markAll && nextEntries.length > 0
    });

    if (markAll) {
      trackEvent("cta_click", data.user.id, {
        source: "complete_all_sets_inline",
        workout_key: workoutKey,
        exercise_name: exercise.name,
        completed_sets: nextDraft.completedSets
      });
    }
  }

  async function handleReplaceClick() {
    if (!replaceReason || isReplacing || loadingRewardedAd) return;
    // Mobilidade/aquecimento: troca direta. Demais: tela de escolha entre opções.
    const runStep = isPrepExercise ? handleReplaceExercise : handleFetchReplacementOptions;
    if (!replaceRequiresVideo) {
      void runStep();
      return;
    }

    setLoadingRewardedAd(true);
    setReplaceError(null);
    // A busca começa JUNTO com o vídeo: quando o vídeo termina, as opções (ou o
    // exercício novo) já estão prontas. (Se não houver vídeo disponível, segue
    // normalmente, para a pessoa não ficar travada por falta de anúncio.)
    // Fechar a tela de escolha cancela a troca; uma nova tentativa passa pelo anúncio de novo.
    const step = runStep();
    await showRewardedAd("replace_exercise", consentPreferences.ads);
    setLoadingRewardedAd(false);
    await step;
  }

  function handleReplacementLimit(plan?: string) {
    setReplaceLimitError(true);
    setShowReplaceModal(false);
    if (plan !== "premium") {
      setUpsellReason("replacement_limit");
      setShowUpsell(true);
    }
  }

  // Fase 2: busca as opções da IA (não troca nada ainda).
  async function handleFetchReplacementOptions() {
    if (!replaceReason || isReplacing) return;

    setIsReplacing(true);
    setReplaceError(null);
    setReplaceLimitError(false);

    try {
      const response = await fetchWithAuth("/api/workout/replace-exercise", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workoutId, workoutDayId, exerciseName, exerciseIndex, reason: replaceReason, mode: "options" })
      });
      const result = await response.json();

      if (!response.ok) {
        if (result?.error === "replacement_limit_reached") {
          handleReplacementLimit(result?.plan);
          return;
        }
        throw new Error(result?.error ?? "Não foi possível buscar as opções agora.");
      }

      const options = (result?.data?.options ?? []) as ReplacementOption[];
      if (!options.length) throw new Error("Não encontrei opções para esse exercício agora. Tente novamente.");
      setPickerOptions(options);
      setPickerLockedCount(Number(result?.data?.lockedCount ?? 0));
      setPickerError(null);
      setShowReplaceModal(false);
      trackEvent("cta_click", data.user.id, {
        source: "replacement_options_shown",
        reason: replaceReason,
        options_count: options.length,
        locked_count: Number(result?.data?.lockedCount ?? 0)
      });
    } catch (err) {
      setReplaceError(err instanceof Error ? err.message : "Não foi possível buscar as opções agora. Tente novamente.");
    } finally {
      setIsReplacing(false);
    }
  }

  // Fase 2: confirma a opção escolhida pelo aluno.
  async function handleConfirmReplacement(option: ReplacementOption, position: number) {
    if (!replaceReason || confirmingChoice) return;
    setConfirmingChoice(true);
    setPickerError(null);

    try {
      const response = await fetchWithAuth("/api/workout/replace-exercise", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workoutId,
          workoutDayId,
          exerciseName,
          exerciseIndex,
          reason: replaceReason,
          mode: "confirm",
          replacementExerciseId: option.id
        })
      });
      const result = await response.json();

      if (!response.ok) {
        if (result?.error === "replacement_limit_reached") {
          setPickerOptions(null);
          handleReplacementLimit(result?.plan);
          return;
        }
        throw new Error(result?.message ?? result?.error ?? "Não foi possível trocar o exercício agora.");
      }

      trackEvent("cta_click", data.user.id, {
        source: "replacement_option_chosen",
        reason: replaceReason,
        position,
        options_count: pickerOptions?.length ?? 1
      });
      const newName = result?.data?.replacedExercise?.name ?? option.name;
      const updatedWorkout = result?.data?.updatedWorkout;
      setPickerOptions(null);
      setWasReplaced(true);
      onExerciseReplaced(newName, updatedWorkout);
    } catch (err) {
      setPickerError(err instanceof Error ? err.message : "Não foi possível trocar o exercício agora. Tente novamente.");
    } finally {
      setConfirmingChoice(false);
    }
  }

  async function handleReplaceExercise() {
    if (!replaceReason || isReplacing) return;

    setIsReplacing(true);
    setReplaceError(null);
    setReplaceLimitError(false);

    try {
      const response = await fetchWithAuth("/api/workout/replace-exercise", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workoutId,
          workoutDayId,
          exerciseName,
          exerciseIndex,
          reason: replaceReason
        })
      });

      const result = await response.json();

      if (!response.ok) {
        if (result?.error === "replacement_limit_reached") {
          handleReplacementLimit(result?.plan);
          return;
        }
        throw new Error(result?.error ?? "Não foi possível substituir o exercício agora.");
      }

      const newName = result?.data?.replacedExercise?.name ?? "";
      const updatedWorkout = result?.data?.updatedWorkout;
      setWasReplaced(true);
      setShowReplaceModal(false);
      onExerciseReplaced(newName, updatedWorkout);
    } catch (err) {
      setReplaceError(err instanceof Error ? err.message : "Não foi possível substituir o exercício agora. Tente novamente.");
    } finally {
      setIsReplacing(false);
    }
  }

  return (
    <div ref={containerRef} data-tour={index === 0 ? "first-exercise" : undefined} className="scroll-mt-4">
      <Card
        className={clsx(
          "rounded-[26px] p-4 shadow-none transition-colors duration-300 sm:p-5",
          // Concluído: card mais escuro e "apagado", deixando claro o que já foi feito.
          isExerciseComplete
            ? "border border-white/[0.05] bg-[#070807]"
            : isWarmupExercise
            ? "border border-[#facc15]/20 bg-[linear-gradient(180deg,rgba(250,204,21,0.09),rgba(18,20,16,0.96))]"
            : isCombinedExercise
            ? "border border-primary/25 bg-[linear-gradient(180deg,rgba(34,197,94,0.1),rgba(18,20,16,0.96))]"
            : isMobilityExercise
              ? "border border-[#38bdf8]/18 bg-[linear-gradient(180deg,rgba(56,189,248,0.09),rgba(18,20,16,0.96))]"
              : "border border-white/10 bg-[#0d100d]/80",
          expanded &&
            !isExerciseComplete &&
            (isWarmupExercise
              ? "border-[#facc15]/30 bg-[linear-gradient(180deg,rgba(250,204,21,0.13),rgba(18,20,16,0.98))]"
              : isCombinedExercise
              ? "border-primary/40 bg-[linear-gradient(180deg,rgba(34,197,94,0.14),rgba(18,20,16,0.98))]"
              : isMobilityExercise
                ? "border-[#38bdf8]/28 bg-[linear-gradient(180deg,rgba(56,189,248,0.13),rgba(18,20,16,0.98))]"
                : "border-primary/18 bg-[linear-gradient(180deg,rgba(34,197,94,0.08),rgba(255,255,255,0.02))]")
        )}
      >
        <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onToggle(exercise.id)}
          aria-expanded={expanded}
          aria-controls={panelId}
          className="min-w-0 flex-1 text-left"
        >
          <div className="flex items-start gap-2.5">
            <div
              className={clsx(
                "inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-[8px] border px-1 text-[13px] font-semibold leading-none",
                isWarmupExercise
                  ? "border-[#facc15]/25 bg-[#facc15]/10 text-[#fde047]"
                  : isCombinedExercise
                  ? "border-primary/25 bg-primary/10 text-primary"
                  : isMobilityExercise
                    ? "border-[#38bdf8]/22 bg-[#38bdf8]/10 text-[#67d3ff]"
                  : "border-primary/15 bg-primary/10 text-primary"
              )}
            >
              {isExerciseComplete ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : index + 1}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-start gap-2">
                    <h3
                      className={clsx(
                        "text-base font-semibold leading-6 transition-colors",
                        isExerciseComplete ? "text-white/45" : "text-white"
                      )}
                    >
                      {exercise.name}
                    </h3>
                    {wasReplaced || isReplaced ? (
                      <span className="inline-flex items-center rounded-full border border-primary/30 bg-primary/12 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-primary">
                        Substituído
                      </span>
                    ) : null}
                    {isWarmupExercise ? (
                      <span className="inline-flex items-center rounded-full border border-[#facc15]/25 bg-[#facc15]/10 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#fde047]">
                        Aquecimento
                      </span>
                    ) : null}
                    {combinedBadgeLabel ? (
                      <span className="inline-flex items-center rounded-full border border-primary/25 bg-primary/10 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-primary">
                        {combinedBadgeLabel}
                      </span>
                    ) : null}
                  </div>
                </div>

                <span className="mt-1 text-white/38">
                  {expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                </span>
              </div>
            </div>
          </div>
        </button>
        <button
          type="button"
          onClick={handleToggleAllSets}
          data-tour={expanded ? "exercise-check" : undefined}
          aria-pressed={isExerciseComplete}
          aria-label={
            isExerciseComplete
              ? `Desmarcar todas as séries de ${exercise.name}`
              : `Concluir todas as séries de ${exercise.name}`
          }
          className={clsx(
            "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-[1.5px] transition",
            isExerciseComplete
              ? "border-primary bg-primary text-black shadow-[0_10px_22px_rgba(34,197,94,0.25)]"
              : "border-white/20 text-white/35 hover:border-primary/40 hover:text-primary"
          )}
        >
          <Check className="h-5 w-5" strokeWidth={3} />
        </button>
        </div>

        <div
          onClick={() => onToggle(exercise.id)}
          className="mt-1.5 min-w-0 cursor-pointer"
        >
          <div className="overflow-x-auto no-scrollbar">
            <p
              className={clsx(
                "whitespace-nowrap text-[11px] font-medium leading-5 tracking-[-0.01em] transition-colors min-[380px]:text-[12px]",
                isExerciseComplete ? "text-white/30" : "text-white/62"
              )}
            >
              <span>Séries: {exercise.sets}</span>
              <span className={isMobilityExercise ? "ml-2.5 min-[380px]:ml-3" : "mx-2.5 min-[380px]:mx-3"}>
                {isTimedPrescription ? "Tempo" : "Repetições"}: {exercise.reps}
              </span>
              {!isMobilityExercise && !combinedRestLabel ? <span>Descanso: {exercise.rest}</span> : null}
            </p>
          </div>
          {combinedRestLabel ? (
            <p className={clsx("mt-1 text-[11px] font-medium leading-5 min-[380px]:text-[12px]", isExerciseComplete ? "text-white/30" : "text-white/62")}>
              {combinedRestLabel}
            </p>
          ) : null}
          {combinedWithLabel ? (
            <span
              role={nextCombinedExerciseId ? "link" : undefined}
              onClick={(event) => {
                if (!nextCombinedExerciseId) return;
                event.stopPropagation();
                onToggle(nextCombinedExerciseId);
              }}
              className="mt-2 block text-[12px] font-semibold leading-snug text-primary"
            >
              {combinedWithLabel}
              {nextCombinedExerciseId ? "\u00A0→" : ""}
            </span>
          ) : null}
          {hasTechniqueTag ? (
            <span className="mt-2 inline-flex rounded-full border border-[#f59e0b]/18 bg-[#f59e0b]/10 px-3 py-1 text-[12px] font-semibold leading-none text-[#f7b955]">
              Técnica: {exercise.technique}
            </span>
          ) : null}
        </div>

        {/* Ações rápidas — mobilidade/aquecimento não têm carga, mas podem ser substituídos */}
        {(!isPrepExercise || allowReplacement) && (
          <div
            className={clsx(
              "mt-3 flex items-center gap-2 border-t border-white/[0.06] pt-3 transition-opacity duration-300",
              // Exercício concluído: ações ficam apagadas (continuam clicáveis) para destacar os que faltam.
              isExerciseComplete && "opacity-35 hover:opacity-80"
            )}
          >
            {!isPrepExercise ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowWeightChart(true);
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[14px] border border-white/12 bg-white/[0.05] py-2 text-[12px] font-semibold text-white/62 transition hover:border-primary/30 hover:bg-primary/[0.08] hover:text-primary"
                aria-label="Ver evolução de carga"
              >
                <TrendingUp className="h-3.5 w-3.5 shrink-0" />
                Evolução de carga
              </button>
            ) : null}

            {!allowReplacement ? null : replacementLimitReached && !replacementFree ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowUpsell(true);
                }}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[14px] border border-premium/35 bg-premium/[0.07] py-2 text-[12px] font-semibold text-premium transition hover:bg-premium/[0.12]"
                aria-label="Limite de substituições atingido"
              >
                <Crown className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />
                Substituir
              </button>
            ) : (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setShowReplaceModal(true);
                  setReplaceReason(null);
                  setReplaceError(null);
                  setReplaceLimitError(false);
                }}
                data-tour={expanded ? "exercise-replace" : undefined}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[14px] border border-white/12 bg-white/[0.05] py-2 text-[12px] font-semibold text-white/62 transition hover:border-primary/30 hover:bg-primary/[0.08] hover:text-primary"
                aria-label="Substituir exercício"
              >
                <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" />
                Substituir
              </button>
            )}
          </div>
        )}

        {expanded ? (
          <div id={panelId} className="fade-in mt-4 space-y-4 rounded-[24px] border border-white/10 bg-black/20 p-3 min-[380px]:p-4">
            {hasTechniqueTag && techniqueDescription ? (
              <p className="text-[12px] leading-5 text-[#f7b955]">{techniqueDescription}</p>
            ) : null}

            <section className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <p className="text-[10px] font-semibold tracking-[0.08em] text-white/50 min-[380px]:text-[11px]">Músculos:</p>
              {muscleBadges.map((muscle) => (
                <span key={muscle} className="text-[11px] font-medium leading-5 text-white/78 min-[380px]:text-[12px]">
                  {muscle}
                </span>
              ))}
            </section>

            <div className="overflow-hidden rounded-none bg-black/20">
              {showVideo && providerVideo && providerVideoSrc ? (
                renderProviderVideo(
                <div
                  className={clsx(
                    providerFullscreen ? "fixed inset-0 z-[200] flex items-center justify-center overflow-hidden bg-black" : "relative"
                  )}
                >
                  <video
                    ref={providerVideoRef}
                    className={clsx("bg-black object-contain", providerFullscreen ? "max-h-none max-w-none" : "aspect-video w-full")}
                    style={
                      providerFullscreen
                        ? providerFullscreen.rotate
                          ? { width: "100vh", height: "100vw", transform: "rotate(90deg)" }
                          : { width: "100vw", height: "100vh" }
                        : undefined
                    }
                    src={providerVideoSrc}
                    poster={posterUrl ?? undefined}
                    title={`Vídeo demonstrativo de ${exercise.name}`}
                    autoPlay
                    muted
                    playsInline
                    controls
                    controlsList="nodownload nofullscreen"
                    disablePictureInPicture
                    onContextMenu={(event) => event.preventDefault()}
                    onEnded={handleProviderVideoEnded}
                    onError={handleProviderVideoError}
                  />
                  {providerFullscreen ? (
                    <button
                      type="button"
                      onClick={() => setProviderFullscreen(null)}
                      aria-label="Sair da tela cheia"
                      className="absolute right-4 top-[calc(env(safe-area-inset-top)+16px)] z-10 inline-flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-white"
                    >
                      <X className="h-5 w-5" aria-hidden />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleProviderFullscreen}
                      aria-label="Ampliar vídeo"
                      className="absolute right-2 top-2 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full bg-black/55 text-white"
                    >
                      <Maximize2 className="h-4 w-4" aria-hidden />
                    </button>
                  )}
                </div>
                )
              ) : showVideo && exercise.videoUrl && !providerVideo ? (
                renderYoutubeVideo(
                <div
                  className={clsx(
                    youtubeFullscreen ? "fixed inset-0 z-[200] flex items-center justify-center overflow-hidden bg-black" : "relative"
                  )}
                >
                  <iframe
                    className={youtubeFullscreen ? "h-[100vh] w-[100vw]" : "aspect-video w-full"}
                    src={toEmbedUrl(exercise.videoUrl)}
                    title={`Vídeo demonstrativo de ${exercise.name}`}
                    loading="lazy"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                    allowFullScreen
                  />
                  {youtubeFullscreen ? (
                    <button
                      type="button"
                      onClick={() => setYoutubeFullscreen(false)}
                      aria-label="Sair da tela cheia"
                      className="absolute right-4 top-[calc(env(safe-area-inset-top)+16px)] z-10 inline-flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-white"
                    >
                      <X className="h-5 w-5" aria-hidden />
                    </button>
                  ) : overlayFullscreenMode ? (
                    <button
                      type="button"
                      onClick={() => setYoutubeFullscreen(true)}
                      aria-label="Ampliar vídeo"
                      className="absolute right-2 top-2 z-10 inline-flex h-9 w-9 items-center justify-center rounded-full bg-black/55 text-white"
                    >
                      <Maximize2 className="h-4 w-4" aria-hidden />
                    </button>
                  ) : null}
                </div>
                )
              ) : (
                <div
                  className="relative aspect-video overflow-hidden bg-[radial-gradient(circle_at_top,rgba(34,197,94,0.2),transparent_45%),linear-gradient(180deg,rgba(17,24,17,0.96),rgba(6,8,6,0.98))]"
                  style={
                    posterUrl
                      ? {
                          backgroundImage: `linear-gradient(180deg, rgba(4,5,4,0.18), rgba(4,5,4,0.72)), url(${posterUrl})`,
                          backgroundSize: "cover",
                          backgroundPosition: "center"
                        }
                      : undefined
                  }
                >
                  <div className="absolute inset-0 flex items-center justify-center">
                    <button
                      type="button"
                      onClick={() => void handlePlayVideo()}
                      data-tour={expanded && exercise.videoUrl ? "exercise-video" : undefined}
                      disabled={!exercise.videoUrl}
                      className={clsx(
                        "inline-flex h-16 w-16 items-center justify-center rounded-full border backdrop-blur-sm transition",
                        exercise.videoUrl
                          ? "border-primary/22 bg-black/30 text-primary shadow-[0_18px_40px_rgba(34,197,94,0.18)]"
                          : "border-white/10 bg-black/20 text-white/30"
                      )}
                      aria-label="Ver vídeo"
                      aria-busy={loadingProviderVideo}
                    >
                      {loadingProviderVideo ? <Loader2 className="h-8 w-8 animate-spin" /> : <PlayCircle className="h-8 w-8" />}
                    </button>
                  </div>
                  {providerVideoError ? (
                    <p className="absolute inset-x-0 bottom-3 px-4 text-center text-[11px] font-medium text-white/70">
                      Vídeo indisponível no momento. Tente novamente mais tarde.
                    </p>
                  ) : null}
                </div>
              )}
            </div>

            {exercise.mediaDurationLabel ? (
              <div className="flex justify-end px-1">
                <span className="text-[11px] font-medium text-white/42">{exercise.mediaDurationLabel}</span>
              </div>
            ) : null}

            {coachTip ? (
              <CoachTipInline tip={coachTip} onDismiss={() => onCoachTipDismiss?.(coachTip.id)} />
            ) : null}

            <section className="space-y-3 rounded-[20px] border border-white/10 bg-white/[0.02] p-3">
              <div className="flex items-center justify-between gap-3">
                <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/42">Execução</p>
              </div>

              {prepPrescription ? (
                // Mobilidade: sem Kg e sem Feitas — só a série, o tempo (cronômetro do app) ou as reps, e o check.
                <div className="space-y-2">
                  {setEntries.map((entry, setIndex) => (
                    <PrepSetRow
                      key={`${exercise.id}-prep-${setIndex}`}
                      setIndex={setIndex}
                      prescription={prepPrescription}
                      completed={entry.completed}
                      dataTour={expanded && setIndex === 0 ? "exercise-set-row" : undefined}
                      onToggle={() => handleToggleSetCompletion(setIndex)}
                      onBeforeStart={onBeforeSetActivity}
                      onTimerFinished={() => {
                        if (!setEntries[setIndex]?.completed) applyToggleSetCompletion(setIndex);
                      }}
                    />
                  ))}
                </div>
              ) : (
              <>
              <div className="grid grid-cols-[1.75rem_2.25rem_.25rem_minmax(0,1fr)_minmax(0,1fr)_2.5rem] items-center gap-x-1 min-[380px]:gap-x-1.5 gap-y-2 px-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-white/34">
                <span className="text-center">Série</span>
                <span className="text-center">{isIsometric ? "Seg." : "Reps"}</span>
                <span className="mx-auto h-4 w-px rounded-full bg-white/8" aria-hidden />
                <span className="text-center">Kg</span>
                <span className="text-center">Feitas</span>
                <span className="text-center">Ok</span>
              </div>

              <div className="space-y-2">
                {setEntries.map((entry, setIndex) => (
                  <div
                    key={`${exercise.id}-set-${setIndex}`}
                    data-tour={expanded && setIndex === 0 ? "exercise-set-row" : undefined}
                    className="grid grid-cols-[1.75rem_2.25rem_.25rem_minmax(0,1fr)_minmax(0,1fr)_2.5rem] items-center gap-x-1 min-[380px]:gap-x-1.5 gap-y-2"
                  >
                    <span
                      className={clsx(
                        "inline-flex h-10 items-center justify-center text-sm font-semibold text-center",
                        entry.completed ? "text-primary" : "text-white/82"
                      )}
                    >
                      {setIndex + 1}
                    </span>

                    <span className="truncate text-center text-[11px] font-medium text-white/54">
                      {plannedRepsLabel}
                    </span>

                    <span className="mx-auto h-6 w-px rounded-full bg-white/8" aria-hidden />

                    <input
                      type="text"
                      inputMode="decimal"
                      value={entry.weightKg}
                      data-tour={expanded && setIndex === 0 ? "exercise-weight" : undefined}
                      onChange={(event) =>
                        updateSetEntry(setIndex, {
                          weightKg: normalizeDecimalInput(event.target.value)
                        })
                      }
                      placeholder="-"
                      className="h-10 w-full rounded-[12px] border border-white/10 bg-white/[0.04] px-2 text-center text-sm font-semibold text-white outline-none transition placeholder:text-white/20 focus:border-primary/28"
                    />

                    <input
                      type="text"
                      inputMode={isIsometric ? "decimal" : "numeric"}
                      value={entry.reps}
                      onChange={(event) =>
                        updateSetEntry(setIndex, {
                          reps: isIsometric
                            ? normalizeDecimalInput(event.target.value)
                            : normalizeIntegerInput(event.target.value)
                        })
                      }
                      placeholder={isIsometric ? "s" : "-"}
                      className="h-10 w-full rounded-[12px] border border-white/10 bg-white/[0.04] px-2 text-center text-sm font-semibold text-white outline-none transition placeholder:text-white/20 focus:border-primary/28"
                    />

                    <button
                      type="button"
                      onClick={() => handleToggleSetCompletion(setIndex)}
                      className={clsx(
                        "inline-flex h-10 w-10 items-center justify-center rounded-full border transition",
                        entry.completed
                          ? "border-primary/24 bg-primary text-white shadow-[0_14px_24px_rgba(34,197,94,0.2)]"
                          : "border-white/10 bg-white/[0.05] text-white/34 hover:text-white/60"
                      )}
                      aria-label={entry.completed ? `Desmarcar série ${setIndex + 1}` : `Concluir série ${setIndex + 1}`}
                    >
                      <Check className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
              </>
              )}
            </section>

            {feedback ? (
              <div
                className={clsx(
                  "rounded-[22px] border px-4 py-3 text-sm",
                  feedback.tone === "success"
                    ? "border-primary/20 bg-primary/10 text-white"
                    : "border-white/10 bg-white/[0.04] text-white/72"
                )}
              >
                {feedback.text}
              </div>
            ) : null}
          </div>
        ) : null}
      </Card>

      {showWeightChart ? (
        <WeightChartModal
          exerciseName={exercise.name}
          onClose={() => setShowWeightChart(false)}
        />
      ) : null}

      {showReplaceModal ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => { if (!isReplacing) setShowReplaceModal(false); }}
        >
          <div
            className="w-full max-w-sm rounded-[26px] border border-white/10 bg-[#0d100d] p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-3">
              <p className="text-sm font-semibold leading-5 text-white">
                Por que você quer substituir este exercício?
              </p>
              <button
                type="button"
                onClick={() => { if (!isReplacing) setShowReplaceModal(false); }}
                className="shrink-0 text-white/40 transition hover:text-white/70"
                aria-label="Fechar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mb-4 rounded-[16px] border border-amber-500/20 bg-amber-500/[0.06] px-4 py-3">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400/80" />
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-amber-300/90">
                    Esta ação é irreversível
                  </p>
                  <p className="text-xs leading-4 text-white/50">
                    {replacementFree
                      ? "Mobilidade e aquecimento têm troca livre: não contam nas suas substituições."
                      : isPremiumUser
                      ? "No Premium suas substituições são ilimitadas."
                      : (replacementsRemaining ?? (2 - replacementCount)) === 1
                      ? "Resta apenas 1 substituição disponível neste programa."
                      : `Você tem ${replacementsRemaining ?? (2 - replacementCount)} de 2 substituições neste programa.`}
                  </p>
                </div>
              </div>
            </div>

            <div className="space-y-2">
              {replaceReasonOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setReplaceReason(option.value)}
                  disabled={isReplacing}
                  className={clsx(
                    "w-full rounded-[16px] border px-4 py-3 text-left text-sm font-medium transition",
                    replaceReason === option.value
                      ? "border-primary/30 bg-primary/10 text-white"
                      : "border-white/10 bg-white/[0.03] text-white/70 hover:border-white/18 hover:text-white/90"
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>

            {replaceLimitError ? (
              <div className="mt-4 rounded-[18px] border border-white/10 bg-white/[0.04] px-4 py-3 text-sm text-white/70">
                {"Você atingiu o limite de substituições deste plano."}
                <button
                  type="button"
                  onClick={() => setShowReplaceModal(false)}
                  className="mt-2 block text-sm font-semibold text-white underline-offset-2 hover:underline"
                >
                  Fechar
                </button>
              </div>
            ) : replaceError ? (
              <div className="mt-4 rounded-[18px] border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-300">
                {replaceError}
              </div>
            ) : null}

            {isReplacing ? (
              <div className="mt-4 flex items-center gap-2 text-sm text-white/60">
                <Loader2 className="h-4 w-4 animate-spin" />
                {isPrepExercise ? "Buscando o melhor substituto..." : "Separando as melhores opções para você..."}
              </div>
            ) : null}

            {replaceRequiresVideo ? (
              <p className="mt-4 flex items-center gap-2 text-xs leading-4 text-white/50">
                <PlayCircle className="h-4 w-4 shrink-0 text-primary" />
                No plano gratuito, cada troca é liberada com um vídeo curto.
              </p>
            ) : null}

            <div className="mt-5 flex gap-3">
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => { if (!isReplacing && !loadingRewardedAd) setShowReplaceModal(false); }}
                disabled={isReplacing || loadingRewardedAd}
              >
                Cancelar
              </Button>
              <Button
                variant="primary"
                className="flex-1"
                onClick={() => void handleReplaceClick()}
                disabled={!replaceReason || isReplacing || loadingRewardedAd}
              >
                {loadingRewardedAd
                  ? "Carregando vídeo..."
                  : isPrepExercise
                  ? replaceRequiresVideo
                    ? "Ver vídeo e substituir"
                    : "Substituir"
                  : replaceRequiresVideo
                  ? "Ver vídeo e continuar"
                  : "Ver opções"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      {pickerOptions ? (
        <ReplacementPicker
          originalName={exercise.name}
          reasonLabel={REPLACE_REASON_SHORT[replaceReason ?? ""] ?? "Troca"}
          options={pickerOptions}
          lockedCount={pickerLockedCount}
          isPremium={isPremiumUser}
          confirming={confirmingChoice}
          error={pickerError}
          onConfirm={(option, position) => void handleConfirmReplacement(option, position)}
          onClose={() => {
            // Fechar = cancelar: nada é trocado.
            setPickerOptions(null);
            setPickerError(null);
          }}
          onBack={() => {
            setPickerOptions(null);
            setPickerError(null);
            setShowReplaceModal(true);
          }}
          onUpsell={() => {
            trackEvent("cta_click", data.user.id, { source: "replacement_choice_locked" });
            setUpsellReason("replacement_choice");
            setShowUpsell(true);
          }}
        />
      ) : null}

      {showUpsell ? (
        <UpsellModal reason={upsellReason} onClose={() => setShowUpsell(false)} />
      ) : null}
    </div>
  );
}

// Rótulo curto do motivo, exibido na tela de escolha ("Separei 3 opções para o motivo …").
const REPLACE_REASON_SHORT: Record<string, string> = {
  too_hard: "Muito difícil",
  too_easy: "Muito fácil",
  no_equipment: "Equipamento indisponível",
  dont_like: "Não gostei"
};

const REPLACE_REASONS = [
  { value: "too_hard", label: "Muito difícil, não consigo fazer" },
  { value: "too_easy", label: "Muito fácil, quero mais desafio" },
  { value: "no_equipment", label: "Esse aparelho/material está indisponível" },
  { value: "dont_like", label: "Não gostei, quero apenas trocar" }
] as const;

function shouldShowTechniqueTag(value?: string | null, isMobility?: boolean) {
  if (isMobility) {
    return false;
  }

  const normalized = normalizeTechniqueLabel(value);
  return Boolean(normalized && normalized !== "normal" && normalized !== "tradicional");
}

function matchesCombinedTechnique(value?: string | null) {
  const normalized = normalizeTechniqueLabel(value);

  if (!normalized) {
    return false;
  }

  return [
    "superset",
    "superserie",
    "bi-set",
    "biset",
    "tri-set",
    "triset",
    "circuit",
    "circuito",
    "conjugado",
    "conjugada",
    "conjugados",
    "conjugadas"
  ].some((token) => normalized.includes(token));
}

function normalizeTechniqueLabel(value?: string | null) {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function getTechniqueDescription(value?: string | null) {
  const normalized = normalizeTechniqueLabel(value);

  if (!normalized) {
    return null;
  }

  if (normalized.includes("superset") || normalized.includes("superserie")) {
    return "Alterne com o próximo exercício do bloco e descanse só ao final.";
  }

  if (normalized.includes("bi-set") || normalized.includes("biset")) {
    return "Execute os dois exercícios em sequência e recupere apenas no fim da dupla.";
  }

  if (normalized.includes("tri-set") || normalized.includes("triset")) {
    return "Faça os três exercícios seguidos e descanse somente ao terminar o bloco.";
  }

  if (normalized.includes("circuit") || normalized.includes("circuito")) {
    return "Passe por todo o bloco em sequência antes de fazer a recuperação.";
  }

  if (normalized.includes("conjugado") || normalized.includes("conjugada")) {
    return "Este exercício faz parte de um bloco combinado e deve seguir para o próximo sem pausa longa.";
  }

  if (normalized.includes("drop-set") || normalized.includes("dropset")) {
    return "Ao terminar a serie, reduza a carga e continue sem descanso prolongado.";
  }

  if (normalized.includes("rest-pause") || normalized.includes("restpause")) {
    return "Faça uma pausa bem curta e retome a série para completar repetições extras.";
  }

  if (normalized.includes("tempo controlado") || normalized.includes("tempo_controlado") || normalized === "tempo") {
    return "Controle a velocidade do movimento, principalmente na fase de descida.";
  }

  if (normalized.includes("isometria") || normalized.includes("isometric")) {
    return "Segure a posição pelo tempo prescrito mantendo tensão constante.";
  }

  return null;
}

function createEmptySetEntry(): ExerciseSetEntry {
  return {
    weightKg: "",
    reps: "",
    completed: false
  };
}

function ensureSetEntries(entries: ExerciseSetEntry[] | null | undefined, count: number) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const targetCount = Math.max(count, safeEntries.length, 1);

  return Array.from({ length: targetCount }, (_, index) => normalizeSetEntry(safeEntries[index]));
}

function normalizeSetEntry(entry?: Partial<ExerciseSetEntry> | null): ExerciseSetEntry {
  return {
    weightKg: typeof entry?.weightKg === "string" ? entry.weightKg : "",
    reps: typeof entry?.reps === "string" ? entry.reps : "",
    completed: Boolean(entry?.completed)
  };
}

function readExerciseDraft(
  storageKey: string,
  plannedRestSeconds?: number | null,
  plannedRepsLabel?: string | null,
  plannedSetsCount?: number | null
): ExerciseExecutionDraft {
  const targetSetCount = Math.max(plannedSetsCount ?? 1, 1);

  if (typeof window !== "undefined") {
    const raw = readExerciseDraftRaw(storageKey);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<ExerciseExecutionDraft> & {
          weightKg?: string;
          completedReps?: string;
        };

        const baseEntries = Array.isArray(parsed.setEntries)
          ? parsed.setEntries.map((entry) => normalizeSetEntry(entry))
          : [];
        const legacyWeight = typeof parsed.weightKg === "string" ? parsed.weightKg : "";
        const legacyReps = typeof parsed.completedReps === "string" ? parsed.completedReps : "";
        const migratedEntries = baseEntries.length
          ? baseEntries
          : legacyWeight || legacyReps
            ? [{ weightKg: legacyWeight, reps: legacyReps, completed: false }]
            : [];

        let setEntries = ensureSetEntries(migratedEntries, targetSetCount);
        const legacyCompletedCount = normalizeNonNegativeInteger(parsed.completedSets) ?? 0;

        if (!setEntries.some((entry) => entry.completed) && legacyCompletedCount > 0) {
          setEntries = setEntries.map((entry, index) => ({
            ...entry,
            completed: index < legacyCompletedCount
          }));
        }

        return {
          setEntries,
          completedSets: setEntries.filter((entry) => entry.completed).length,
          preferredRestSeconds: normalizePositiveInteger(parsed.preferredRestSeconds) ?? normalizePositiveInteger(plannedRestSeconds) ?? 60,
          lastCompletedWeightKg: typeof parsed.lastCompletedWeightKg === "string" ? parsed.lastCompletedWeightKg : null,
          lastCompletedReps:
            typeof parsed.lastCompletedReps === "string"
              ? parsed.lastCompletedReps
              : legacyReps || extractSuggestedReps(plannedRepsLabel),
        };
      } catch {
        removeExerciseDraftRaw(storageKey);
      }
    }
  }

  return {
    setEntries: ensureSetEntries([], targetSetCount),
    completedSets: 0,
    preferredRestSeconds: normalizePositiveInteger(plannedRestSeconds) ?? 60,
    lastCompletedWeightKg: null,
    lastCompletedReps: extractSuggestedReps(plannedRepsLabel)
  };
}

function extractSuggestedReps(value?: string | null) {
  const match = value?.match(/\d+/);
  return match?.[0] ?? null;
}

function normalizeDecimalInput(value: string) {
  const sanitized = value.replace(/[^\d.,]/g, "");
  const parts = sanitized.replace(",", ".").split(".");
  if (parts.length <= 1) {
    return sanitized.replace(",", ".");
  }

  return `${parts[0]}.${parts.slice(1).join("")}`.slice(0, 8);
}

function normalizeIntegerInput(value: string) {
  return value.replace(/[^\d]/g, "").slice(0, 3);
}

function normalizePositiveInteger(value?: number | string | null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function normalizeNonNegativeInteger(value?: number | string | null) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

function formatRestLabel(value?: number | null) {
  const seconds = normalizePositiveInteger(value);
  if (!seconds) {
    return "Livre";
  }

  if (seconds < 60) {
    return `${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds ? `${minutes}min ${remainingSeconds}s` : `${minutes}min`;
}

