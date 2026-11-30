"use client";

import { UpsellModal } from "@/components/upsell-modal";
import { CancellationSurvey } from "@/components/cancellation-survey";
import { useState } from "react";
import { Check, ChevronRight, CreditCard, ExternalLink, Lock, Mail } from "lucide-react";
import { PremiumBadge } from "@/components/premium-badge";
import type { SubscriptionSummary } from "@/components/use-subscription";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { trackEvent } from "@/lib/analytics-client";
import { avatarSrc } from "@/lib/avatar";
import { getWebPricePerDayLabel } from "@/lib/premium-pricing";
import { useStripeCheckout } from "@/lib/use-stripe-checkout";

// PIX anual: o botão de renovar aparece nos últimos dias de validade.
const PIX_RENEW_WINDOW_DAYS = 30;

// Páginas oficiais de assinaturas de cada loja (o cancelamento/troca de plano
// de quem assinou pela loja só pode ser feito lá — regra da Apple e do Google).
const APP_STORE_SUBSCRIPTIONS_URL = "https://apps.apple.com/account/subscriptions";
const PLAY_STORE_SUBSCRIPTIONS_URL =
  "https://play.google.com/store/account/subscriptions?package=com.horadotreino.app";

const PREMIUM_BENEFITS = [
  "Evolução de carga em gráfico",
  "Minha semana (planejador de treinos)",
  "Programas e substituições ilimitados",
  "Sem anúncios"
];

// Uso do plano grátis, mostrado no card do Perfil (medidores + gancho do gráfico).
export type FreePlanUsage = {
  programsUsed: number;
  programsLimit: number;
  // null quando não dá pra saber (sem treino salvo no aparelho) → medidor some.
  replacementsUsed: number | null;
  replacementsLimit: number;
  weightIncreases: number;
};

function UsageMeter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const reached = used >= limit;
  const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  return (
    <div>
      <div className="flex items-center justify-between text-[13px]">
        <span className="text-white/80">{label}</span>
        <span className={reached ? "font-semibold text-premium" : "text-white/60"}>
          {Math.min(used, limit)} de {limit}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 rounded-full bg-white/8">
        <div className={`h-1.5 rounded-full ${reached ? "bg-premium" : "bg-white/50"}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

type Props = {
  subscription: SubscriptionSummary | null;
  // Só no card do Perfil para o Free.
  usage?: FreePlanUsage | null;
  isNative: boolean;
  formatDate: (iso: string) => string;
  // Abre o portal do Stripe (site) — já existe na página de perfil.
  onManageStripe: () => void;
  isManagingStripe: boolean;
};

export function getPlanLabel(sub: SubscriptionSummary) {
  switch (sub.source) {
    case "app_store":
      return "Premium · App Store";
    case "play_store":
      return "Premium · Google Play";
    case "referral":
      return "Premium cortesia";
    case "program":
      return "Premium do seu programa";
    case "pix":
      return "Premium Anual · PIX";
    default:
      return sub.plan === "annual" ? "Premium Anual" : "Premium Mensal";
  }
}

function openExternal(url: string) {
  // No app (Capacitor) links externos abrem no navegador/loja do sistema.
  window.open(url, "_blank", "noopener,noreferrer");
}

export function SubscriptionCard({ subscription, usage, isNative, formatDate, onManageStripe, isManagingStripe }: Props) {
  // Popup padrão de assinatura (planos + pagamento direto).
  const [upsellReason, setUpsellReason] = useState<"profile_card" | "referral_courtesy" | null>(null);
  const upsellModal = upsellReason ? <UpsellModal reason={upsellReason} onClose={() => setUpsellReason(null)} /> : null;

  // Estado local da assinatura Stripe (cancelar/reativar dentro do app).
  const [cancelAtPeriodEnd, setCancelAtPeriodEnd] = useState(subscription?.cancelAtPeriodEnd ?? false);
  const [cancelsAt, setCancelsAt] = useState(subscription?.cancelsAt ?? null);
  const [renewsAt, setRenewsAt] = useState(subscription?.renewsAt ?? null);
  // Fluxo de cancelamento: botão → "Tem certeza?" → questionário → cancelamento real.
  const [cancelStep, setCancelStep] = useState<"idle" | "confirm" | "survey">("idle");
  // Lojas: depois do questionário a pessoa vai para a loja concluir o cancelamento.
  const [sentToStore, setSentToStore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // PIX anual: renovar (+12 meses) pelo mesmo checkout do site.
  const pixRenew = useStripeCheckout("profile_pix_renew");

  // App + Stripe: pedir o link de troca de cartão por e-mail.
  const [cardEmailState, setCardEmailState] = useState<"idle" | "sending" | "sent" | "already">("idle");

  async function requestCardUpdateEmail() {
    if (cardEmailState === "sending") return;
    setCardEmailState("sending");
    setError(null);
    try {
      const response = await fetchWithAuth("/api/stripe/portal-email", { method: "POST" });
      const json = (await response.json().catch(() => null)) as
        | { data?: { sent?: boolean; alreadySent?: boolean }; error?: string }
        | null;
      if (!response.ok) throw new Error(json?.error ?? "Não foi possível enviar o e-mail agora.");
      setCardEmailState(json?.data?.alreadySent ? "already" : "sent");
      trackEvent("cta_click", null, { source: "card_update_email" });
    } catch (err) {
      setCardEmailState("idle");
      setError(err instanceof Error ? err.message : "Erro de conexão. Tente novamente.");
    }
  }

  // ── Plano Gratuito ──────────────────────────────────────────────────────
  if (!subscription?.isPremium && usage) {
    // Versão com medidores: mostra o quanto do grátis a pessoa já usou.
    return (
      <div className="space-y-3.5">
        <div className="flex items-center justify-between gap-3">
          <span className="text-[13px] font-semibold text-white/75">Plano Gratuito</span>
          <PremiumBadge size="xs" />
        </div>
        <div className="space-y-2.5">
          <UsageMeter label="Programas com evolução" used={usage.programsUsed} limit={usage.programsLimit} />
          {usage.replacementsUsed !== null ? (
            <UsageMeter label="Trocas de exercício" used={usage.replacementsUsed} limit={usage.replacementsLimit} />
          ) : null}
        </div>
        <div className="flex items-center gap-2.5 rounded-xl bg-white/[0.04] px-3 py-2.5">
          <Lock className="h-4 w-4 shrink-0 text-premium" />
          <p className="text-[13px] leading-snug text-white/70">
            {usage.weightIncreases > 0 ? (
              <>
                Você já aumentou carga <b className="text-white">{usage.weightIncreases} {usage.weightIncreases === 1 ? "vez" : "vezes"}</b>. Seu gráfico de evolução está pronto.
              </>
            ) : (
              "Registre suas cargas e veja sua evolução em gráfico no Premium."
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            trackEvent("cta_click", null, { source: "profile_card_open" });
            setUpsellReason("profile_card");
          }}
          className="premium-shine flex w-full items-center justify-center gap-1.5 rounded-2xl bg-gradient-to-r from-premium to-premiumStrong py-3 text-sm font-black text-[#2b1d00] transition hover:opacity-95 active:scale-[0.99]"
        >
          {isNative ? "Conhecer o Premium" : `Liberar tudo por ${getWebPricePerDayLabel("annual")}/dia`}
          <ChevronRight className="h-4 w-4" strokeWidth={2.75} />
        </button>
        {upsellModal}
        <p className="text-center text-[11px] text-white/35">Menos que uma dose de whey por dia (e bem mais gostoso 😄)</p>
      </div>
    );
  }

  if (!subscription?.isPremium) {
    return (
      <div className="mt-3 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <span className="inline-flex items-center rounded-full border border-white/15 bg-white/5 px-3 py-1 text-[12px] font-semibold text-white/60">
            Gratuito
          </span>
          <PremiumBadge size="xs" />
        </div>
        <p className="text-[13px] leading-relaxed text-white/55">
          Libere evolução de carga, Minha semana, programas ilimitados e treine sem anúncios.
        </p>
        <button
          type="button"
          onClick={() => {
            trackEvent("cta_click", null, { source: "profile_card_open" });
            setUpsellReason("profile_card");
          }}
          className="premium-shine flex w-full items-center justify-center gap-1.5 rounded-2xl bg-gradient-to-r from-premium to-premiumStrong py-3 text-sm font-black text-[#2b1d00] transition hover:opacity-95 active:scale-[0.99]"
        >
          Conhecer o Premium
          <ChevronRight className="h-4 w-4" strokeWidth={2.75} />
        </button>
        {upsellModal}
        <p className="text-center text-[11px] text-white/35">
          {isNative
            ? "Menos que uma dose de whey por dia (e bem mais gostoso 😄)"
            : `${getWebPricePerDayLabel("annual")} por dia: menos que uma dose de whey 😄`}
        </p>
      </div>
    );
  }

  const source = subscription.source ?? (subscription.manageable ? "stripe" : "program");

  async function runStripeAction(action: "cancel" | "reactivate") {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchWithAuth("/api/stripe/manage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action })
      });
      const json = (await response.json().catch(() => null)) as
        | { data?: { cancelAtPeriodEnd?: boolean; cancelsAt?: string | null; renewsAt?: string | null }; error?: string }
        | null;
      if (!response.ok) {
        throw new Error(json?.error ?? "Não foi possível atualizar sua assinatura.");
      }
      const d = json?.data ?? {};
      setCancelAtPeriodEnd(Boolean(d.cancelAtPeriodEnd));
      setCancelsAt(d.cancelsAt ?? null);
      setRenewsAt(d.renewsAt ?? null);
      setCancelStep("idle");
      trackEvent("cta_click", null, { source: action === "cancel" ? "subscription_cancel" : "subscription_reactivate" });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro de conexão. Tente novamente.");
    } finally {
      setLoading(false);
    }
  }

  // PIX anual: quantos dias faltam para vencer.
  const pixDaysLeft =
    source === "pix" && subscription.accessUntil
      ? Math.max(0, Math.ceil((new Date(subscription.accessUntil).getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
      : null;

  // Linha de status (renova / cancela / válido até).
  let statusText: string | null = null;
  if (source === "stripe") {
    if (cancelAtPeriodEnd && cancelsAt) statusText = `⚠️ Cancelada — você mantém o Premium até ${formatDate(cancelsAt)}`;
    else if (renewsAt) statusText = `Renova em ${formatDate(renewsAt)}`;
  } else if (source === "app_store" || source === "play_store") {
    if (subscription.accessUntil) statusText = `Período atual até ${formatDate(subscription.accessUntil)}`;
  } else if (source === "pix") {
    if (subscription.accessUntil) statusText = `Válido até ${formatDate(subscription.accessUntil)} · pagamento único, sem renovação automática`;
  } else if (source === "referral") {
    if (subscription.accessUntil) statusText = `Ativo até ${formatDate(subscription.accessUntil)}`;
  } else if (source === "program") {
    statusText = "Incluso enquanto seu programa estiver ativo";
  }

  // Botão "Cancelar assinatura" → "Tem certeza?" → questionário.
  // Usado pelo Stripe (app e web) e pelas lojas; só muda o passo final (onDone).
  function renderCancelFlow(opts: { periodEnd: string | null; submitLabel: string; onDone: () => void | Promise<void> }) {
    if (cancelStep === "survey") {
      return <CancellationSurvey submitLabel={opts.submitLabel} onDone={opts.onDone} busy={loading} />;
    }

    if (cancelStep === "confirm") {
      return (
        <CancelConfirmCard
          periodEndLabel={opts.periodEnd ? formatDate(opts.periodEnd) : null}
          onKeep={() => setCancelStep("idle")}
          onConfirm={() => setCancelStep("survey")}
        />
      );
    }

    return (
      <button
        type="button"
        onClick={() => setCancelStep("confirm")}
        className="w-full rounded-2xl border border-white/10 bg-white/5 py-3 text-sm font-semibold text-white/60 transition hover:bg-white/10 hover:text-white"
      >
        Cancelar assinatura
      </button>
    );
  }

  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <PremiumBadge size="xs" />
        <span className="text-[14px] font-bold text-white">{getPlanLabel(subscription)}</span>
      </div>

      {statusText ? <p className="text-[13px] text-white/55">{statusText}</p> : null}

      {/* Benefícios: lembrar o valor do que a pessoa tem reduz cancelamento. */}
      <ul className="space-y-1.5 rounded-2xl border border-premium/15 bg-premium/[0.04] px-3.5 py-3">
        {PREMIUM_BENEFITS.map((benefit) => (
          <li key={benefit} className="flex items-center gap-2 text-[13px] text-white/70">
            <Check className="h-3.5 w-3.5 shrink-0 text-premium" strokeWidth={3} />
            {benefit}
          </li>
        ))}
      </ul>

      {error ? <p className="text-[13px] text-red-400">{error}</p> : null}

      {/* ── Ações conforme a origem do Premium ── */}
      {source === "stripe" && !isNative ? (
        <button
          type="button"
          onClick={onManageStripe}
          disabled={isManagingStripe}
          className="inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm font-semibold text-white/75 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
        >
          {isManagingStripe ? (
            <>
              <span className="h-3.5 w-3.5 animate-spin rounded-full border border-white/20 border-t-white/70" />
              Abrindo...
            </>
          ) : (
            <>
              <CreditCard className="h-4 w-4" />
              Atualizar forma de pagamento
            </>
          )}
        </button>
      ) : null}

      {/* PIX anual: renovar nos últimos 30 dias (soma +12 meses ao fim do período).
          No app só texto, sem link (regra das lojas). */}
      {source === "pix" && pixDaysLeft !== null && pixDaysLeft <= PIX_RENEW_WINDOW_DAYS ? (
        isNative ? (
          <p className="rounded-2xl border border-premium/20 bg-premium/[0.06] px-4 py-3 text-[13px] leading-snug text-white/75">
            Seu Premium vence em {pixDaysLeft} {pixDaysLeft === 1 ? "dia" : "dias"}. Para renovar, entre em app.horadotreino.com.br pelo navegador.
          </p>
        ) : (
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => {
                trackEvent("cta_click", null, { source: "profile_pix_renew" });
                if (!pixRenew.loading) void pixRenew.startCheckout("annual", "pix");
              }}
              disabled={pixRenew.loading}
              className="premium-shine w-full rounded-2xl bg-gradient-to-r from-premium to-premiumStrong py-3 text-sm font-black text-[#2b1d00] transition hover:opacity-95 disabled:opacity-50"
            >
              {pixRenew.loading ? "Abrindo pagamento..." : "Renovar com PIX · +12 meses"}
            </button>
            <p className="text-center text-[11px] text-white/45">
              Vence em {pixDaysLeft} {pixDaysLeft === 1 ? "dia" : "dias"}. Os 12 meses novos começam depois do período atual.
            </p>
            {pixRenew.error ? <p className="text-[13px] text-red-400">{pixRenew.error}</p> : null}
          </div>
        )
      ) : null}

      {/* App + Stripe: o portal não abre dentro do app (regra das lojas).
          Enviamos por e-mail um link que abre o portal no navegador. */}
      {source === "stripe" && isNative ? (
        cardEmailState === "sent" || cardEmailState === "already" ? (
          <div className="flex items-start gap-2.5 rounded-2xl border border-primary/25 bg-primary/10 px-4 py-3">
            <Mail className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <p className="text-[13px] leading-snug text-white/80">
              {cardEmailState === "sent"
                ? "Enviamos um link para o seu e-mail. Abra pelo navegador para trocar o cartão."
                : "Já enviamos o link há pouco. Confira seu e-mail (e a caixa de spam)."}
            </p>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void requestCardUpdateEmail()}
            disabled={cardEmailState === "sending"}
            className="inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm font-semibold text-white/75 transition hover:bg-white/10 hover:text-white disabled:opacity-50"
          >
            <Mail className="h-4 w-4" />
            {cardEmailState === "sending" ? "Enviando..." : "Receber link para trocar o cartão"}
          </button>
        )
      ) : null}

      {/* Stripe (app e web): cancelar/reativar direto pelo nosso servidor. */}
      {source === "stripe" && subscription.manageable ? (
        cancelAtPeriodEnd ? (
          <button
            type="button"
            onClick={() => void runStripeAction("reactivate")}
            disabled={loading}
            className="premium-shine w-full rounded-2xl bg-gradient-to-r from-premium to-premiumStrong py-3 text-sm font-black text-[#2b1d00] transition hover:opacity-95 disabled:opacity-50"
          >
            {loading ? "Reativando..." : "Reativar assinatura"}
          </button>
        ) : (
          renderCancelFlow({
            periodEnd: renewsAt,
            submitLabel: "Enviar e cancelar assinatura",
            onDone: () => runStripeAction("cancel")
          })
        )
      ) : null}

      {/* Lojas: o cancelamento só pode ser concluído na App Store / Google Play. */}
      {source === "app_store" || source === "play_store" ? (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => openExternal(source === "app_store" ? APP_STORE_SUBSCRIPTIONS_URL : PLAY_STORE_SUBSCRIPTIONS_URL)}
            className="inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm font-semibold text-white/75 transition hover:bg-white/10 hover:text-white"
          >
            <ExternalLink className="h-4 w-4" />
            {source === "app_store" ? "Gerenciar na App Store" : "Gerenciar no Google Play"}
          </button>
          {sentToStore ? (
            <p className="text-center text-[12px] leading-snug text-white/50">
              Abrimos a página de assinaturas da {source === "app_store" ? "App Store" : "Google Play"}. O
              cancelamento é concluído por lá.
            </p>
          ) : (
            renderCancelFlow({
              periodEnd: subscription.accessUntil ?? null,
              submitLabel: `Enviar e ir para ${source === "app_store" ? "a App Store" : "o Google Play"}`,
              onDone: () => {
                openExternal(source === "app_store" ? APP_STORE_SUBSCRIPTIONS_URL : PLAY_STORE_SUBSCRIPTIONS_URL);
                setCancelStep("idle");
                setSentToStore(true);
                trackEvent("cta_click", null, { source: "subscription_cancel_store_redirect" });
              }
            })
          )}
        </div>
      ) : null}

      {source === "referral" ? (
        <button
          type="button"
          onClick={() => {
            trackEvent("cta_click", null, { source: "profile_referral_open" });
            setUpsellReason("referral_courtesy");
          }}
          className="w-full rounded-2xl border border-premium/30 bg-premium/10 py-3 text-sm font-bold text-premium transition hover:bg-premium/15"
        >
          Garantir o Premium depois da cortesia
        </button>
      ) : null}
      {source === "referral" ? upsellModal : null}
    </div>
  );
}

/** Passo "Tem certeza?" do cancelamento, com o Renato triste. Exportado para a página /dev/avatar. */
export function CancelConfirmCard({
  periodEndLabel,
  onKeep,
  onConfirm
}: {
  periodEndLabel: string | null;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.03] p-3.5">
      <div className="flex items-start gap-3">
        <img src={avatarSrc("triste")} alt="Renato triste" className="-ml-1 -mt-1 h-auto w-[88px] shrink-0" />
        <div className="min-w-0 pt-1">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-primary/90">Renato</span>
          <p className="mt-0.5 text-[13px] font-semibold text-white">Poxa, já vai? Ao cancelar você perde:</p>
        </div>
      </div>
      <ul className="space-y-1">
        {PREMIUM_BENEFITS.map((benefit) => (
          <li key={benefit} className="text-[12.5px] text-white/55">
            ✕ {benefit}
          </li>
        ))}
      </ul>
      <p className="text-[12px] text-white/45">
        Você mantém o Premium até o fim do período já pago{periodEndLabel ? ` (${periodEndLabel})` : ""}.
      </p>
      <button
        type="button"
        onClick={onKeep}
        className="w-full rounded-2xl bg-gradient-to-r from-premium to-premiumStrong py-3 text-sm font-black text-[#2b1d00] transition hover:opacity-95"
      >
        Manter meu Premium
      </button>
      <button
        type="button"
        onClick={onConfirm}
        className="w-full rounded-2xl py-2.5 text-sm font-semibold text-red-400/90 transition hover:bg-red-500/10"
      >
        Quero cancelar
      </button>
    </div>
  );
}
