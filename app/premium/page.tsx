"use client";

import clsx from "clsx";
import { Check, ChevronLeft, Lock, Shield, Sparkles, X, Zap } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { trackEvent } from "@/lib/analytics-client";
import { trackMetaInitiateCheckout } from "@/lib/facebook-pixel";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { useNativePlatform } from "@/lib/is-native-app";
import { BrandFooter } from "@/components/brand-footer";
import { IosPremiumPurchase } from "@/components/ios-premium-purchase";
import { getWebPricePerDayLabel, WEB_PREMIUM_PRICES } from "@/lib/premium-pricing";

type Plan = "annual" | "monthly";

// Tabela comparativa Free vs Premium
const COMPARISON = [
  { label: "Evolução de programa de treino com IA",          free: false,         premium: true          },
  { label: "Métodos de treino",                             free: "1 método",    premium: "Combináveis" },
  { label: "Treino Extra",                                   free: false,         premium: "5 por mês"   },
  { label: "Substituições de exercício",                    free: "2 por plano", premium: "Ilimitadas" },
  { label: "Gerador de treino",                             free: "2 programas", premium: "Ilimitados"  },
  { label: "Locais de treino", free: "1 local", premium: "2 ou mais" },
  { label: "Planejamento semanal com day off",               free: "Básico",      premium: "Personalizado" },
  { label: "Evolução de carga por exercício",               free: "Destaque",    premium: "Gráficos"    },
  { label: "Experiência sem anúncios",                      free: false,         premium: true          },
  { label: "Treino completo com IA",                        free: true,          premium: true          },
  { label: "Controle de carga e frequência de treino",      free: true,          premium: true          },
  { label: "Conquistas e Cronômetro",                       free: true,          premium: true          },
  { label: "Edição de perfil para ajuste de treino",        free: true,          premium: true          },
];

function CellValue({ value, isPremium }: { value: boolean | string; isPremium?: boolean }) {
  if (value === true)  return <Check size={isPremium ? 20 : 16} className={clsx("mx-auto", isPremium ? "text-primary" : "text-white/50")} strokeWidth={3} />;
  if (value === false) return <X     size={14} className="mx-auto text-white/20" strokeWidth={2} />;
  return (
    <span className={clsx(isPremium ? "text-sm font-bold" : "text-xs font-semibold", isPremium ? "text-primary" : "text-white/60")}>
      {value}
    </span>
  );
}


function PremiumPageContent() {
  const searchParams = useSearchParams();
  const router = useRouter();

  // Volta para a tela anterior. Se a pessoa chegou por link direto ou voltou
  // do checkout (Stripe/login), não há "anterior" útil: vai para a home.
  function handleBack() {
    const cameFromCheckoutFlow =
      searchParams.get("canceled") || searchParams.get("checkout") || searchParams.get("auth");
    if (!cameFromCheckoutFlow && typeof window !== "undefined" && window.history.length > 1) {
      router.back();
      return;
    }
    router.push("/dashboard");
  }
  const canceled = searchParams.get("canceled") === "true";

  const platform = useNativePlatform();
  const isNative = platform !== "web";
  const [selectedPlan, setSelectedPlan] = useState<Plan>("annual");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [interested, setInterested] = useState(false);
  const trackedRef = useRef(false);
  const autoCheckoutRef = useRef(false);

  useEffect(() => {
    if (!trackedRef.current) {
      trackedRef.current = true;
      trackEvent("premium_page_view");
    }
  }, []);

  useEffect(() => {
    // Retoma o checkout automaticamente quando o usuário acabou de logar e
    // voltou pra cá com ?checkout=<plano>. A trava garante que rode só uma vez.
    if (autoCheckoutRef.current || isNative) return;
    const resumePlan = searchParams.get("checkout");
    if (resumePlan === "annual" || resumePlan === "monthly") {
      autoCheckoutRef.current = true;
      setSelectedPlan(resumePlan);
      void handleCheckout(resumePlan, resumePlan === "annual" && searchParams.get("pix") === "1" ? "pix" : "card");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, isNative]);

  function handleInterest() {
    trackEvent("premium_interest", null, { source: "app" });
    setInterested(true);
    // Registra o interesse e envia por e-mail (Resend) como assinar pelo site.
    // "fire-and-forget": não travamos a tela do usuário esperando a resposta.
    void fetchWithAuth("/api/interest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "premium" }),
    }).catch(() => {});
  }

  // method "pix": só no anual — pagamento único de 12 meses (sem renovação).
  async function handleCheckout(planOverride?: Plan, method: "card" | "pix" = "card") {
    // Segurança: dentro do app nativo não iniciamos pagamento externo (regra das lojas).
    if (isNative) return;

    const plan = planOverride ?? selectedPlan;

    setError(null);
    setLoading(true);

    const value = WEB_PREMIUM_PRICES[plan];
    trackEvent("checkout_started", null, { plan, value, method });
    trackMetaInitiateCheckout({ value, currency: "BRL", content_name: `Premium ${plan}` });

    try {
      const response = await fetchWithAuth("/api/stripe/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan, method }),
      });

      // Não logado: manda pro cadastro guardando o plano, e retoma o checkout do
      // MESMO plano assim que a pessoa voltar (via ?checkout=<plano>).
      // A trava anti-loop usa ?auth=1 (só adicionado por nós ao redirecionar),
      // e NÃO o ?checkout=, que também vem direto da landing.
      if (response.status === 401) {
        const alreadyReturnedFromAuth = Boolean(searchParams.get("auth"));
        if (!alreadyReturnedFromAuth) {
          // ?conta=1 vem dos e-mails para quem JÁ tem conta (ex.: oferta do site
          // para usuários do app): manda para "Entrar" em vez de "Criar conta".
          const authPage = searchParams.get("conta") === "1" ? "/login" : "/criar-conta";
          const pixParam = method === "pix" ? "&pix=1" : "";
          router.push(`${authPage}?next=${encodeURIComponent(`/premium?checkout=${plan}${pixParam}&auth=1`)}`);
          return;
        }
        // Já voltou da autenticação e ainda deu 401: cai no erro normal (evita loop).
      }

      let data: { data?: { url?: string }; error?: string } | null = null;
      try {
        data = await response.json();
      } catch {
        throw new Error("Não foi possível iniciar o pagamento. Tente novamente em instantes.");
      }

      if (!response.ok || !data?.data?.url) {
        throw new Error(data?.error ?? "Não foi possível iniciar o pagamento. Tente novamente.");
      }

      window.location.href = data.data.url;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Erro de conexão. Verifique sua internet e tente novamente.");
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen min-h-[100dvh] bg-[#080808] px-4 py-8 text-white sm:px-6">
      <div className="mx-auto w-full max-w-lg">

        {/* Voltar: área de toque grande (44px), fixa no topo e afastada do
            entalhe/cantos do celular. Volta para a tela de onde a pessoa veio. */}
        <div className="sticky top-0 z-30 -mx-4 mb-4 bg-[#080808]/85 px-4 pb-2 pt-[max(env(safe-area-inset-top),0.5rem)] backdrop-blur-md sm:-mx-6 sm:px-6">
          <button
            type="button"
            onClick={handleBack}
            className="inline-flex h-11 items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] pl-2.5 pr-4 text-sm font-semibold text-white/80 transition hover:bg-white/10 active:scale-[0.97]"
          >
            <ChevronLeft className="h-5 w-5" strokeWidth={2.5} />
            Voltar
          </button>
        </div>

        {/* Aviso de checkout cancelado */}
        {canceled && !isNative && (
          <div className="mb-6 rounded-2xl border border-yellow-500/20 bg-yellow-500/10 px-4 py-3 text-sm text-yellow-300">
            Pagamento não concluído. Você pode tentar novamente quando quiser.
          </div>
        )}

        {/* Header */}
        <div className="mb-8 text-center">
          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3 py-1.5 text-xs font-semibold text-primary">
            <Sparkles size={12} />
            Hora do Treino Premium
          </div>
          <h1 className="text-3xl font-black tracking-tight">
            Evolua sem limites
          </h1>
          <p className="mt-2 text-sm text-white/50">
            Treinos personalizados que crescem com você.
          </p>
        </div>

        {/* ── Tabela comparativa ── */}
        <div className="mb-8 overflow-hidden rounded-2xl border border-white/10">

          {/* Cabeçalho */}
          <div className="grid grid-cols-3 border-b border-white/10 bg-white/5">
            <div className="px-3 py-3" />
            <div className="flex flex-col items-center justify-center border-l border-white/10 px-2 py-3 text-center">
              <span className="text-[11px] font-bold uppercase tracking-widest text-white/70">Grátis</span>
              <span className="mt-0.5 text-xs font-semibold text-white/50">R$ 0</span>
            </div>
            <div className="relative flex flex-col items-center justify-center border-l border-primary/30 bg-primary/5 px-2 pb-3 pt-7 text-center">
              <span className="absolute top-1.5 left-1/2 -translate-x-1/2 rounded-full bg-primary px-2.5 py-0.5 text-[10px] font-black text-black whitespace-nowrap">
                ✨ PREMIUM
              </span>
              <span className="text-[11px] font-bold uppercase tracking-widest text-primary">Premium</span>
              {!isNative && (
                <span className="mt-0.5 text-xs font-semibold text-primary/90">R$ 9,90<span className="text-[10px] font-normal text-white/60">/mês</span></span>
              )}
            </div>
          </div>

          {/* Linhas */}
          {COMPARISON.map((row, i) => (
            <div
              key={row.label}
              className={`grid grid-cols-3 border-b border-white/5 last:border-0 ${i % 2 === 0 ? "" : "bg-white/[0.02]"}`}
            >
              <div className="flex items-center px-3 py-3 text-xs leading-snug text-white/80">
                {row.label}
              </div>
              <div className="flex items-center justify-center border-l border-white/10 px-2 py-3">
                <CellValue value={row.free} isPremium={false} />
              </div>
              <div className="flex items-center justify-center border-l border-primary/20 bg-primary/[0.03] px-2 py-3">
                <CellValue value={row.premium} isPremium={true} />
              </div>
            </div>
          ))}
        </div>

        {platform === "ios" ? (
          /* ───────── App iOS: compra nativa via RevenueCat (In-App Purchase) ───────── */
          <IosPremiumPurchase />
        ) : platform === "android" ? (
          /* ───────── App Android: compra nativa via RevenueCat (Google Play Billing).
             Se os planos não carregarem, cai no antigo "Tenho interesse". ───────── */
          <IosPremiumPurchase
            fallback={
              <div className="rounded-2xl border border-primary/20 bg-primary/5 p-5 text-center">
                {!interested ? (
                  <>
                    <p className="text-sm leading-relaxed text-white/70">
                      Eu mesmo ativo o seu Premium. Deixe seu interesse que eu te envio
                      por e-mail as novidades e como desbloquear todos os recursos.
                    </p>
                    <button
                      onClick={handleInterest}
                      className="mt-4 flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-primary to-primaryStrong px-5 py-4 text-sm font-bold text-black shadow-glow transition hover:opacity-95 active:scale-[0.99]"
                    >
                      <Zap size={16} strokeWidth={2.5} />
                      Tenho interesse no Premium
                    </button>
                  </>
                ) : (
                  <p className="py-2 text-sm font-semibold text-primary">
                    Recebemos seu interesse! ✨ Em breve entramos em contato por e-mail.
                  </p>
                )}
              </div>
            }
          />
        ) : (
          /* ───────── No navegador: fluxo de assinatura normal ───────── */
          <>
            {/* ── Seletor de plano ── */}
            <p className="mb-3 text-xs font-semibold uppercase tracking-widest text-white/40">
              Escolha seu plano
            </p>
            <div className="mb-6 grid grid-cols-2 gap-3">

              {/* Plano Anual */}
              <button
                onClick={() => setSelectedPlan("annual")}
                className={clsx(
                  "relative flex flex-col items-center rounded-3xl border-2 p-4 transition-all",
                  selectedPlan === "annual"
                    ? "border-primary bg-primary/10 shadow-glow"
                    : "border-white/10 bg-white/5 hover:border-white/20"
                )}
              >
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-primary px-3 py-0.5 text-[10px] font-black text-black whitespace-nowrap">
                  Mais popular
                </span>
                <div className="mt-1 w-full text-center">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-white/50">Anual</p>
                  <p className="mt-1 text-2xl font-black text-white">R$&nbsp;9,90</p>
                  <p className="text-[11px] text-white/40">/mês · R$&nbsp;118,80/ano</p>
                  <p className="mt-1.5 text-[11px] font-bold text-premium">só {getWebPricePerDayLabel("annual")} por dia</p>
                  <p className="mt-0.5 text-[11px] font-semibold text-primary">Economize 33%</p>
                </div>
                {selectedPlan === "annual" && (
                  <div className="mt-3 flex h-5 w-5 items-center justify-center rounded-full bg-primary">
                    <Check size={11} className="text-black" strokeWidth={3} />
                  </div>
                )}
              </button>

              {/* Plano Mensal */}
              <button
                onClick={() => setSelectedPlan("monthly")}
                className={clsx(
                  "flex flex-col items-center rounded-3xl border-2 p-4 transition-all",
                  selectedPlan === "monthly"
                    ? "border-primary bg-primary/10 shadow-glow"
                    : "border-white/10 bg-white/5 hover:border-white/20"
                )}
              >
                <div className="w-full text-center">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-white/50">Mensal</p>
                  <p className="mt-1 text-2xl font-black text-white">R$&nbsp;14,90</p>
                  <p className="text-[11px] text-white/40">/mês</p>
                  <p className="mt-1.5 text-[11px] font-semibold text-white/55">{getWebPricePerDayLabel("monthly")} por dia</p>
                  <p className="mt-0.5 text-[11px] text-white/30">Cartão de crédito</p>
                </div>
                {selectedPlan === "monthly" && (
                  <div className="mt-3 flex h-5 w-5 items-center justify-center rounded-full bg-primary">
                    <Check size={11} className="text-black" strokeWidth={3} />
                  </div>
                )}
              </button>
            </div>

            {/* Erro */}
            {error && (
              <div className="mb-4 rounded-2xl border border-red-500/20 bg-red-500/10 px-4 py-3 text-sm text-red-400">
                {error}
              </div>
            )}

            {/* ── Botão de checkout ── */}
            <button
              onClick={() => handleCheckout()}
              disabled={loading}
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-primary to-primaryStrong px-5 py-4 text-sm font-bold text-black shadow-glow transition hover:opacity-95 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {loading ? (
                <>
                  <span className="h-4 w-4 animate-spin rounded-full border-2 border-black/30 border-t-black" />
                  Redirecionando...
                </>
              ) : (
                <>
                  <Zap size={16} strokeWidth={2.5} />
                  {selectedPlan === "annual" ? "Assinar por R$ 118,80/ano" : "Assinar por R$ 14,90/mês"}
                </>
              )}
            </button>

            {/* Anual: alternativa de pagamento único no PIX */}
            {selectedPlan === "annual" ? (
              <button
                onClick={() => {
                  trackEvent("cta_click", null, { source: "premium_page_pix", plan: "annual" });
                  void handleCheckout("annual", "pix");
                }}
                disabled={loading}
                className="mt-2.5 w-full rounded-2xl border border-white/10 bg-white/[0.04] px-4 py-3 text-sm font-semibold text-white/80 transition hover:bg-white/[0.08] disabled:opacity-50"
              >
                Pagar com PIX · R$ 118,80
                <span className="mt-0.5 block text-[11px] font-normal text-white/45">12 meses de Premium, sem renovação automática</span>
              </button>
            ) : null}

            {/* Garantias */}
            <div className="mt-5 space-y-2.5">
              <div className="flex items-center gap-2.5 text-xs text-white/60">
                <Shield size={13} className="shrink-0 text-primary/70" />
                Pagamento seguro processado pelo Stripe
              </div>
              <div className="flex items-center gap-2.5 text-xs text-white/60">
                <Lock size={13} className="shrink-0 text-primary/70" />
                Seus dados são protegidos com criptografia
              </div>
              <div className="flex items-center gap-2.5 text-xs text-white/60">
                <Check size={13} className="shrink-0 text-primary/70" />
                Garantia de 7 dias — reembolso sem burocracia
              </div>
              <div className="flex items-center gap-2.5 text-xs text-white/60">
                <Check size={13} className="shrink-0 text-primary/70" />
                Cancele quando quiser, sem multas
              </div>
            </div>

            <p className="mt-6 text-center text-xs text-white/50">
              Ao assinar, você concorda com os{" "}
              <Link href="/termos-de-uso" className="underline hover:text-white/40">
                Termos de Uso
              </Link>{" "}
              e{" "}
              <Link href="/politica-de-privacidade" className="underline hover:text-white/40">
                Política de Privacidade
              </Link>
              .
            </p>
          </>
        )}

        <BrandFooter className="mt-10" />
      </div>
    </main>
  );
}

export default function PremiumPage() {
  return (
    <Suspense>
      <PremiumPageContent />
    </Suspense>
  );
}
