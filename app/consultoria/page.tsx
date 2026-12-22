import type { Metadata } from "next";
import { CoachingApplicationForm } from "@/components/coaching-application-form";

// Página pública da consultoria — para quem ainda não usa o app (vem do
// Instagram, YouTube, link na bio). Não exige conta: a pessoa deixa as
// respostas e o WhatsApp; a conta é criada depois, quando a venda fecha.
// Sem preço e sem link de pagamento aqui (o pagamento é combinado no WhatsApp).

export const metadata: Metadata = {
  title: "Consultoria com o Renato Santiago | Hora do Treino",
  description: "Consultoria de treino individual com o personal Renato Santiago. Vagas limitadas."
};

export default function ConsultoriaPage() {
  return (
    <main className="min-h-screen bg-background px-5 pb-10 pt-[calc(1rem+env(safe-area-inset-top))] text-white">
      <CoachingApplicationForm mode="site" />
    </main>
  );
}
