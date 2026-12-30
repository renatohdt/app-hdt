"use client";

import clsx from "clsx";
import { Dumbbell, Loader2, MessageCircle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { AppShell } from "@/components/app-shell";
import { invalidateWorkoutCache } from "@/components/use-workout-app-state";
import { isAutoFinishDue, readActiveWorkout } from "@/lib/active-workout-session";
import { parseJsonResponse } from "@/lib/api";
import type { AppCoachingInfo } from "@/lib/app-workout";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { avatarSrc } from "@/lib/avatar";
import { RENATO_WHATSAPP, buildWhatsappLink } from "@/lib/coaching";
import { capturePostHog } from "@/lib/posthog-client";

// Telas do aluno da consultoria: quem montou o treino, alternar entre o treino
// do Renato e o do app, recado, WhatsApp e o fim da consultoria.
// Regra: quem não é nem foi aluno não vê nada deste arquivo.

async function patchCoaching(body: Record<string, unknown>) {
  const response = await fetchWithAuth("/api/coaching/me", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const result = await parseJsonResponse<{ success: boolean; error?: string }>(response);
  if (!response.ok || !result.success) throw new Error(result.error ?? "Não foi possível salvar agora.");
  // A próxima leitura do treino precisa vir do servidor.
  invalidateWorkoutCache();
}

const primaryButton =
  "flex min-h-[50px] w-full items-center justify-center gap-2 rounded-[16px] bg-primary px-4 text-[15px] font-bold text-black transition active:scale-[0.99]";

/** Quem montou o treino, ao lado do título na Home. Só para aluno e ex-aluno. */
export function WorkoutAuthor({ coaching }: { coaching?: AppCoachingInfo | null }) {
  if (!coaching) return null;
  const byRenato = coaching.source === "coaching";
  // Veio de fora e nunca criou treino no app: nada sobre o treino do app.
  if (!byRenato && !coaching.hasAppWorkout) return null;
  return (
    <div className="flex shrink-0 items-center gap-2 max-[359px]:w-[118px]">
      {byRenato ? (
        <img src={avatarSrc("neutro")} alt="" className="h-10 w-10 shrink-0 rounded-full bg-primary/15 object-contain" />
      ) : (
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/[0.08] text-white">
          <Dumbbell className="h-[18px] w-[18px]" aria-hidden />
        </span>
      )}
      <div className="min-w-0">
        {byRenato ? <p className="text-[11.5px] leading-tight text-white/65">Montado por</p> : null}
        <p className="text-[13.5px] font-bold leading-tight text-white">{byRenato ? "Renato Santiago" : "Treino do App"}</p>
      </div>
    </div>
  );
}

/** Aluno que também é Premium: escolhe qual treino ver. */
export function CoachingSourceSwitch({
  coaching,
  userId,
  onChanged
}: {
  coaching: AppCoachingInfo;
  userId: string;
  onChanged?: () => Promise<void>;
}) {
  const [saving, setSaving] = useState<AppCoachingInfo["source"] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function choose(source: AppCoachingInfo["source"]) {
    if (saving || source === coaching.source) return;
    // Trocar no meio de um treino registraria a sessão no treino errado.
    const running = readActiveWorkout();
    if (running && running.userId === userId && !isAutoFinishDue(running)) {
      setError("Você tem um treino em andamento. Finalize antes de trocar.");
      return;
    }
    setSaving(source);
    setError(null);
    try {
      await patchCoaching({ view_source: source });
      capturePostHog("coaching_source_switched", { source });
      await onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível trocar agora.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <div className="space-y-1.5">
      <div role="group" aria-label="Escolha o treino" className="grid grid-cols-2 gap-1 rounded-[18px] bg-white/[0.06] p-1">
        {(
          [
            ["coaching", "Consultoria"],
            ["app", "Treino do App"]
          ] as const
        ).map(([source, label]) => {
          const active = coaching.source === source;
          return (
            <button
              key={source}
              type="button"
              aria-pressed={active}
              disabled={saving !== null}
              onClick={() => choose(source)}
              className={clsx(
                "flex min-h-[46px] items-center justify-center gap-2 rounded-[14px] text-[14.5px] font-bold transition",
                active ? (source === "coaching" ? "bg-primary text-black" : "bg-white text-black") : "text-white/75 hover:text-white"
              )}
            >
              {saving === source ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {label}
            </button>
          );
        })}
      </div>
      {error ? (
        <p role="alert" className="px-1 text-[13px] text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Botão do WhatsApp: só para aluno ativo. */
export function TalkToRenatoButton({ firstName }: { firstName: string }) {
  return (
    <a
      href={buildWhatsappLink(RENATO_WHATSAPP, `Oi Renato, aqui é ${firstName}, da consultoria no Hora do Treino.`)}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => capturePostHog("coaching_whatsapp_clicked", { source: "home" })}
      className="flex min-h-[50px] items-center justify-center gap-2 rounded-[16px] border border-[#25D366] px-4 text-[15px] font-bold text-[#25D366] transition active:scale-[0.99]"
    >
      <MessageCircle className="h-5 w-5" aria-hidden /> Falar com o Renato
    </a>
  );
}

/** Recado escrito na montagem do treino (um para cada treino). */
export function CoachNote({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-3 rounded-[20px] bg-primary/[0.12] px-3 py-2.5">
      <img src={avatarSrc("explicando")} alt="" className="h-12 w-12 shrink-0 object-contain" />
      <div className="min-w-0">
        <p className="text-[13px] font-bold text-white">Recado do Renato</p>
        <p className="whitespace-pre-line text-[13px] leading-snug text-white/80">{text}</p>
      </div>
    </div>
  );
}

function ContinueWithRenato({ firstName }: { firstName: string }) {
  return (
    <a
      href={buildWhatsappLink(RENATO_WHATSAPP, `Oi Renato, aqui é ${firstName}. Quero continuar na consultoria!`)}
      target="_blank"
      rel="noopener noreferrer"
      onClick={() => capturePostHog("coaching_end_choice", { choice: "renew" })}
      className={primaryButton}
    >
      Quero continuar com o Renato
    </a>
  );
}

/** Fim da consultoria para quem já tinha treino no app: aviso no topo da Home. */
export function CoachingEndedCard({
  firstName,
  isPremium,
  onSeePremium,
  onDismissed
}: {
  firstName: string;
  isPremium: boolean;
  onSeePremium: () => void;
  onDismissed?: () => Promise<void>;
}) {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;

  function dismiss() {
    setHidden(true);
    capturePostHog("coaching_end_choice", { choice: "dismiss" });
    // Se falhar, o aviso só aparece de novo na próxima abertura.
    void patchCoaching({ dismiss_end: true })
      .then(() => onDismissed?.())
      .catch(() => undefined);
  }

  return (
    <section aria-label="Fim da consultoria" className="space-y-3.5 rounded-[24px] bg-primary/[0.12] p-4">
      <div className="flex items-start gap-3">
        <img src={avatarSrc("acenando")} alt="" className="h-16 w-16 shrink-0 object-contain" />
        <div className="min-w-0 space-y-1.5">
          <h2 className="text-[17px] font-bold leading-tight text-white">Sua consultoria comigo terminou</h2>
          <p className="text-[13.5px] leading-relaxed text-white/80">
            A partir de agora você vê o Treino do App, que não é montado por mim. Seu XP, suas cargas e seu histórico continuam aqui.
          </p>
        </div>
      </div>
      <ContinueWithRenato firstName={firstName} />
      <div className={clsx("grid gap-2", !isPremium && "grid-cols-2")}>
        {!isPremium ? (
          <button
            type="button"
            onClick={() => {
              capturePostHog("coaching_end_choice", { choice: "premium" });
              onSeePremium();
            }}
            className="min-h-[46px] rounded-[14px] border border-white/25 px-3 text-sm font-semibold text-white"
          >
            Ver o Premium
          </button>
        ) : null}
        <button type="button" onClick={dismiss} className="min-h-[46px] rounded-[14px] px-3 text-sm font-semibold text-white/75 hover:text-white">
          Entendi
        </button>
      </div>
    </section>
  );
}

/** Fim da consultoria para quem veio de fora e nunca criou treino no app. */
export function CoachingEndedScreen({ name }: { name?: string | null }) {
  const router = useRouter();
  const firstName = name?.trim().split(/\s+/)[0] || "aluno";
  return (
    <AppShell>
      <section aria-label="Fim da consultoria" className="space-y-5 rounded-[28px] bg-primary/[0.12] p-5">
        <img src={avatarSrc("acenando")} alt="" className="mx-auto h-28 w-28 object-contain" />
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-bold leading-tight text-white">Sua consultoria comigo terminou</h1>
          <p className="text-sm leading-relaxed text-white/80">
            Seu XP, suas cargas e seu histórico continuam guardados aqui. Como você quer seguir?
          </p>
        </div>
        <div className="space-y-2">
          <ContinueWithRenato firstName={firstName} />
          <button
            type="button"
            onClick={() => {
              capturePostHog("coaching_end_choice", { choice: "free_app_workout" });
              // Já respondeu: não mostra o aviso de novo depois de criar o treino.
              void patchCoaching({ dismiss_end: true })
                .catch(() => undefined)
                .finally(() => router.push("/perfil"));
            }}
            className="min-h-[50px] w-full rounded-[16px] border border-white/25 px-4 text-[15px] font-semibold text-white"
          >
            Quero um treino gratuito com IA
          </button>
        </div>
        <p className="text-center text-[13px] leading-relaxed text-white/65">
          O treino gratuito é montado pelo app com base no seu perfil, e não por mim.
        </p>
      </section>
    </AppShell>
  );
}
