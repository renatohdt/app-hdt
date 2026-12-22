"use client";

import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { avatarSrc } from "@/lib/avatar";
import { capturePostHog } from "@/lib/posthog-client";

// Card "Treine comigo" no Perfil: leva à aplicação da consultoria.
// Sem preço e sem link de pagamento (regra das lojas).
// source diz de onde veio, para o "Voltar" do formulário retornar à mesma tela.
export function CoachingProfileCard({ source = "profile" }: { source?: "profile" | "personal" }) {
  return (
    <Link
      href={source === "personal" ? "/perfil/consultoria?de=personal" : "/perfil/consultoria"}
      onClick={() => capturePostHog("coaching_card_clicked", { source })}
      className="flex items-center gap-3 overflow-hidden rounded-[22px] border border-primary/35 bg-primary/[0.07] py-2 pl-2 pr-4 transition hover:border-primary/60"
    >
      <img src={avatarSrc("apontando-eu")} alt="" className="h-auto w-[76px] shrink-0 self-end" />
      <div className="min-w-0 flex-1 py-2">
        <span className="inline-block rounded-full bg-primary px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.12em] text-black">
          Vagas limitadas
        </span>
        <p className="mt-1.5 text-[15px] font-bold text-white">Treine comigo, de perto</p>
        <p className="text-xs leading-5 text-white/60">Consultoria individual com o Renato</p>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-primary" />
    </Link>
  );
}
