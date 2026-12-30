"use client";

import clsx from "clsx";
import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { avatarSrc } from "@/lib/avatar";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { parseJsonResponse } from "@/lib/api";
import { COACHING_QUESTIONS, type CoachingAnswers } from "@/lib/coaching";
import { saveCoachingSignup } from "@/lib/coaching-signup";
import { capturePostHog } from "@/lib/posthog-client";

// Formulário de aplicação para a consultoria — uma pergunta por tela.
// mode="app": usuário logado (nome/e-mail/objetivo/local já vêm da conta).
// mode="site": página pública. Logado, vai direto para as perguntas. Sem login,
// pergunta primeiro se já usa o app:
//   sim → entra na conta e volta (ou segue sem entrar, com o e-mail da conta)
//   não → deixa nome e e-mail; depois de enviar, pode criar a conta e ganhar
//         um treino gratuito. O lead é salvo antes disso.

type Step =
  | { kind: "uses-app" }
  | { kind: "login" }
  | { kind: "contact-site" }
  | { kind: "question"; index: number }
  | { kind: "whatsapp" };

type ApplyStatus = { open: boolean; alreadyApplied: boolean; loggedIn: boolean };

const LOGIN_HREF = `/login?next=${encodeURIComponent("/consultoria?continuar=1")}`;

const chipBase =
  "min-h-12 rounded-2xl border px-4 py-3 text-left text-[15px] font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/60";

export function CoachingApplicationForm({ mode, backHref }: { mode: "app" | "site"; backHref?: string }) {
  const [status, setStatus] = useState<ApplyStatus | null>(null);
  const [usesApp, setUsesApp] = useState<boolean | null>(null);
  const anonymous = mode === "site" && !status?.loggedIn;
  const steps = useMemo<Step[]>(() => {
    const list: Step[] = [];
    if (anonymous) {
      list.push({ kind: "uses-app" });
      if (usesApp) list.push({ kind: "login" });
      list.push({ kind: "contact-site" });
    }
    COACHING_QUESTIONS.forEach((_, index) => list.push({ kind: "question", index }));
    list.push({ kind: "whatsapp" });
    return list;
  }, [anonymous, usesApp]);

  const [stepIndex, setStepIndex] = useState(-1); // -1 = tela de abertura
  const [answers, setAnswers] = useState<CoachingAnswers>({});
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [whatsapp, setWhatsapp] = useState("");
  const [bestTime, setBestTime] = useState("");
  const [consent, setConsent] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<null | { waitlist: boolean }>(null);
  const [checking, setChecking] = useState(mode === "site");

  useEffect(() => {
    let cancelled = false;
    fetchWithAuth("/api/coaching/apply")
      .then((r) => parseJsonResponse<{ success: boolean; data?: ApplyStatus }>(r))
      .then((result) => {
        if (cancelled || !result.data) return;
        setStatus(result.data);
        // Voltou do login: já cai nas perguntas.
        const params = new URLSearchParams(window.location.search);
        if (mode === "site" && result.data.loggedIn && params.get("continuar") === "1") setStepIndex(0);
      })
      .catch(() => null)
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    capturePostHog("coaching_form_viewed", { source: mode });
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const step = stepIndex >= 0 ? steps[stepIndex] : null;
  const progress = stepIndex < 0 ? 0 : Math.round(((stepIndex + 1) / steps.length) * 100);

  function goNext() {
    setError(null);
    setStepIndex((i) => Math.min(i + 1, steps.length - 1));
  }

  function goBack() {
    setError(null);
    setStepIndex((i) => Math.max(i - 1, -1));
  }

  function start() {
    capturePostHog("coaching_form_started", { source: mode });
    setStepIndex(0);
  }

  function pickSingle(id: string, value: string) {
    setAnswers((prev) => ({ ...prev, [id]: value }));
    window.setTimeout(goNext, 180);
  }

  function answerUsesApp(value: boolean) {
    capturePostHog("coaching_uses_app_answered", { uses_app: value });
    setUsesApp(value);
    window.setTimeout(goNext, 180);
  }

  function toggleMulti(id: string, value: string) {
    setAnswers((prev) => {
      const current = Array.isArray(prev[id as keyof CoachingAnswers]) ? (prev[id as keyof CoachingAnswers] as string[]) : [];
      let next: string[];
      if (value === "nenhum") next = current.includes("nenhum") ? [] : ["nenhum"];
      else next = current.includes(value) ? current.filter((v) => v !== value) : [...current.filter((v) => v !== "nenhum"), value];
      return { ...prev, [id]: next };
    });
  }

  async function submit() {
    if (sending) return;
    setError(null);
    if (!consent) {
      setError("Marque a autorização de contato para continuar.");
      return;
    }
    setSending(true);
    try {
      const response = await fetchWithAuth("/api/coaching/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          email,
          whatsapp,
          best_contact_time: bestTime,
          contact_consent: consent,
          answers: anonymous ? { ...answers, uses_app: usesApp === true } : answers
        })
      });
      const result = await parseJsonResponse<{ success: boolean; error?: string; data?: { waitlist: boolean; application_id: string | null } }>(response);
      if (!response.ok || !result.success) {
        setError(result.error ?? "Não foi possível enviar agora. Tente de novo.");
        return;
      }
      capturePostHog("coaching_application_submitted", { source: mode, waitlist: Boolean(result.data?.waitlist) });
      if (anonymous) {
        saveCoachingSignup({ applicationId: result.data?.application_id ?? null, name: name.trim(), email: email.trim() });
      }
      setDone({ waitlist: Boolean(result.data?.waitlist) });
    } catch {
      setError("Sem conexão. Confira a internet e tente de novo.");
    } finally {
      setSending(false);
    }
  }

  // ── Telas ──────────────────────────────────────────────────────────────
  if (done) {
    return (
      <Frame backHref={backHref}>
        <div className="flex flex-col items-center gap-4 pt-10 text-center">
          <img src={avatarSrc("joinha")} alt="" className="h-auto w-28" />
          <h1 className="text-[1.8rem] font-extrabold leading-tight text-white">
            {done.waitlist ? "Você está na lista" : "Recebi sua aplicação"}
          </h1>
          <p className="max-w-sm text-[15px] leading-6 text-white/70">
            {done.waitlist
              ? "As vagas estão fechadas agora. Assim que abrir uma, eu te chamo no WhatsApp."
              : "Vou ler suas respostas com calma e te chamo no WhatsApp para conversar."}
          </p>
          {backHref ? (
            <Link href={backHref} className="mt-4 inline-flex min-h-12 items-center rounded-2xl bg-primary px-6 font-semibold text-black">
              Voltar
            </Link>
          ) : null}
          {mode === "site" && !anonymous ? (
            <Link href="/dashboard" className="mt-4 inline-flex min-h-12 items-center rounded-2xl bg-primary px-6 font-semibold text-black">
              Ver meu treino
            </Link>
          ) : null}
          {anonymous && !usesApp ? (
            <div className="mt-4 w-full rounded-[22px] border border-white/10 bg-white/[0.04] p-5 text-left">
              <h2 className="text-lg font-bold leading-snug text-white">Quer começar a treinar hoje?</h2>
              <p className="mt-2 text-[15px] leading-6 text-white/70">
                Enquanto eu leio suas respostas, crie sua conta no app e receba um treino gratuito. Leva uns 2 minutos.
              </p>
              <Link
                href="/criar-conta?consultoria=1"
                onClick={() => capturePostHog("coaching_free_workout_clicked")}
                className="mt-4 flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black"
              >
                Quero meu treino gratuito
              </Link>
            </div>
          ) : null}
        </div>
      </Frame>
    );
  }

  if (stepIndex < 0) {
    const closed = status && !status.open;
    return (
      <Frame backHref={backHref}>
        <div className="flex flex-col gap-5 pt-4">
          <img src={avatarSrc("explicando")} alt="" className="h-auto w-24" />
          <h1 className="text-[2rem] font-extrabold leading-[1.08] text-white">
            Treine comigo,
            <br />
            de perto
          </h1>
          <p className="text-[15px] leading-6 text-white/72">
            Na consultoria eu monto o seu treino, acompanho a sua evolução e falo com você pelo WhatsApp. As vagas são
            limitadas, então eu escolho com quem consigo fazer um trabalho de verdade.
          </p>
          <p className="text-[15px] leading-6 text-white/72">Responda em 1 minuto. Eu leio cada resposta.</p>
          {status?.alreadyApplied ? (
            <p className="rounded-2xl border border-primary/30 bg-primary/10 p-4 text-sm text-white/80">
              Você já enviou uma aplicação. Se quiser, pode responder de novo para atualizar.
            </p>
          ) : null}
          <button
            type="button"
            onClick={start}
            disabled={checking}
            className="mt-2 inline-flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black disabled:opacity-60"
          >
            {closed ? "Entrar na lista de espera" : "Quero minha vaga"}
          </button>
        </div>
      </Frame>
    );
  }

  return (
    <Frame backHref={backHref} onBack={goBack} progress={progress}>
      {step?.kind === "uses-app" ? (
        <div className="flex flex-col gap-4">
          <Title>Você já usa o app Hora do Treino?</Title>
          <div className="grid gap-2.5">
            {([true, false] as const).map((value) => (
              <button
                key={String(value)}
                type="button"
                onClick={() => answerUsesApp(value)}
                className={clsx(chipBase, usesApp === value ? "border-primary bg-primary/15 text-white" : "border-white/[0.12] bg-white/[0.03] text-white/85")}
              >
                {value ? "Sim, já uso" : "Ainda não"}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {step?.kind === "login" ? (
        <div className="flex flex-col gap-4">
          <Title>Entre na sua conta</Title>
          <p className="-mt-2 text-[15px] leading-6 text-white/70">Assim eu já vejo seus treinos no app. Depois você volta direto para as perguntas.</p>
          <Link href={LOGIN_HREF} className="inline-flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black">
            Entrar
          </Link>
          <button type="button" onClick={goNext} className="min-h-12 rounded-2xl border border-white/20 px-6 text-[15px] font-semibold text-white">
            Continuar sem entrar
          </button>
        </div>
      ) : null}

      {step?.kind === "contact-site" ? (
        <div className="flex flex-col gap-4">
          <Title>{usesApp ? "Qual é o e-mail da sua conta no app?" : "Antes de tudo, como posso te chamar?"}</Title>
          <Field label="Seu nome" id="coach-name">
            <input id="coach-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" className={inputClass} />
          </Field>
          <Field label="Seu e-mail" id="coach-email">
            <input id="coach-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" className={inputClass} />
          </Field>
          <NextButton disabled={!name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())} onClick={goNext} />
        </div>
      ) : null}

      {step?.kind === "question" ? (() => {
        const question = COACHING_QUESTIONS[step.index];
        const value = answers[question.id];
        if (question.kind === "text") {
          return (
            <div className="flex flex-col gap-4">
              <Title>{question.title}</Title>
              <input
                aria-label={question.title}
                value={typeof value === "string" ? value : ""}
                placeholder={question.placeholder}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [question.id]: e.target.value }))}
                className={inputClass}
              />
              <NextButton onClick={goNext} label={typeof value === "string" && value.trim() ? "Continuar" : "Pular"} />
            </div>
          );
        }
        if (question.kind === "multi") {
          const picked = Array.isArray(value) ? value : [];
          return (
            <div className="flex flex-col gap-4">
              <Title>{question.title}</Title>
              <p className="-mt-2 text-sm text-white/55">Pode marcar mais de um.</p>
              <div className="grid gap-2.5">
                {question.options?.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={picked.includes(option.value)}
                    onClick={() => toggleMulti(question.id, option.value)}
                    className={clsx(chipBase, picked.includes(option.value) ? "border-primary bg-primary/15 text-white" : "border-white/12 bg-white/[0.03] text-white/85")}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <NextButton disabled={!picked.length} onClick={goNext} />
            </div>
          );
        }
        return (
          <div className="flex flex-col gap-4">
            <Title>{question.title}</Title>
            <div className="grid gap-2.5">
              {question.options?.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => pickSingle(question.id, option.value)}
                  className={clsx(chipBase, value === option.value ? "border-primary bg-primary/15 text-white" : "border-white/12 bg-white/[0.03] text-white/85")}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        );
      })() : null}

      {step?.kind === "whatsapp" ? (
        <div className="flex flex-col gap-4">
          <Title>Pra onde eu te chamo?</Title>
          <Field label="Seu WhatsApp com DDD" id="coach-zap">
            <input id="coach-zap" type="tel" inputMode="tel" value={whatsapp} onChange={(e) => setWhatsapp(e.target.value)} placeholder="(11) 91234-5678" autoComplete="tel" className={inputClass} />
          </Field>
          <Field label="Melhor horário para conversar (opcional)" id="coach-time">
            <input id="coach-time" value={bestTime} onChange={(e) => setBestTime(e.target.value)} placeholder="Ex.: depois das 18h" className={inputClass} />
          </Field>
          <label className="flex items-start gap-3 text-[13px] leading-5 text-white/70">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[#22c55e]" />
            <span>
              Autorizo o Renato a me chamar no WhatsApp sobre a consultoria e o uso destas respostas só para isso (
              <Link href="/politica-de-privacidade" className="underline">política de privacidade</Link>).
            </span>
          </label>
          {error ? <p className="text-sm text-red-300">{error}</p> : null}
          <button
            type="button"
            onClick={submit}
            disabled={sending || whatsapp.replace(/\D/g, "").length < 10}
            className="inline-flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black disabled:opacity-50"
          >
            {sending ? "Enviando..." : "Enviar aplicação"}
          </button>
        </div>
      ) : null}
    </Frame>
  );
}

const inputClass =
  "min-h-12 w-full rounded-2xl border border-white/12 bg-white/[0.04] px-4 text-[15px] text-white placeholder:text-white/35 focus:border-primary/60 focus:outline-none";

function Frame({
  children,
  backHref,
  onBack,
  progress
}: {
  children: React.ReactNode;
  backHref?: string;
  onBack?: () => void;
  progress?: number;
}) {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-5 pb-10">
      <div className="flex min-h-11 items-center justify-between">
        {onBack ? (
          <button type="button" onClick={onBack} className="inline-flex min-h-11 items-center gap-1 text-sm text-white/70">
            <ChevronLeft className="h-4 w-4" /> Voltar
          </button>
        ) : backHref ? (
          <Link href={backHref} className="inline-flex min-h-11 items-center gap-1 text-sm text-white/70">
            <ChevronLeft className="h-4 w-4" /> Voltar
          </Link>
        ) : (
          <span />
        )}
        <span className="text-xs font-semibold uppercase tracking-[0.18em] text-primary">Vagas limitadas</span>
      </div>
      {typeof progress === "number" ? (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${progress}%` }} />
        </div>
      ) : null}
      {children}
    </div>
  );
}

function Title({ children }: { children: React.ReactNode }) {
  return <h2 className="text-[1.35rem] font-bold leading-snug text-white">{children}</h2>;
}

function Field({ label, id, children }: { label: string; id: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-white/75">
        {label}
      </label>
      {children}
    </div>
  );
}

function NextButton({ onClick, disabled, label = "Continuar" }: { onClick: () => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="inline-flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black disabled:opacity-40"
    >
      {label}
    </button>
  );
}
