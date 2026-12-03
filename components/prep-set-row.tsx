"use client";

import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { Check, Play, Square } from "lucide-react";
import { formatPrepSeconds, type PrepPrescription } from "@/lib/prep-prescription";
import {
  formatTimerClock,
  normalizeTimerSeconds,
  sendRestTimerCommand,
  useRestTimerStatus
} from "@/lib/rest-timer-store";

/**
 * Linha de série da MOBILIDADE (sem carga, sem "feitas").
 *
 * - Por tempo ("40 segundos"): botão Iniciar → liga o MESMO cronômetro do descanso
 *   (anel no menu inferior, sino e vibração no fim). Quando zera, a série é marcada sozinha.
 * - Por repetição ("10-15 repetições"): só o texto da série e o check.
 */
type PrepSetRowProps = {
  setIndex: number;
  prescription: PrepPrescription;
  completed: boolean;
  /** Marca/desmarca a série pelo check (passa pelo fluxo normal do cartão). */
  onToggle: () => void;
  /** Antes de começar o cronômetro (ex.: abrir o treino). Chama `proceed` para seguir. */
  onBeforeStart?: (proceed: () => void) => void;
  /** O cronômetro iniciado por esta linha chegou a zero: marca a série como feita. */
  onTimerFinished: () => void;
  dataTour?: string;
};

export function PrepSetRow({
  setIndex,
  prescription,
  completed,
  onToggle,
  onBeforeStart,
  onTimerFinished,
  dataTour
}: PrepSetRowProps) {
  const timer = useRestTimerStatus();
  // O cronômetro é um só no app; guardamos se FOI ESTA linha que o ligou
  // e a hora prevista do fim, para saber se ele terminou ou foi parado.
  const [ownedEndAt, setOwnedEndAt] = useState<number | null>(null);
  // Só conclui "parou/terminou" depois de ver o cronômetro realmente ligado.
  const sawActiveRef = useRef(false);
  const finishedRef = useRef(onTimerFinished);
  finishedRef.current = onTimerFinished;

  const timerSeconds = prescription.kind === "time" ? normalizeTimerSeconds(prescription.seconds) ?? prescription.seconds : 0;
  const running = ownedEndAt !== null && timer.active;

  useEffect(() => {
    if (ownedEndAt === null) return;
    if (timer.active) {
      sawActiveRef.current = true;
      return;
    }
    if (!sawActiveRef.current) return;
    // Cronômetro desligou: se já passou da hora prevista, terminou de verdade → marca a série.
    const endedNaturally = Date.now() >= ownedEndAt - 1000;
    setOwnedEndAt(null);
    if (endedNaturally) finishedRef.current();
  }, [timer.active, ownedEndAt]);

  function start() {
    const begin = () => {
      sawActiveRef.current = false;
      sendRestTimerCommand({ type: "start", seconds: timerSeconds });
      setOwnedEndAt(Date.now() + timerSeconds * 1000);
    };
    if (onBeforeStart) onBeforeStart(begin);
    else begin();
  }

  function stop() {
    setOwnedEndAt(null);
    sendRestTimerCommand({ type: "reset" });
  }

  function handleCheck() {
    if (running) stop();
    onToggle();
  }

  const setLabel =
    prescription.kind === "time"
      ? formatPrepSeconds(timerSeconds)
      : /^\d+(\s*-\s*\d+)?$/.test(prescription.label)
        ? `${prescription.label} reps`
        : prescription.label;

  return (
    <div data-tour={dataTour} className="flex items-center gap-2">
      <div
        className={clsx(
          "flex h-10 min-w-0 flex-1 items-center gap-2 rounded-[12px] border px-3 transition",
          running ? "border-primary/30 bg-primary/[0.06]" : "border-white/10 bg-white/[0.03]"
        )}
      >
        <span className={clsx("shrink-0 text-sm font-semibold", completed ? "text-primary" : "text-white/82")}>
          Série {setIndex + 1}
        </span>
        <span className="text-white/24" aria-hidden>
          ·
        </span>
        <span className={clsx("min-w-0 truncate text-sm font-medium", running ? "tabular-nums text-white" : "text-white/62")}>
          {running ? formatTimerClock(timer.leftSeconds) : setLabel}
        </span>

        {prescription.kind === "time" && !completed ? (
          <button
            type="button"
            onClick={running ? stop : start}
            className={clsx(
              "ml-auto inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold transition",
              running ? "bg-white/[0.08] text-white/72 hover:text-white" : "bg-primary/15 text-primary hover:bg-primary/25"
            )}
            aria-label={running ? `Parar cronômetro da série ${setIndex + 1}` : `Iniciar ${setLabel} da série ${setIndex + 1}`}
          >
            {running ? <Square className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {running ? "Parar" : "Iniciar"}
          </button>
        ) : null}
      </div>

      <button
        type="button"
        onClick={handleCheck}
        className={clsx(
          "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border transition",
          completed
            ? "border-primary/24 bg-primary text-white shadow-[0_14px_24px_rgba(34,197,94,0.2)]"
            : "border-white/10 bg-white/[0.05] text-white/34 hover:text-white/60"
        )}
        aria-label={completed ? `Desmarcar série ${setIndex + 1}` : `Concluir série ${setIndex + 1}`}
      >
        <Check className="h-4 w-4" />
      </button>
    </div>
  );
}
