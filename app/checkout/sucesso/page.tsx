"use client";

import { ChevronRight } from "lucide-react";
import { avatarSrc } from "@/lib/avatar";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";
import { trackEvent } from "@/lib/analytics-client";
import { trackEvent as trackGA4, trackGoogleAdsPurchase } from "@/lib/analytics";
import { supabase } from "@/lib/supabase";
import { BrandFooter } from "@/components/brand-footer";
import { trackOpenAiPurchase } from "@/lib/openai-pixel";

// Dispara eventos de conversão uma única vez após o pagamento.
// Serve tanto para assinatura (plan mensal/anual) quanto para compra de programa.
// Google Ads: pega o e-mail do usuário logado (para as conversões otimizadas) e envia a compra.
// Se não conseguir o e-mail, envia mesmo assim.
async function sendGoogleAdsPurchase(value: number, transactionId: string) {
  let email: string | null = null;
  try {
    if (supabase) {
      const { data } = await supabase.auth.getSession();
      email = data.session?.user?.email ?? null;
    }
  } catch {
    // Sem sessão: segue sem e-mail.
  }
  trackGoogleAdsPurchase({ value, currency: "BRL", transactionId, email });
}

function fireConversionEvents(plan: string | null, isProgram: boolean, sessionId: string | null) {
  if (isProgram) {
    // Compra de programa (pagamento único). Registra internamente para o
    // dashboard de analytics; o valor monetário exato pode ser adicionado
    // futuramente via parâmetro na URL de sucesso.
    trackEvent("purchase", null, { type: "program" });
    // OpenAI (anúncios do ChatGPT) — compra concluída (web only, no-op se ausente).
    trackOpenAiPurchase({ currency: "BRL", contentName: "Programa" });
    return;
  }

  const isAnnual = plan === "annual";
  const value = isAnnual ? 118.8 : 14.9;
  // ID único da compra: o session_id do Stripe. Assim a mesma venda não conta duas vezes.
  const transactionId = sessionId ?? `sub_${Date.now()}`;
  const planLabel = isAnnual ? "annual" : "monthly";

  // GA4 — evento padrão de e-commerce "purchase"
  trackGA4("purchase", {
    transaction_id: transactionId,
    value,
    currency: "BRL",
    item_id: `premium_${planLabel}`,
    item_name: `Hora do Treino Premium ${isAnnual ? "Anual" : "Mensal"}`,
    item_category: "subscription",
    quantity: 1,
  });

  // Google Ads — conversão direta "Compra Premium (site) - tag Ads"
  void sendGoogleAdsPurchase(value, transactionId);

  // Evento interno do app (para o dashboard de analytics do admin)
  trackEvent("purchase", null, { plan: planLabel, value });

  // Meta Pixel — evento padrão "Purchase"
  if (typeof window !== "undefined" && typeof window.fbq === "function") {
    window.fbq("track", "Purchase", {
      value,
      currency: "BRL",
      content_name: `Premium ${isAnnual ? "Anual" : "Mensal"}`,
      content_type: "product",
    });
  }

  // OpenAI (anúncios do ChatGPT) — compra concluída. amount em CENTAVOS (inteiro).
  // Web only: no-op se o pixel não estiver carregado (app nativo/sem consentimento).
  trackOpenAiPurchase({
    amountCents: Math.round(value * 100),
    currency: "BRL",
    contentName: `Premium ${isAnnual ? "Anual" : "Mensal"}`,
  });
}

const PURCHASE_TRACKED_STORAGE_PREFIX = "hora-do-treino-purchase-tracked";

// Retorna true se essa compra já foi registrada neste aparelho; senão marca agora.
function wasPurchaseAlreadyTracked(sessionId: string) {
  const storageKey = `${PURCHASE_TRACKED_STORAGE_PREFIX}:${sessionId}`;
  try {
    if (window.localStorage.getItem(storageKey)) {
      return true;
    }
    window.localStorage.setItem(storageKey, new Date().toISOString());
  } catch {
    // Sem acesso ao storage: segue e registra (melhor contar do que perder a venda).
  }
  return false;
}

function SuccessContent() {
  const searchParams = useSearchParams();
  const plan = searchParams.get("plan");
  const isProgram = Boolean(searchParams.get("program"));
  const sessionId = searchParams.get("session_id");
  // PIX anual (pagamento único de 12 meses).
  const isPix = searchParams.get("pix") === "1";
  const firedRef = useRef(false);

  useEffect(() => {
    // Garante que os eventos disparam apenas uma vez mesmo em StrictMode
    if (firedRef.current) {
      return;
    }
    firedRef.current = true;

    // Se a pessoa recarregar ou voltar a esta página, a mesma compra não pode
    // ser contada de novo (GA4, Meta Pixel, OpenAI e PostHog). Usamos o
    // session_id do Stripe, que é único por pagamento.
    if (sessionId && wasPurchaseAlreadyTracked(sessionId)) {
      return;
    }

    fireConversionEvents(plan, isProgram, sessionId);
  }, [plan, isProgram, sessionId]);

  return (
    <main className="flex min-h-screen min-h-[100dvh] flex-col items-center justify-center bg-spotlight px-4 py-12">
      <div className="mx-auto w-full max-w-sm text-center">
        {/* Rosto do Renato (mesmo avatar usado no app) */}
        <div className="mb-5 flex justify-center">
          <img src={avatarSrc("joinha")} alt="" className="h-auto w-[132px]" />
        </div>

        {/* Mensagem principal — genérica para assinatura e programa */}
        <h1 className="text-2xl font-bold tracking-tight text-white">Pagamento confirmado</h1>
        <p className="mt-2 text-sm leading-relaxed text-white/60">
          {isPix
            ? "PIX recebido. Seu Premium vale por 12 meses. Se ainda aparecer o plano gratuito, espere alguns segundos e atualize."
            : "Tudo certo, seu acesso já está liberado. Agora é comigo: abra seu treino e bora começar."}
        </p>

        {/* CTA */}
        <Link
          href="/dashboard"
          className="mt-8 flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-primary to-primaryStrong px-5 py-4 text-sm font-bold text-black shadow-glow transition hover:opacity-95 active:scale-[0.99]"
        >
          Ir para meu treino
          <ChevronRight size={16} strokeWidth={2.5} />
        </Link>

        <p className="mt-5 text-xs text-white/30">
          Você receberá um recibo por e-mail. Gerencie sua conta em{" "}
          <Link href="/perfil" className="underline hover:text-white/50">
            Perfil
          </Link>
          .
        </p>

        <BrandFooter className="mt-10" />
      </div>
    </main>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense>
      <SuccessContent />
    </Suspense>
  );
}
