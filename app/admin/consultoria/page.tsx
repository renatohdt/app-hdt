export const dynamic = "force-dynamic";

import { SectionTitle } from "@/components/ui";
import { AdminCoachingCrm } from "@/components/admin-coaching-crm";

export default function AdminConsultoriaPage() {
  return (
    <section className="space-y-8">
      <SectionTitle
        eyebrow="Administração"
        title="Consultoria"
        description="Leads da consultoria: aplicações do app e da página pública, com nota automática, Premium e treinos de quem já usa o app."
      />
      <AdminCoachingCrm />
    </section>
  );
}
