// Visão geral dos alunos da consultoria no admin: situação de cada um e o que
// precisa da atenção do Renato. Só regras puras (sem banco e sem tela).

/** Plano terminando: avisa com esta antecedência. */
export const PLAN_WARNING_DAYS = 7;
/** Treino vencendo: avisa com esta antecedência. */
export const WORKOUT_WARNING_DAYS = 5;
/** Sem treinar há tantos dias = parado. */
export const IDLE_DAYS = 7;

export type StudentPhase = "no_workout" | "scheduled" | "active" | "expired" | "ended";

/** Último pagamento confirmado pelo Stripe. null = combinado por fora do app. */
export type StudentPayment = {
  status: string;
  paid: number;
  total: number;
  /** Pagou e ainda não virou plano (novo ou renovação). */
  unused: boolean;
  stopped_by_admin: boolean;
};

/** Dados de um aluno (ou ex-aluno), já resumidos pelo servidor. */
export type CoachingStudentRow = {
  application_id: string;
  name: string;
  whatsapp: string;
  phase: StudentPhase;
  plan_starts_on: string | null;
  plan_ends_on: string | null;
  workout_ends_on: string | null;
  /** Dias (AAAA-MM-DD, São Paulo) do último treino feito, do Renato ou do app. */
  last_training_day: string | null;
  trainings_last_7_days: number;
  payment: StudentPayment | null;
};

export type StudentAlertKind =
  | "no_workout"
  | "renewed"
  | "payment_failed"
  | "charging_after_end"
  | "refunded"
  | "payment_stopped"
  | "plan_expired" | "plan_ending" | "workout_expired" | "workout_ending" | "idle";

export type StudentAlert = { kind: StudentAlertKind; text: string };

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function inDays(days: number): string {
  return days === 0 ? "hoje" : days === 1 ? "amanhã" : `em ${days} dias`;
}

/** Só o que diz respeito ao dinheiro. */
function paymentAlerts(payment: StudentPayment | null): StudentAlert[] {
  if (!payment) return [];
  if (payment.status === "past_due") {
    return [{ kind: "payment_failed", text: `A ${payment.paid + 1}ª cobrança de ${payment.total} falhou` }];
  }
  if (payment.status === "refunded") return [{ kind: "refunded", text: "O pagamento foi devolvido" }];
  if (payment.status === "canceled" && !payment.stopped_by_admin) {
    return [{ kind: "payment_stopped", text: `As cobranças pararam em ${payment.paid} de ${payment.total}` }];
  }
  return [];
}

/** Tudo que precisa de atenção neste aluno, do mais urgente para o menos. */
export function studentAlerts(student: CoachingStudentRow, today: string): StudentAlert[] {
  const payment = student.payment;
  // Pagamento que ainda vale e não foi usado em nenhum plano.
  const paidAhead = Boolean(payment?.unused && ["paid", "active", "past_due"].includes(payment.status));
  if (student.phase === "ended") {
    if (paidAhead) return [{ kind: "renewed", text: "Pagou a renovação. Falta criar o novo plano" }];
    return payment?.status === "active" || payment?.status === "past_due"
      ? [{ kind: "charging_after_end", text: "Consultoria encerrada, mas as cobranças continuam" }]
      : [];
  }

  const alerts = paymentAlerts(payment);
  if (student.phase === "no_workout") {
    return [{ kind: "no_workout", text: paidAhead ? "Pagou. Falta montar o treino" : "Está sem treino liberado" }, ...alerts];
  }
  if (paidAhead) alerts.push({ kind: "renewed", text: "Pagou a renovação. Falta atualizar o plano" });
  if (student.phase === "expired" && student.plan_ends_on) {
    if (paidAhead) return alerts;
    // Plano vencido: treino e frequência deixam de importar até renovar.
    const days = daysBetween(student.plan_ends_on, today);
    return [...alerts, { kind: "plan_expired", text: days === 1 ? "O plano terminou ontem" : `O plano terminou há ${days} dias` }];
  }
  if (student.plan_ends_on && !paidAhead) {
    const left = daysBetween(today, student.plan_ends_on);
    if (left <= PLAN_WARNING_DAYS) alerts.push({ kind: "plan_ending", text: `O plano termina ${inDays(left)}` });
  }
  if (student.workout_ends_on) {
    const left = daysBetween(today, student.workout_ends_on);
    if (left < 0) alerts.push({ kind: "workout_expired", text: left === -1 ? "O treino venceu ontem" : `O treino venceu há ${-left} dias` });
    else if (left <= WORKOUT_WARNING_DAYS) alerts.push({ kind: "workout_ending", text: `O treino vence ${inDays(left)}` });
  }
  if (student.phase === "active" && student.plan_starts_on) {
    // Treino feito antes de virar aluno não conta: o relógio começa no plano.
    const trained = student.last_training_day !== null && student.last_training_day >= student.plan_starts_on;
    const since = daysBetween(trained ? student.last_training_day! : student.plan_starts_on, today);
    if (since >= IDLE_DAYS) {
      alerts.push({ kind: "idle", text: trained ? `Sem treinar há ${since} dias` : `Ainda não treinou (${since} dias de plano)` });
    }
  }
  return alerts;
}

const PRIORITY: StudentAlertKind[] = [
  "no_workout",
  "renewed",
  "payment_failed",
  "charging_after_end",
  "refunded",
  "payment_stopped",
  "plan_expired", "workout_expired", "plan_ending", "workout_ending", "idle"];

/** Alunos com pendência, na ordem de urgência. */
export function studentsNeedingAttention(students: CoachingStudentRow[], today: string) {
  return students
    .map((student) => {
      const alerts = studentAlerts(student, today).sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind));
      return { student, alerts };
    })
    .filter((item) => item.alerts.length > 0)
    .sort((a, b) => PRIORITY.indexOf(a.alerts[0].kind) - PRIORITY.indexOf(b.alerts[0].kind) || a.student.name.localeCompare(b.student.name));
}

export type StudentSituation = { label: string; tone: "ok" | "warn" | "bad" | "muted" };

export function studentSituation(student: CoachingStudentRow, today: string): StudentSituation {
  if (student.phase === "ended") return { label: "Encerrado", tone: "muted" };
  if (student.phase === "expired") return { label: "Plano vencido", tone: "bad" };
  if (student.phase === "no_workout") return { label: "Sem treino", tone: "warn" };
  if (student.phase === "scheduled") return { label: "Começa em breve", tone: "muted" };
  if (studentAlerts(student, today).some((a) => a.kind === "idle")) return { label: "Parado", tone: "bad" };
  return { label: "Em dia", tone: "ok" };
}
