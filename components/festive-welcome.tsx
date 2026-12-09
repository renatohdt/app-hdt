"use client";

import { useCallback, useEffect, useState } from "react";
import { avatarSrc } from "@/lib/avatar";
import { getActiveFestivity, isFestivitySimulated, type Festivity } from "@/lib/festive";

// Pop-up de boas-vindas nas datas festivas (Natal, Ano Novo…), com o rosto do
// Renato fantasiado. Aparece uma vez por dia na Início. Datas e textos em lib/festive.ts.

function seenKey(userId: string, festivity: Festivity) {
  return `hdt_festa_vista_${userId}_${festivity.id}_${festivity.date}`;
}

/**
 * Decide se o pop-up festivo abre agora. `blocked` = outro pop-up ou o tour
 * está na tela; nesse caso espera ele fechar.
 */
export function useFestiveWelcome(userId: string, blocked: boolean) {
  const [festivity, setFestivity] = useState<Festivity | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (blocked || open || festivity) return;
    const active = getActiveFestivity();
    if (!active) return;
    try {
      // No dev, com a data simulada, aparece sempre (para facilitar o teste).
      if (!isFestivitySimulated() && window.localStorage.getItem(seenKey(userId, active))) return;
    } catch {
      // sem localStorage: mostra mesmo assim
    }
    const timer = window.setTimeout(() => {
      try {
        window.localStorage.setItem(seenKey(userId, active), "1");
      } catch {
        // ignora
      }
      setFestivity(active);
      setOpen(true);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [blocked, open, festivity, userId]);

  const close = useCallback(() => setOpen(false), []);
  return { festivity, open, close };
}

export function FestiveWelcome({
  festivity,
  firstName,
  onClose
}: {
  festivity: Festivity;
  firstName: string;
  onClose: () => void;
}) {
  const title = festivity.welcome.title.replaceAll("{nome}", firstName);

  return (
    <>
      <style>{`
        @keyframes fw-pop-in {
          0% { transform: scale(0.72); opacity: 0; }
          65% { transform: scale(1.04); opacity: 1; }
          100% { transform: scale(1); opacity: 1; }
        }
        @keyframes fw-fade-up {
          0% { transform: translateY(10px); opacity: 0; }
          100% { transform: translateY(0); opacity: 1; }
        }
      `}</style>

      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 px-4">
        <FestiveEffectLayer effect={festivity.effect} colors={festivity.colors} />

        <div
          role="dialog"
          aria-modal="true"
          aria-label={title}
          className="relative w-full max-w-sm rounded-[28px] border border-white/10 bg-[#111] px-7 pb-7 pt-6 text-center shadow-2xl"
          style={{ animation: "fw-pop-in 0.4s cubic-bezier(0.34, 1.56, 0.64, 1) both" }}
        >
          <button
            onClick={onClose}
            className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/60 transition hover:bg-white/20 hover:text-white"
            aria-label="Fechar"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>

          {/* Renato fantasiado, saindo pelo topo do card */}
          <img src={avatarSrc(festivity.welcome.face)} alt="Renato" className="mx-auto -mt-24 h-auto w-[160px]" />

          <p
            className="mt-3 text-balance text-xl font-bold leading-snug text-white"
            style={{ animation: "fw-fade-up 0.5s ease-out 0.15s both" }}
          >
            {title}
          </p>
          <p
            className="mt-3 text-[15px] leading-relaxed text-white/70"
            style={{ animation: "fw-fade-up 0.5s ease-out 0.3s both" }}
          >
            {festivity.welcome.message}
          </p>

          <button
            onClick={onClose}
            className="mt-6 inline-flex min-h-12 w-full items-center justify-center rounded-2xl bg-primary px-5 text-sm font-black text-black transition hover:bg-primary/90"
            style={{ animation: "fw-fade-up 0.5s ease-out 0.45s both" }}
          >
            {festivity.welcome.button}
          </button>
        </div>
      </div>
    </>
  );
}

// ── Efeitos: neve caindo (Natal) ou fogos estourando (Ano Novo) ─────────────
// Duram poucos segundos e somem para quem pediu "reduzir movimento" no celular.

type Flake = { id: number; left: number; size: number; duration: number; delay: number; drift: number; color: string };
type Spark = { id: number; x: number; y: number; tx: number; ty: number; size: number; delay: number; color: string };

function rand(min: number, max: number) {
  return min + Math.random() * (max - min);
}

function pick<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)]!;
}

export function FestiveEffectLayer({ effect, colors }: { effect: "neve" | "fogos"; colors: string[] }) {
  const [flakes] = useState<Flake[]>(() =>
    effect === "neve"
      ? Array.from({ length: 40 }, (_, i) => ({
          id: i,
          left: rand(0, 100),
          size: rand(4, 9),
          duration: rand(4, 7),
          delay: rand(0, 3),
          drift: rand(-40, 40),
          color: Math.random() > 0.8 ? pick(colors) : "#ffffff"
        }))
      : []
  );

  const [sparks] = useState<Spark[]>(() => {
    if (effect !== "fogos") return [];
    // 4 estouros em pontos e momentos diferentes, 18 faíscas cada
    const bursts = [
      { x: 22, y: 22, delay: 0.1 },
      { x: 78, y: 18, delay: 0.7 },
      { x: 50, y: 12, delay: 1.3 },
      { x: 30, y: 78, delay: 1.9 }
    ];
    return bursts.flatMap((burst, b) =>
      Array.from({ length: 18 }, (_, i) => {
        const angle = (i / 18) * 2 * Math.PI;
        const dist = rand(55, 95);
        return {
          id: b * 100 + i,
          x: burst.x,
          y: burst.y,
          tx: Math.cos(angle) * dist,
          ty: Math.sin(angle) * dist,
          size: rand(3, 6),
          delay: burst.delay + rand(0, 0.08),
          color: pick(colors)
        };
      })
    );
  });

  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden motion-reduce:hidden" aria-hidden>
      <style>{`
        @keyframes fw-snow {
          0% { transform: translate(0, -20px); opacity: 0; }
          10% { opacity: 0.9; }
          100% { transform: translate(var(--fw-drift), 105vh); opacity: 0.2; }
        }
        @keyframes fw-spark {
          0% { transform: translate(0, 0) scale(1); opacity: 1; }
          70% { opacity: 0.9; }
          100% { transform: translate(var(--fw-tx), calc(var(--fw-ty) + 30px)) scale(0.3); opacity: 0; }
        }
      `}</style>
      {flakes.map((f) => (
        <span
          key={f.id}
          style={{
            position: "absolute",
            top: 0,
            left: `${f.left}%`,
            width: f.size,
            height: f.size,
            borderRadius: "50%",
            background: f.color,
            ["--fw-drift" as string]: `${f.drift}px`,
            animation: `fw-snow ${f.duration}s linear ${f.delay}s 2 both`
          } as React.CSSProperties}
        />
      ))}
      {sparks.map((s) => (
        <span
          key={s.id}
          style={{
            position: "absolute",
            left: `${s.x}%`,
            top: `${s.y}%`,
            width: s.size,
            height: s.size,
            borderRadius: "50%",
            background: s.color,
            boxShadow: `0 0 6px ${s.color}`,
            ["--fw-tx" as string]: `${s.tx}px`,
            ["--fw-ty" as string]: `${s.ty}px`,
            animation: `fw-spark 1.3s ease-out ${s.delay}s 2 both`
          } as React.CSSProperties}
        />
      ))}
    </div>
  );
}
