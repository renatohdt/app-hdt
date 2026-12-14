"use client";

import { useEffect, useState } from "react";
import { ShareButton } from "@/components/share-button";
import { useSubscription } from "@/components/use-subscription";
import GoogleAd from "@/components/GoogleAd";
import { registerWorkoutAndMaybeAskReview } from "@/lib/app-review";
import { WorkoutPremiumNudge } from "@/components/workout-premium-nudge";
import { WorkoutMilestoneCard } from "@/components/workout-milestone-card";
import { LevelReviewCard, type LevelReviewHint } from "@/components/level-review-card";
import type { WorkoutMilestone } from "@/lib/workout-milestones";
import { requestPushOptIn } from "@/lib/push-optin";
import { avatarSrc, type AvatarExpression } from "@/lib/avatar";
import { getActiveFestivity, type Festivity } from "@/lib/festive";

// Rosto do Renato no fim do treino: sorteado entre as expressões de comemoração.
const CELEBRATION_FACES: AvatarExpression[] = ["joinha", "joinha-piscada", "bora", "bora-2"];

const TRAINING_AD_SLOT = "2572593951";

const FUNNY_PHRASES = [
  "Tô até vendo o pump!",
  "Você conseguiu! Quem diria hein... eu não diria.",
  "A melhor parte do treino é quando acaba!",
  "Orgulho do personal!",
  "Precisamos de mais alunos como você!",
  "Esse treino foi fácil, acho que nem vou contar",
  "Bora tomar um milksh... UM WHEY! WHEY!",
  "Dizem que quanto mais você faz, mais fácil fica. Dizem...",
  "#TáPago!",
];

const PARTICLE_COLORS = [
  "#22c55e",
  "#f59e0b",
  "#3b82f6",
  "#ec4899",
  "#f97316",
  "#a855f7",
  "#facc15",
  "#6ee7b7",
];

type Particle = {
  id: number;
  color: string;
  left: number;
  top: number;
  tx: number;
  ty: number;
  size: number;
  duration: number;
  delay: number;
  isSquare: boolean;
};

function randomBetween(min: number, max: number) {
  return min + Math.random() * (max - min);
}

function generateParticles(count: number, colors: string[] = PARTICLE_COLORS): Particle[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * 2 * Math.PI + randomBetween(-0.4, 0.4);
    const dist = randomBetween(80, 160);
    return {
      id: i,
      color: colors[Math.floor(Math.random() * colors.length)] ?? "#22c55e",
      left: 50 + randomBetween(-6, 6),
      top: 45 + randomBetween(-6, 6),
      tx: Math.cos(angle) * dist,
      ty: Math.sin(angle) * dist,
      size: randomBetween(5, 10),
      duration: randomBetween(0.9, 1.5),
      delay: randomBetween(0, 0.35),
      isSquare: Math.random() > 0.55,
    };
  });
}

export function WorkoutCompletionPopup({
  onClose,
  showAd = false,
  summary = null,
  premiumNudgeWorkouts = null,
  milestone = null,
  levelReviewHint = null,
  xpGained = null
}: {
  onClose: () => void;
  /** XP somado neste treino (sessão + bônus). Sem valor, o selo não aparece. */
  xpGained?: number | null;
  showAd?: boolean;
  /** Plano free no 2º/5º treino: mostra o convite Premium no lugar do anúncio. */
  premiumNudgeWorkouts?: number | null;
  /** Lembrete do 6º/7º/8º treino (Indique e Ganhe, avaliação, redes sociais). */
  milestone?: WorkoutMilestone | null;
  /** Resumo opcional do treino, ex.: "47 min · 18 séries · 6/6 exercícios". */
  summary?: string | null;
  /** Não curtiu + fácil/difícil: convida a rever o nível (tem prioridade sobre os outros pedidos). */
  levelReviewHint?: LevelReviewHint | null;
}) {
  // Premium não recebe a frase que brinca com "uso o app free".
  const { subscription } = useSubscription();
  const isPremiumUser = Boolean(subscription?.isPremium);
  // Um pedido por vez: o convite de rever nível substitui Premium, lembrete e anúncio.
  const showPremiumNudge = Boolean(premiumNudgeWorkouts) && !levelReviewHint;
  const showMilestone = Boolean(milestone) && !premiumNudgeWorkouts && !levelReviewHint;
  // Datas festivas (Natal, Ano Novo…): rosto, título, frases e cores do tema. Ver lib/festive.ts.
  const [festivity] = useState<Festivity | null>(() => getActiveFestivity());
  const [phrase] = useState<string>(() => {
    const phrases = festivity?.completion.phrases ?? FUNNY_PHRASES;
    return phrases[Math.floor(Math.random() * phrases.length)] ?? FUNNY_PHRASES[0]!;
  });

  const [particles] = useState<Particle[]>(() => generateParticles(30, festivity?.colors));
  const [face] = useState<AvatarExpression>(
    () =>
      festivity?.completion.face ??
      CELEBRATION_FACES[Math.floor(Math.random() * CELEBRATION_FACES.length)] ??
      "joinha"
  );
  const title = festivity?.completion.title ?? "Parabéns!";
  // Títulos maiores ("Feliz Ano Novo!") precisam de fonte menor para caber no arco.
  const titleFontSize = title.length > 12 ? 34 : 43;

  // Fechar no X: depois da comemoração, talvez apareça o convite de notificações
  // (lib/push-optin.ts decide se é a hora). Ir para o Premium pelo cartão não dispara.
  function handleClose() {
    onClose();
    requestPushOptIn();
  }

  // Ao concluir um treino, conta +1 e, no momento certo (a partir do 3º treino),
  // mostra o card de avaliação da loja — só dentro do app Android; no navegador
  // não faz nada. O pequeno atraso deixa a comemoração aparecer primeiro.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void registerWorkoutAndMaybeAskReview();
    }, 1500);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <>
      <style>{`
        @keyframes wcp-burst {
          0% {
            transform: translate(0, 0) scale(1) rotate(0deg);
            opacity: 1;
          }
          75% {
            opacity: 0.7;
          }
          100% {
            transform: translate(var(--wcp-tx), var(--wcp-ty)) scale(0.15) rotate(200deg);
            opacity: 0;
          }
        }
        @keyframes wcp-pop-in {
          0% {
            transform: scale(0.72);
            opacity: 0;
          }
          65% {
            transform: scale(1.04);
            opacity: 1;
          }
          100% {
            transform: scale(1);
            opacity: 1;
          }
        }
        @keyframes wcp-xp-pop {
          0% {
            transform: rotate(-14deg) scale(0);
            opacity: 0;
          }
          70% {
            transform: rotate(-14deg) scale(1.15);
            opacity: 1;
          }
          100% {
            transform: rotate(-14deg) scale(1);
            opacity: 1;
          }
        }
        @keyframes wcp-fade-up {
          0% {
            transform: translateY(10px);
            opacity: 0;
          }
          100% {
            transform: translateY(0);
            opacity: 1;
          }
        }
      `}</style>

      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 px-4">
        {/* Partículas de fogos */}
        <div className="pointer-events-none fixed inset-0 overflow-hidden">
          {particles.map((p) => (
            <div
              key={p.id}
              style={{
                position: "absolute",
                left: `${p.left}%`,
                top: `${p.top}%`,
                width: `${p.size}px`,
                height: `${p.size}px`,
                backgroundColor: p.color,
                borderRadius: p.isSquare ? "2px" : "50%",
                ["--wcp-tx" as string]: `${p.tx}px`,
                ["--wcp-ty" as string]: `${p.ty}px`,
                animation: `wcp-burst ${p.duration}s ease-out ${p.delay}s both`,
              } as React.CSSProperties}
            />
          ))}
        </div>

        {/* Card do popup */}
        <div
          className="relative w-full max-w-sm rounded-[28px] border border-white/10 bg-[#111] px-8 pb-8 pt-6 text-center shadow-2xl"
          style={{ animation: "wcp-pop-in 0.4s cubic-bezier(0.34, 1.56, 0.64, 1) both" }}
        >
          {/* Botão X no canto superior direito */}
          <button
            onClick={handleClose}
            className="absolute right-4 top-4 flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-white/60 transition hover:bg-white/20 hover:text-white"
            aria-label="Fechar"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
          {/* Renato comemorando, saindo pelo topo do card — com o selo de XP ao lado */}
          <div className="relative mx-auto -mt-24 w-[150px]">
            <img src={avatarSrc(face)} alt="Renato comemorando" className="h-auto w-[150px]" />
            {xpGained && xpGained > 0 ? (
              <span
                className="absolute -right-12 top-[45%] whitespace-nowrap rounded-full border-2 border-[#111] bg-primary px-3 py-1 text-lg font-bold tabular-nums text-black"
                style={{ animation: "wcp-xp-pop 0.5s cubic-bezier(0.34, 1.56, 0.64, 1) 0.6s both" }}
                aria-label={`Você ganhou ${xpGained} XP`}
              >
                +{xpGained} XP
              </span>
            ) : null}
          </div>

          {/* "Parabéns!" com curvatura via SVG */}
          <svg viewBox="0 0 300 72" className="w-full" aria-label={title}>
            <defs>
              <path id="wcp-arc-1" d="M 10,62 Q 150,6 290,62" />
            </defs>
            <text
              fontWeight="bold"
              fontSize={titleFontSize}
              fill="white"
              fontFamily="inherit"
              letterSpacing="1"
            >
              <textPath href="#wcp-arc-1" startOffset="50%" textAnchor="middle">
                {title}
              </textPath>
            </text>
          </svg>

          {/* "+1 sessão!" com curvatura via SVG */}
          <svg viewBox="0 0 300 68" className="-mt-4 w-full" aria-label="+1 sessão!">
            <defs>
              <path id="wcp-arc-2" d="M 10,58 Q 150,6 290,58" />
            </defs>
            <text
              fontWeight="bold"
              fontSize="39"
              fill="#22c55e"
              fontFamily="inherit"
              letterSpacing="0.5"
            >
              <textPath href="#wcp-arc-2" startOffset="50%" textAnchor="middle">
                +1 sessão!
              </textPath>
            </text>
          </svg>

          {/* Frase engraçada aleatória */}
          <p
            className="mt-5 text-sm italic leading-relaxed text-white/70"
            style={{ animation: "wcp-fade-up 0.5s ease-out 0.3s both" }}
          >
            &ldquo;{phrase}&rdquo;
          </p>

          {summary ? (
            <p
              className="mt-3 text-xs font-semibold tabular-nums text-white/50"
              style={{ animation: "wcp-fade-up 0.5s ease-out 0.4s both" }}
            >
              {summary}
            </p>
          ) : null}

          {/* Botão de compartilhar */}
          <div
            className="mt-5"
            style={{ animation: "wcp-fade-up 0.5s ease-out 0.5s both" }}
          >
            <ShareButton context="workout" isPremium={isPremiumUser} />
          </div>

          {/* Convite Premium no pico de motivação (substitui o anúncio nesses treinos) */}
          {/* Não curtiu + fácil/difícil: convite para rever o nível */}
          {levelReviewHint ? (
            <div className="mt-5" style={{ animation: "wcp-fade-up 0.5s ease-out 0.7s both" }}>
              <LevelReviewCard hint={levelReviewHint} onNavigate={onClose} />
            </div>
          ) : null}

          {showPremiumNudge && premiumNudgeWorkouts ? (
            <div className="mt-5" style={{ animation: "wcp-fade-up 0.5s ease-out 0.7s both" }}>
              <WorkoutPremiumNudge totalWorkouts={premiumNudgeWorkouts} onNavigate={onClose} />
            </div>
          ) : null}

          {/* Lembrete do 6º/7º/8º treino (nunca junto com o convite Premium) */}
          {showMilestone && milestone ? (
            <div className="mt-5" style={{ animation: "wcp-fade-up 0.5s ease-out 0.7s both" }}>
              <WorkoutMilestoneCard milestone={milestone} />
            </div>
          ) : null}

          {/* Anúncio — exibido apenas para usuários free, após o momento de celebração.
              Some quando há convite Premium ou lembrete, para ter um pedido por vez. */}
          {showAd && !premiumNudgeWorkouts && !milestone && !levelReviewHint ? (
            <div
              className="mt-5 overflow-hidden rounded-xl"
              style={{ animation: "wcp-fade-up 0.5s ease-out 0.7s both" }}
            >
              <GoogleAd slot={TRAINING_AD_SLOT} placement="treino_concluido" />
            </div>
          ) : null}

        </div>
      </div>
    </>
  );
}
