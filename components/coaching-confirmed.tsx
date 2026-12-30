import Link from "next/link";
import { BrandFooter } from "@/components/brand-footer";
import { avatarSrc } from "@/lib/avatar";
import { buildWhatsappLink, RENATO_WHATSAPP } from "@/lib/coaching";
import type { CoachingConfirmation } from "@/lib/coaching-payments";

// Tela depois do pagamento da consultoria: confirma e diz o que acontece agora.

const primary = "flex min-h-[52px] items-center justify-center rounded-2xl bg-primary px-6 text-base font-bold text-black";
const secondary = "flex min-h-[52px] items-center justify-center rounded-2xl border border-white/20 px-6 text-[15px] font-semibold text-white";

export function CoachingConfirmed({ confirmation }: { confirmation: CoachingConfirmation | null }) {
  const paid = confirmation?.state === "paid";
  const needsAccount = Boolean(confirmation && !confirmation.hasAccount && confirmation.applicationId);
  const title = paid
    ? `Você está no time${confirmation.firstName ? `, ${confirmation.firstName}` : ""}!`
    : confirmation
      ? "Falta só o PIX cair"
      : "Obrigado!";
  const lead = paid
    ? confirmation.plan === "installments"
      ? "Sua primeira parcela foi confirmada e sua vaga na consultoria está garantida."
      : "Seu pagamento foi confirmado e sua vaga na consultoria está garantida."
    : confirmation
      ? "Assim que o banco confirmar, sua vaga está garantida. Não precisa pagar de novo."
      : "Se você acabou de pagar a consultoria, está tudo certo. Eu recebo a confirmação e te chamo no WhatsApp.";

  const steps = [
    ...(needsAccount ? ["Crie sua conta no app. É por lá que você vai receber o treino."] : []),
    "Eu monto o seu treino e te aviso no WhatsApp quando estiver pronto.",
    "Seus 3 meses só começam a contar quando o treino for liberado."
  ];

  return (
    <main className="min-h-screen bg-background px-5 pb-10 pt-[calc(2.5rem+env(safe-area-inset-top))] text-white">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6">
        <div className="flex flex-col items-center gap-4 text-center">
          <img src={avatarSrc(paid ? "bora" : "joinha")} alt="" className="h-auto w-32" />
          <h1 className="text-[1.9rem] font-extrabold leading-tight">{title}</h1>
          <p className="max-w-sm text-[15px] leading-6 text-white/75">{lead}</p>
        </div>

        {confirmation ? (
          <section aria-labelledby="proximos-passos" className="rounded-[22px] border border-white/10 bg-white/[0.04] p-5">
            <h2 id="proximos-passos" className="text-lg font-bold">
              O que acontece agora
            </h2>
            <ol className="mt-4 space-y-4">
              {steps.map((text, index) => (
                <li key={text} className="flex gap-3">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/15 text-sm font-bold text-primary">{index + 1}</span>
                  <span className="pt-0.5 text-[15px] leading-6 text-white/85">{text}</span>
                </li>
              ))}
            </ol>
          </section>
        ) : null}

        <div className="grid gap-3">
          {needsAccount ? (
            <Link href={`/criar-conta?aplicacao=${confirmation!.applicationId}`} className={primary}>
              Criar minha conta
            </Link>
          ) : null}
          <a
            href={buildWhatsappLink(RENATO_WHATSAPP, "Oi Renato, acabei de fazer o pagamento da consultoria!")}
            target="_blank"
            rel="noopener noreferrer"
            className={needsAccount ? secondary : primary}
          >
            Falar com o Renato no WhatsApp
          </a>
          {confirmation?.hasAccount ? (
            <Link href="/dashboard" className={secondary}>
              Abrir o app
            </Link>
          ) : null}
        </div>
        {paid ? <p className="text-center text-[13px] text-white/60">Precisa do comprovante? É só me pedir no WhatsApp.</p> : null}
        <BrandFooter className="mt-4" />
      </div>
    </main>
  );
}
