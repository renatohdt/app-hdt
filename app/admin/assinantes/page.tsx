export const dynamic = "force-dynamic";

import { SectionTitle } from "@/components/ui";
import { AdminSubscribersList } from "@/components/admin-subscribers-list";

export default function AdminSubscribersPage() {
  return (
    <section className="space-y-8">
      <SectionTitle
        eyebrow="Administração"
        title="Assinantes"
        description="Todos os usuários pagantes — site (cartão e PIX), Android e iOS — com status, cancelamentos e reembolsos."
      />
      <AdminSubscribersList />
    </section>
  );
}
