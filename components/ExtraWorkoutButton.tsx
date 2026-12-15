"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Crown, Zap, X, ChevronRight, Loader2 } from "lucide-react";
import { clsx } from "clsx";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { getRequestErrorMessage, parseJsonResponse } from "@/lib/api";
import { trackEvent } from "@/lib/analytics-client";
import type { HomeEquipment, WorkoutPlan } from "@/lib/types";
import { AlreadyTrainedTodayPopup } from "@/components/already-trained-today-popup";
import { UpsellModal } from "@/components/upsell-modal";
import type { ExtraWorkoutViewPayload } from "@/components/extra-workout-view";
import { EXTRA_WORKOUT_FINISHED_EVENT, EXTRA_WORKOUT_UPDATED_EVENT } from "@/lib/extra-workout-events";
import {
  AUTO_FINISHED_EVENT,
  hasTrainedTodayLocally,
  isAutoFinishDue,
  markTrainedToday,
  readActiveWorkout
} from "@/lib/active-workout-session";


type ExtraStatus = {
  isPremium: boolean;
  hasExtraWorkout: boolean;
  workoutId: string | null;
  workout: WorkoutPlan | null;
  expiresAt: string | null;
  usedThisMonth: number;
  monthlyLimit: number;
  /** Já existe treino (programa ou extra) registrado hoje — 1 por dia. */
  trainedToday?: boolean;
};

type ModalState =
  | "closed"
  | "upsell"
  | "intro"
  | "questionnaire"
  | "generating"
  | "view";

const EQUIPMENT_OPTIONS: { value: HomeEquipment; label: string }[] = [
  { value: "halteres", label: "HALTERES" },
  { value: "elasticos", label: "ELÁSTICOS" },
  { value: "fitball", label: "FITBALL" },
  { value: "fita_suspensa", label: "FITA SUSPENSA" },
  { value: "caneleira", label: "CANELEIRA" },
  { value: "kettlebell", label: "KETTLEBELL" },
  { value: "rolo_abdominal", label: "ROLO ABDOMINAL" },
  { value: "barra_fixa", label: "BARRA FIXA" },
  { value: "barra_anilhas", label: "BARRA E ANILHAS" },
  { value: "paralelas", label: "PARALELAS" },
  { value: "disco_equilibrio", label: "MEIA BOLA" },
  { value: "nenhum", label: "NENHUM" }
];

const FOCUS_OPTIONS = [
  "Peitoral", "Costas", "Ombros", "Bíceps",
  "Tríceps", "Core", "Glúteos", "Pernas", "Sem preferência"
];

const STYLE_OPTIONS = [
  { value: "personal", label: "Personal Escolhe" },
  { value: "musculacao", label: "Musculação" },
  { value: "funcional", label: "Funcional" },
  { value: "hiit", label: "HIIT" },
  { value: "calistenia", label: "Calistenia" }
];

const TIME_OPTIONS: (20 | 30 | 45 | 60)[] = [20, 30, 45, 60];

const LOADING_MESSAGES = [
  "Analisando seu perfil...",
  "Selecionando exercícios ideais...",
  "Montando a sequência de treino...",
  "Ajustando duração e intensidade...",
  "Finalizando seu treino personalizado..."
];

const EXTRA_LOCATION_LABELS: Record<string, string> = {
  home: "Casa",
  condo_gym: "Condomínio",
  gym: "Academia"
};

export function ExtraWorkoutButton({ userId, defaultEquipment, defaultLocation, availableLocations, active = false, onOpenWorkout }: {
  userId: string;
  defaultEquipment?: HomeEquipment[];
  defaultLocation?: string;
  availableLocations?: string[];
  /** A aba do Treino Extra está aberta na tela de Treinos. */
  active?: boolean;
  /** Abre o Treino Extra como aba da tela de Treinos (igual aos Treinos A/B/C). */
  onOpenWorkout?: (payload: ExtraWorkoutViewPayload) => void;
}) {
  const [status, setStatus] = useState<ExtraStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [modalState, setModalState] = useState<ModalState>("closed");
  const [selectedMinutes, setSelectedMinutes] = useState<20 | 30 | 45 | 60>(45);
  const [selectedEquipment, setSelectedEquipment] = useState<HomeEquipment[]>(defaultEquipment ?? []);
  const [selectedFocus, setSelectedFocus] = useState("Sem preferência");
  const [selectedStyle, setSelectedStyle] = useState("personal");
  // Locais que o usuário pode escolher para o Treino Extra (os que têm programa).
  const locationOptions = Array.isArray(availableLocations) && availableLocations.length
    ? Array.from(new Set(availableLocations))
    : [defaultLocation ?? "home"];
  const [selectedLocation, setSelectedLocation] = useState<string>(
    defaultLocation && locationOptions.includes(defaultLocation) ? defaultLocation : locationOptions[0]
  );
  const [generating, setGenerating] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [loadingMsgIndex, setLoadingMsgIndex] = useState(0);
  // Só controla a expiração (o texto "Expira em" fica na aba do Treino Extra).
  const [, setCountdown] = useState("");
  const [mounted, setMounted] = useState(false);
  const [showAlreadyTrained, setShowAlreadyTrained] = useState(false);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchStatus = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoadingStatus(true);
      const res = await fetchWithAuth("/api/workout/extra");
      const json = await parseJsonResponse<{ data?: ExtraStatus }>(res);
      if (json?.data) {
        setStatus(json.data);
        // O servidor sabe se já houve treino hoje (programa ou extra), mesmo feito
        // em outro aparelho. Guardamos no aparelho para a tela de treino avisar
        // logo no "Iniciar treino", e não só ao finalizar.
        if (json.data.trainedToday) markTrainedToday(userId);
      }
    } catch {
      // silently fail — button just won't appear
    } finally {
      setLoadingStatus(false);
    }
  }, [userId]);

  useEffect(() => {
    setMounted(true);
    fetchStatus();
    // Ao voltar para o app, atualiza (ex.: treinou em outro aparelho nesse meio-tempo).
    const onVisible = () => {
      if (document.visibilityState === "visible") void fetchStatus(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [fetchStatus]);

  // Countdown timer para treino extra ativo
  useEffect(() => {
    if (!status?.expiresAt) {
      setCountdown("");
      if (countdownRef.current) clearInterval(countdownRef.current);
      return;
    }

    const update = () => {
      const diff = new Date(status.expiresAt!).getTime() - Date.now();
      if (diff <= 0) {
        setCountdown("Expirado");
        setStatus((prev) => prev ? { ...prev, hasExtraWorkout: false, workout: null, expiresAt: null } : prev);
        return;
      }
      const h = Math.floor(diff / 3_600_000);
      const m = Math.floor((diff % 3_600_000) / 60_000);
      setCountdown(h > 0 ? `${h}h ${m}min` : `${m}min`);
    };

    update();
    countdownRef.current = setInterval(update, 30_000);
    return () => { if (countdownRef.current) clearInterval(countdownRef.current); };
  }, [status?.expiresAt]);

  // Loading messages rotation during generation
  useEffect(() => {
    if (!generating) return;
    setLoadingMsgIndex(0);
    const interval = setInterval(() => {
      setLoadingMsgIndex((i) => (i + 1) % LOADING_MESSAGES.length);
    }, 2000);
    return () => clearInterval(interval);
  }, [generating]);

  const handleButtonClick = () => {
    if (!status) return;
    trackEvent("extra_workout_button_click", userId, {
      is_premium: status.isPremium,
      has_active: status.hasExtraWorkout
    });

    if (!status.isPremium) {
      setModalState("upsell");
      return;
    }
    // 1 treino por dia (programa ou extra): avisa ANTES de gerar ou iniciar o extra.
    // Exceção: um extra que já está em andamento pode ser reaberto normalmente.
    const saved = readActiveWorkout();
    const extraInProgress = Boolean(
      saved && saved.userId === userId && saved.workoutType === "extra" && !isAutoFinishDue(saved)
    );
    if (!extraInProgress && (status.trainedToday || hasTrainedTodayLocally(userId))) {
      setShowAlreadyTrained(true);
      trackEvent("cta_click", userId, { source: "extra_blocked_already_trained" });
      return;
    }
    if (status.hasExtraWorkout && status.workout && status.workoutId) {
      setModalState("closed");
      onOpenWorkout?.({ workout: status.workout, workoutId: status.workoutId, expiresAt: status.expiresAt });
      return;
    }
    setModalState("intro");
  };

  // Outras telas podem abrir o Treino Extra (ex.: popup "Você já treinou hoje").
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    const open = () => handleButtonClick();
    window.addEventListener("hdt-open-extra-workout", open);
    // Vindo da pílula "Treino Extra em andamento" de outra aba (/treino?extra=1).
    if (status && new URLSearchParams(window.location.search).get("extra") === "1") {
      window.history.replaceState(null, "", window.location.pathname);
      autoOpenedRef.current = true;
      open();
    } else if (status?.hasExtraWorkout && !autoOpenedRef.current) {
      // Extra em andamento: ao entrar na tela de Treinos, já abre a aba do extra.
      autoOpenedRef.current = true;
      const saved = readActiveWorkout();
      if (saved && saved.userId === userId && saved.workoutType === "extra" && !isAutoFinishDue(saved)) open();
    }
    return () => window.removeEventListener("hdt-open-extra-workout", open);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // Treino Extra fechado automaticamente (ou finalizado pela pergunta dos 15 min) pelo vigia global.
  useEffect(() => {
    const onAutoFinished = (event: Event) => {
      const detail = (event as CustomEvent<{ workoutType?: string }>).detail;
      if (detail?.workoutType !== "extra") return;
      setModalState((prev) => (prev === "view" ? "closed" : prev));
      // Mesmo comportamento do "Finalizar": o extra concluído sai da tela.
      setStatus((prev) => (prev ? { ...prev, hasExtraWorkout: false, workout: null, expiresAt: null } : prev));
    };
    window.addEventListener(AUTO_FINISHED_EVENT, onAutoFinished);
    return () => window.removeEventListener(AUTO_FINISHED_EVENT, onAutoFinished);
  }, []);

  // Treino Extra registrado ou alterado (substituição) na aba do extra.
  useEffect(() => {
    const onFinished = () =>
      setStatus((prev) =>
        prev ? { ...prev, hasExtraWorkout: false, workout: null, expiresAt: null, trainedToday: true } : prev
      );
    const onUpdated = (event: Event) => {
      const workout = (event as CustomEvent<{ workout?: WorkoutPlan }>).detail?.workout;
      if (workout) setStatus((prev) => (prev ? { ...prev, workout } : prev));
    };
    window.addEventListener(EXTRA_WORKOUT_FINISHED_EVENT, onFinished);
    window.addEventListener(EXTRA_WORKOUT_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(EXTRA_WORKOUT_FINISHED_EVENT, onFinished);
      window.removeEventListener(EXTRA_WORKOUT_UPDATED_EVENT, onUpdated);
    };
  }, []);

  const handleGenerate = async () => {
    setGenerateError(null);
    setGenerating(true);
    setModalState("generating");

    try {
      const res = await fetchWithAuth("/api/workout/extra", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          availableMinutes: selectedMinutes,
          equipment: selectedEquipment,
          focusMuscleGroup: selectedFocus,
          trainingStyle: selectedStyle,
          location: selectedLocation
        })
      });

      const json = await parseJsonResponse<{ data?: ExtraStatus; error?: string; message?: string }>(res);
      if (!res.ok || !json?.data) {
        throw new Error(getRequestErrorMessage(json) || "Erro ao gerar treino extra.");
      }

      setStatus(json.data);
      trackEvent("extra_workout_generated", userId, {
        available_minutes: selectedMinutes,
        focus: selectedFocus
      });
      setModalState("closed");
      if (json.data.workout && json.data.workoutId) {
        onOpenWorkout?.({ workout: json.data.workout, workoutId: json.data.workoutId, expiresAt: json.data.expiresAt });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : null;
      setGenerateError(typeof msg === "string" && msg && !msg.includes("[object") ? msg : "Erro ao gerar treino. Tente novamente.");
      setModalState("questionnaire");
    } finally {
      setGenerating(false);
    }
  };

  const closeModal = () => {
    setModalState("closed");
    setGenerateError(null);
  };

  if (loadingStatus || !status) return null;

  return (
    <>
      {/* Botão */}
      <button
        type="button"
        onClick={handleButtonClick}
        className={clsx(
          "relative inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3.5 py-2 text-sm font-semibold transition",
          active
            ? "border-yellow-400/40 bg-yellow-500 text-black shadow-[0_16px_30px_rgba(234,179,8,0.25)]"
            : status.hasExtraWorkout
              ? "border-yellow-500/30 bg-yellow-500/15 text-yellow-300 shadow-[0_0_12px_rgba(234,179,8,0.18)]"
              : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
        )}
      >
        <Zap className={clsx("h-3.5 w-3.5", active ? "text-black" : status.hasExtraWorkout ? "text-yellow-400" : "")} />
        <span>Extra</span>
        {/* Treino Extra é Premium: coroa dourada para quem é free */}
        {!status.isPremium ? <Crown className="h-3 w-3 text-premium" strokeWidth={2.5} aria-label="Premium" /> : null}
      </button>

      {/* Overlay com card (upsell, intro, questionário, gerando) */}
      {/* Upsell: popup padrão de assinatura (preços + checkout direto) */}
      {mounted && modalState === "upsell" && (
        <UpsellModal reason="extra_workout" onClose={closeModal} />
      )}

      {mounted && modalState !== "closed" && modalState !== "view" && modalState !== "upsell" && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 sm:items-center"
          onClick={(e) => { if (e.target === e.currentTarget) closeModal(); }}
        >
          <div className="max-h-[calc(100dvh-var(--app-safe-top)-0.75rem)] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-[28px] border border-white/10 bg-[#0f0f0f] p-5 pb-[calc(1.25rem+var(--app-safe-bottom))] sm:max-h-[90dvh] sm:rounded-[28px] sm:p-6">

            {/* ── INTRO ── */}
            {modalState === "intro" && (
              <ModalIntro
                usedThisMonth={status.usedThisMonth}
                monthlyLimit={status.monthlyLimit}
                onClose={closeModal}
                onStart={() => {
                  setSelectedEquipment(defaultEquipment ?? []);
                  setModalState("questionnaire");
                }}
              />
            )}

            {/* ── QUESTIONÁRIO ── */}
            {modalState === "questionnaire" && (
              <ModalQuestionnaire
                selectedMinutes={selectedMinutes}
                selectedEquipment={selectedEquipment}
                selectedFocus={selectedFocus}
                selectedStyle={selectedStyle}
                selectedLocation={selectedLocation}
                locationOptions={locationOptions}
                onSelectLocation={setSelectedLocation}
                generateError={generateError}
                onSelectMinutes={setSelectedMinutes}
                onToggleEquipment={(eq) => {
                  if (eq === "nenhum") {
                    setSelectedEquipment(["nenhum"]);
                    return;
                  }
                  setSelectedEquipment((prev) => {
                    const without = prev.filter((e) => e !== "nenhum");
                    return without.includes(eq) ? without.filter((e) => e !== eq) : [...without, eq];
                  });
                }}
                onSelectFocus={setSelectedFocus}
                onSelectStyle={setSelectedStyle}
                onGenerate={handleGenerate}
                onBack={() => setModalState("intro")}
                onClose={closeModal}
              />
            )}

            {/* ── GERANDO ── */}
            {modalState === "generating" && (
              <div className="space-y-5 text-center">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-yellow-500/15">
                  <Loader2 className="h-6 w-6 animate-spin text-yellow-400" />
                </div>
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-[0.22em] text-yellow-400/90">Treino Extra</p>
                  <h2 className="mt-1 text-[18px] font-bold text-white">Gerando seu treino personalizado...</h2>
                </div>
                <p className="text-sm text-white/58 transition-all duration-500">{LOADING_MESSAGES[loadingMsgIndex]}</p>
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

      {/* Portal direto no body: o botão fica dentro de um card que cortava as janelas de tela cheia. */}
      {mounted && showAlreadyTrained
        ? createPortal(
            <AlreadyTrainedTodayPopup showExtraOption={false} onClose={() => setShowAlreadyTrained(false)} />,
            document.body
          )
        : null}

    </>
  );
}

// ── Sub-componentes de modal ─────────────────────────────────────────────────

function ModalIntro({ usedThisMonth, monthlyLimit, onClose, onStart }: {
  usedThisMonth: number;
  monthlyLimit: number;
  onClose: () => void;
  onStart: () => void;
}) {
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Zap className="h-5 w-5 text-yellow-400" />
          <h2 className="text-[18px] font-bold text-white">Treino Extra!</h2>
        </div>
        <button onClick={onClose} className="text-white/40 hover:text-white"><X className="h-5 w-5" /></button>
      </div>
      <p className="text-sm leading-6 text-white/64">
        Crie um treino extra quando você estiver treinando em outro local, com outros materiais, mais ou menos tempo disponível ou se quer algo diferente. Esse treino é excluído do seu programa após 4 horas.
      </p>
      <p className="text-xs text-white/36 text-center">{usedThisMonth}/{monthlyLimit} treinos extras usados este mês</p>
      {usedThisMonth >= monthlyLimit ? (
        <p className="rounded-[16px] border border-red-500/20 bg-red-500/8 px-4 py-3 text-center text-sm text-red-300">
          Limite mensal atingido. Volta no primeiro dia do próximo mês.
        </p>
      ) : (
        <button
          onClick={onStart}
          className="flex h-12 w-full items-center justify-center gap-2 rounded-[16px] bg-yellow-500/15 border border-yellow-500/30 text-sm font-bold text-yellow-300 transition hover:bg-yellow-500/22"
        >
          <Zap className="h-4 w-4" />
          Criar meu Treino Extra!
          <ChevronRight className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}

function ModalQuestionnaire({
  selectedMinutes, selectedEquipment, selectedFocus, selectedStyle, selectedLocation, locationOptions, generateError,
  onSelectMinutes, onToggleEquipment, onSelectFocus, onSelectStyle, onSelectLocation, onGenerate, onBack, onClose
}: {
  selectedMinutes: 20 | 30 | 45 | 60;
  selectedEquipment: HomeEquipment[];
  selectedFocus: string;
  selectedStyle: string;
  selectedLocation: string;
  locationOptions: string[];
  generateError: string | null;
  onSelectMinutes: (v: 20 | 30 | 45 | 60) => void;
  onToggleEquipment: (eq: HomeEquipment) => void;
  onSelectFocus: (f: string) => void;
  onSelectStyle: (s: string) => void;
  onSelectLocation: (loc: string) => void;
  onGenerate: () => void;
  onBack: () => void;
  onClose: () => void;
}) {
  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Zap className="h-5 w-5 text-yellow-400" />
          <h2 className="text-[17px] font-bold text-white">Configurar Treino Extra</h2>
        </div>
        <button onClick={onClose} className="text-white/40 hover:text-white"><X className="h-5 w-5" /></button>
      </div>

      {/* Tempo */}
      <div className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/52">Quanto tempo você tem disponível?</p>
        <div className="flex gap-2">
          {TIME_OPTIONS.map((min) => (
            <button
              key={min}
              type="button"
              onClick={() => onSelectMinutes(min)}
              className={clsx(
                "flex-1 rounded-[14px] border py-2.5 text-sm font-semibold transition",
                selectedMinutes === min
                  ? "border-yellow-500/40 bg-yellow-500/18 text-yellow-300"
                  : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
              )}
            >
              {min} min
            </button>
          ))}
        </div>
      </div>

      {/* Local do treino */}
      {locationOptions.length > 1 ? (
        <div className="space-y-2">
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/52">Onde será o treino?</p>
          <div className="flex flex-wrap gap-2">
            {locationOptions.map((loc) => (
              <button
                key={loc}
                type="button"
                onClick={() => onSelectLocation(loc)}
                className={clsx(
                  "rounded-full border px-3 py-1.5 text-[12px] font-semibold transition",
                  selectedLocation === loc
                    ? "border-yellow-500/40 bg-yellow-500/18 text-yellow-300"
                    : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
                )}
              >
                {EXTRA_LOCATION_LABELS[loc] ?? loc}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* Equipamentos — só para treino em casa. No condomínio/academia o catálogo
          já usa os exercícios cadastrados do local. */}
      {selectedLocation === "home" ? (
      <div className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/52">Que equipamentos você tem agora?</p>
        <div className="flex flex-wrap gap-2">
          {EQUIPMENT_OPTIONS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              onClick={() => onToggleEquipment(value)}
              className={clsx(
                "rounded-full border px-3 py-1.5 text-[12px] font-semibold transition",
                selectedEquipment.includes(value)
                  ? "border-yellow-500/40 bg-yellow-500/18 text-yellow-300"
                  : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      ) : null}

      {/* Foco muscular */}
      <div className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/52">Quer intensificar algum grupo muscular?</p>
        <div className="flex flex-wrap gap-2">
          {FOCUS_OPTIONS.map((focus) => (
            <button
              key={focus}
              type="button"
              onClick={() => onSelectFocus(focus)}
              className={clsx(
                "rounded-full border px-3 py-1.5 text-[12px] font-semibold transition",
                selectedFocus === focus
                  ? "border-yellow-500/40 bg-yellow-500/18 text-yellow-300"
                  : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
              )}
            >
              {focus}
            </button>
          ))}
        </div>
      </div>

      {/* Estilo de treino */}
      <div className="space-y-2">
        <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-white/52">Qual estilo de treino você prefere?</p>
        <div className="flex flex-wrap gap-2">
          {STYLE_OPTIONS.map((style) => (
            <button
              key={style.value}
              type="button"
              onClick={() => onSelectStyle(style.value)}
              className={clsx(
                "rounded-full border px-3 py-1.5 text-[12px] font-semibold transition",
                selectedStyle === style.value
                  ? "border-yellow-500/40 bg-yellow-500/18 text-yellow-300"
                  : "border-white/10 bg-white/[0.04] text-white/56 hover:text-white"
              )}
            >
              {style.label}
            </button>
          ))}
        </div>
      </div>

      {generateError && (
        <div className="rounded-[16px] border border-red-500/20 bg-red-500/8 px-4 py-3 text-sm text-red-300">
          {generateError}
        </div>
      )}

      <div className="flex gap-2 pt-1">
        <button
          type="button"
          onClick={onBack}
          className="flex h-11 flex-1 items-center justify-center rounded-[14px] border border-white/10 bg-white/[0.04] text-sm font-semibold text-white/56 transition hover:text-white"
        >
          Voltar
        </button>
        <button
          type="button"
          onClick={onGenerate}
          className="flex h-11 flex-[2] items-center justify-center gap-2 rounded-[14px] bg-yellow-500 text-sm font-bold text-black transition hover:brightness-110"
        >
          <Zap className="h-4 w-4" />
          Gerar Treino Extra
        </button>
      </div>
    </div>
  );
}
