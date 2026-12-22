"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { AppShell } from "@/components/app-shell";
import { CoachingApplicationForm } from "@/components/coaching-application-form";

// Aplicação para a consultoria dentro do app (aberta pelo card do Perfil ou da
// página "Seu personal"). Objetivo, local e dias já vêm do cadastro, então o
// formulário é mais curto. ?de=personal faz o "Voltar" retornar àquela página.
function ConsultoriaForm() {
  const from = useSearchParams().get("de");
  return <CoachingApplicationForm mode="app" backHref={from === "personal" ? "/perfil/personal" : "/perfil"} />;
}

export default function PerfilConsultoriaPage() {
  return (
    <AppShell showNav={false}>
      <Suspense fallback={null}>
        <ConsultoriaForm />
      </Suspense>
    </AppShell>
  );
}
