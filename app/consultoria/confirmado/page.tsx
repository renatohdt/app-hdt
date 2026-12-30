import type { Metadata } from "next";
import { CoachingConfirmed } from "@/components/coaching-confirmed";
import { confirmCoachingSession, type CoachingConfirmation } from "@/lib/coaching-payments";
import { logError } from "@/lib/server-logger";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

// Página de sucesso da consultoria: o Stripe traz a pessoa para cá depois de pagar.

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Pagamento da consultoria | Hora do Treino",
  robots: { index: false, follow: false },
  referrer: "no-referrer"
};

export default async function ConsultoriaConfirmadoPage({ searchParams }: { searchParams: Promise<{ session_id?: string | string[] }> }) {
  const { session_id: sessionId } = await searchParams;
  let confirmation: CoachingConfirmation | null = null;
  try {
    const supabase = createSupabaseAdminClient();
    if (supabase && typeof sessionId === "string") confirmation = await confirmCoachingSession(supabase, sessionId);
  } catch (error) {
    // O webhook registra o pagamento de qualquer jeito: a página só não detalha.
    logError("COACHING_PAYMENT", "Falha ao conferir pagamento na página de sucesso", {
      error: error instanceof Error ? error.message : String(error)
    });
  }
  return <CoachingConfirmed confirmation={confirmation} />;
}
