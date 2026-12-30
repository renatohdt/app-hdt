"use client";

import clsx from "clsx";
import { useCallback, useEffect, useState } from "react";
import type { AdminCoachingPayment } from "@/app/api/admin/coaching/payments/route";
import { parseJsonResponse } from "@/lib/api";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { buildWhatsappLink } from "@/lib/coaching";
import { formatCents, planLabel, type CoachingPlan } from "@/lib/coaching-pricing";

// Bloco "Pagamento" da ficha: cria o link do Stripe, acompanha e para cobranças.

type Payment = AdminCoachingPayment | null;

function when(iso: string | null) {
  return iso ? new Date(iso).toLocaleDateString("pt-BR") : "";
}

function describe(payment: AdminCoachingPayment): { text: string; tone: string } {
  const charges = `${payment.installments_paid} de ${payment.installments_total} cobranças de ${formatCents(payment.charge_cents)} pagas`;
  switch (payment.status) {
    case "pending":
      return { text: `${planLabel(payment.plan)}. Link criado em ${when(payment.created_at)}, aguardando pagamento.`, tone: "text-amber-300" };
    case "paid":
      return payment.plan === "upfront"
        ? { text: `Pago à vista em ${when(payment.paid_at)}: ${formatCents(payment.charge_cents)}.`, tone: "text-primary" }
        : { text: `Tudo pago: ${charges}.`, tone: "text-primary" };
    case "active":
      return { text: `Em dia: ${charges}.`, tone: "text-primary" };
    case "past_due":
      return { text: `A última cobrança falhou. ${charges}. O Stripe tenta de novo sozinho.`, tone: "text-red-300" };
    case "canceled":
      return { text: `Cobranças encerradas: ${charges}.`, tone: "text-white/75" };
    case "refunded":
      return { text: `Pagamento de ${formatCents(payment.charge_cents)} devolvido em ${when(payment.refunded_at)}.`, tone: "text-red-300" };
    default:
      return { text: "", tone: "" };
  }
}

const outline =
  "flex min-h-11 items-center justify-center rounded-xl border border-white/20 px-3 text-sm font-semibold text-white hover:bg-white/[0.05] disabled:opacity-40";
const quiet = "min-h-11 rounded-xl px-3 text-sm text-white/75 hover:bg-white/[0.05] disabled:opacity-40";

export function AdminCoachingPaymentBlock({
  applicationId,
  firstName,
  whatsapp,
  onChanged
}: {
  applicationId: string;
  firstName: string;
  whatsapp: string;
  /** Pagou, parou ou mudou de etapa: a visão geral precisa recarregar. */
  onChanged: () => void;
}) {
  const [payment, setPayment] = useState<Payment | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  const call = useCallback(async (url: string, init?: RequestInit): Promise<Payment> => {
    const response = await fetchWithAuth(url, init);
    const result = await parseJsonResponse<{ data?: { payment: Payment }; error?: string }>(response);
    if (!response.ok || !result.data) throw new Error(result.error ?? "Algo deu errado. Tente de novo.");
    return result.data.payment;
  }, []);

  useEffect(() => {
    let active = true;
    call(`/api/admin/coaching/payments?application_id=${applicationId}`)
      .then((next) => active && setPayment(next))
      .catch((e) => active && setMessage({ text: e instanceof Error ? e.message : "Não foi possível carregar.", error: true }));
    return () => {
      active = false;
    };
  }, [applicationId, call]);

  async function run(method: "POST" | "PATCH", body: Record<string, unknown>, done: (next: Payment) => string | null) {
    setBusy(true);
    setMessage(null);
    try {
      const next = await call("/api/admin/coaching/payments", {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      setPayment(next);
      setConfirmStop(false);
      const text = done(next);
      if (text) setMessage({ text });
      onChanged();
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Algo deu errado. Tente de novo.", error: true });
    } finally {
      setBusy(false);
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setMessage({ text: "Link copiado." });
    } catch {
      setMessage({ text: url });
    }
  }

  const running = payment?.status === "active" || payment?.status === "past_due";
  // Primeira cobrança, ou renovação depois que o pagamento anterior já virou plano.
  const canCharge =
    payment === null || payment?.status === "canceled" || payment?.status === "refunded" || (payment?.status === "paid" && Boolean(payment.client_id));
  const info = payment ? describe(payment) : null;
  const chargeMessage = payment?.payment_url
    ? `Oi ${firstName}, aqui é o Renato! Este é o link para confirmar sua vaga na consultoria (${payment.plan === "upfront" ? `à vista ${formatCents(payment.charge_cents)}, no PIX ou cartão` : `${planLabel(payment.plan)} no cartão, total de ${formatCents(payment.charge_cents * payment.installments_total)}`}): ${payment.payment_url}`
    : "";

  return (
    <section aria-label="Pagamento" className="space-y-3 rounded-2xl border border-white/10 bg-black/20 p-4">
      <h3 className="text-sm font-semibold text-white">Pagamento</h3>
      {payment === undefined ? (message ? null : <p className="text-sm text-white/65">Carregando...</p>) : null}
      {info ? <p className={clsx("text-[13.5px] leading-5", info.tone)}>{info.text}</p> : null}
      {payment?.refunded_at && payment.status !== "refunded" ? (
        <p className="text-[13px] text-amber-300">Houve uma devolução em {when(payment.refunded_at)}.</p>
      ) : null}

      {payment?.status === "pending" && payment.payment_url ? (
        <>
          <a
            href={buildWhatsappLink(whatsapp, chargeMessage)}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-11 items-center justify-center rounded-xl bg-primary px-4 text-sm font-bold text-black"
          >
            Enviar cobrança no WhatsApp
          </a>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => copy(payment.payment_url!)} className={outline}>
              Copiar link
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => run("PATCH", { id: payment.id, action: "refresh" }, (next) => (next?.status === "pending" ? "O Stripe ainda não confirmou o pagamento." : "Pagamento confirmado!"))}
              className={outline}
            >
              Conferir pagamento
            </button>
          </div>
          <button type="button" disabled={busy} onClick={() => run("PATCH", { id: payment.id, action: "void" }, () => "Link cancelado.")} className={quiet}>
            Cancelar este link
          </button>
        </>
      ) : null}

      {canCharge ? (
        <>
          <p className="text-[13px] text-white/70">{payment ? "Cobrar de novo:" : "Crie o link e mande no WhatsApp. Quando a pessoa pagar, ela vira aluna sozinha."}</p>
          <div className="grid gap-2">
            {(["upfront", "installments"] as CoachingPlan[]).map((plan) => (
              <button
                key={plan}
                type="button"
                disabled={busy}
                onClick={() => run("POST", { application_id: applicationId, plan }, () => "Link criado. Agora é só enviar.")}
                className={outline}
              >
                {planLabel(plan)}
                <span className="ml-1.5 font-normal text-white/65">{plan === "upfront" ? "(PIX ou cartão)" : "(cartão, por mês)"}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}

      {running ? (
        confirmStop ? (
          <div className="space-y-2">
            <p className="text-[13px] leading-5 text-white/85">As próximas cobranças não acontecem mais. O que já foi pago não é devolvido, e o treino continua liberado até você encerrar.</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => run("PATCH", { id: payment!.id, action: "stop" }, () => "Cobranças encerradas.")}
                className="min-h-11 rounded-xl bg-red-500/20 px-4 text-sm font-semibold text-red-200 disabled:opacity-40"
              >
                Sim, parar cobranças
              </button>
              <button type="button" onClick={() => setConfirmStop(false)} className={quiet}>
                Voltar
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => run("PATCH", { id: payment!.id, action: "refresh" }, () => "Atualizado com o Stripe.")} className={outline}>
              Conferir no Stripe
            </button>
            <button type="button" onClick={() => setConfirmStop(true)} className="min-h-11 rounded-xl px-3 text-sm text-red-300 hover:bg-white/[0.05]">
              Parar cobranças
            </button>
          </div>
        )
      ) : null}

      {message ? (
        <p role="status" className={clsx("break-words text-[13px]", message.error ? "text-red-300" : "text-primary")}>
          {message.text}
        </p>
      ) : null}
    </section>
  );
}
