import { AdminProgramsManager } from "@/components/admin-programs-manager";
import { SectionTitle } from "@/components/ui";

export default function AdminProgramsPage() {
  return (
    <section className="space-y-8">
      <SectionTitle
        eyebrow="Administração"
        title="Programas"
        description="Monte e publique programas de treino de compra única. Monte uma semana e repita ou duplique para progredir com rapidez."
      />

      <AdminProgramsManager />
    </section>
  );
}
