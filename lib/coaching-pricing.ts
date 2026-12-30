// Preços e datas da consultoria (decisão do Renato, 30/dez/2026).
// Só regras puras. Estes valores aparecem no admin e na página do Stripe,
// nunca nas telas do app.

export type CoachingPlan = "upfront" | "installments";

/** Duração do plano, contada da liberação do primeiro treino. */
export const COACHING_MONTHS = 3;

export const COACHING_PRICES: Record<CoachingPlan, { chargeCents: number; charges: number }> = {
  upfront: { chargeCents: 45000, charges: 1 },
  installments: { chargeCents: 16990, charges: 3 }
};

export function formatCents(cents: number): string {
  return `R$ ${(cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function planLabel(plan: CoachingPlan): string {
  const { chargeCents, charges } = COACHING_PRICES[plan];
  return charges === 1 ? `À vista ${formatCents(chargeCents)}` : `${charges}x de ${formatCents(chargeCents)}`;
}

/** Soma meses a uma data. 30/nov + 3 meses = 28/fev (último dia do mês). */
export function addMonthsUtc(date: Date, months: number): Date {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

/** O mesmo para "AAAA-MM-DD". */
export function addMonthsToDay(day: string, months: number): string {
  return addMonthsUtc(new Date(`${day}T00:00:00Z`), months).toISOString().slice(0, 10);
}

/**
 * Momento (em segundos) em que a assinatura do 3x termina: o fim exato do 3º
 * mês. O Stripe encerra em vez de cobrar a 4ª. Não antecipar nem 1 hora: ele
 * descontaria esse tempo da última cobrança (testado em 30/dez/2026).
 */
export function installmentsCancelAt(startSeconds: number, charges: number): number {
  return Math.floor(addMonthsUtc(new Date(startSeconds * 1000), charges).getTime() / 1000);
}

export type CoachingPaymentStatus = "pending" | "active" | "past_due" | "paid" | "canceled" | "refunded" | "void";

/** Situação do 3x a partir do que o Stripe informa. */
export function installmentsStatus(
  paid: number,
  total: number,
  stripeStatus: string
): Extract<CoachingPaymentStatus, "pending" | "active" | "past_due" | "paid" | "canceled"> {
  if (paid >= total) return "paid";
  if (stripeStatus === "canceled" || stripeStatus === "incomplete_expired") return paid ? "canceled" : "pending";
  if (!paid) return "pending";
  if (stripeStatus === "past_due" || stripeStatus === "unpaid") return "past_due";
  return "active";
}
