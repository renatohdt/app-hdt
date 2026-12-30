// Consultoria do Renato — perguntas da aplicação e nota do lead.
// Arquivo único usado pelo formulário (app e página pública), pela API de
// envio e pelo CRM do admin. Para mudar uma pergunta ou opção, mude só aqui.

export type CoachingQuestionId =
  | "obstacle"
  | "trying_for"
  | "motivation"
  | "coaching_history"
  | "current_investments"
  | "profession"
  | "monthly_budget"
  | "start_when";

export type CoachingOption = { value: string; label: string };

export type CoachingQuestion = {
  id: CoachingQuestionId;
  title: string;
  /** single = escolhe 1; multi = vários; text = resposta curta. */
  kind: "single" | "multi" | "text";
  options?: CoachingOption[];
  placeholder?: string;
};

export const COACHING_QUESTIONS: CoachingQuestion[] = [
  {
    id: "obstacle",
    title: "O que mais te impede de ter resultado hoje?",
    kind: "single",
    options: [
      { value: "constancia", label: "Falta de constância" },
      { value: "treino_certo", label: "Não sei se treino certo" },
      { value: "tempo", label: "Falta de tempo" },
      { value: "dor_lesao", label: "Dor ou lesão" },
      { value: "estagnei", label: "Estagnei" },
      { value: "alimentacao", label: "Alimentação" }
    ]
  },
  {
    id: "trying_for",
    title: "Há quanto tempo você tenta chegar nesse resultado?",
    kind: "single",
    options: [
      { value: "menos_3m", label: "Menos de 3 meses" },
      { value: "3_12m", label: "3 a 12 meses" },
      { value: "1_3a", label: "1 a 3 anos" },
      { value: "mais_3a", label: "Mais de 3 anos" }
    ]
  },
  {
    id: "motivation",
    title: "Tem algum motivo ou data especial?",
    kind: "single",
    options: [
      { value: "evento", label: "Evento ou data marcada" },
      { value: "saude", label: "Saúde ou orientação médica" },
      { value: "autoestima", label: "Autoestima" },
      { value: "performance", label: "Performance no esporte" },
      { value: "comecar", label: "Só quero começar" }
    ]
  },
  {
    id: "coaching_history",
    title: "Já teve acompanhamento profissional (personal, nutricionista ou consultoria)?",
    kind: "single",
    options: [
      { value: "tenho_hoje", label: "Tenho hoje" },
      { value: "tive_gostei", label: "Já tive e gostei" },
      { value: "tive_nao_deu", label: "Já tive e não deu certo" },
      { value: "nunca", label: "Nunca" }
    ]
  },
  {
    id: "current_investments",
    title: "Em quais destes você investe hoje?",
    kind: "multi",
    options: [
      { value: "academia", label: "Academia ou estúdio" },
      { value: "suplementos", label: "Suplementos" },
      { value: "nutricionista", label: "Nutricionista" },
      { value: "personal", label: "Personal" },
      { value: "estetica", label: "Estética ou cuidados com a aparência" },
      { value: "esporte", label: "Esporte pago (beach tennis, crossfit...)" },
      { value: "nenhum", label: "Nenhum" }
    ]
  },
  {
    id: "profession",
    title: "Qual é a sua profissão?",
    kind: "text",
    placeholder: "Ex.: advogada, engenheiro, empresária"
  },
  {
    id: "monthly_budget",
    title: "Quanto cabe no seu orçamento por mês para uma consultoria?",
    kind: "single",
    options: [
      { value: "ate_100", label: "Até R$ 100" },
      { value: "100_200", label: "R$ 100 a 200" },
      { value: "200_400", label: "R$ 200 a 400" },
      { value: "acima_400", label: "Acima de R$ 400" }
    ]
  },
  {
    id: "start_when",
    title: "Se fizer sentido, quando você quer começar?",
    kind: "single",
    options: [
      { value: "agora", label: "Agora" },
      { value: "30_dias", label: "Nos próximos 30 dias" },
      { value: "pesquisando", label: "Só estou pesquisando" }
    ]
  }
];

// Perguntas extras só para quem vem da página pública (o app já sabe isso).
export const SITE_GOAL_OPTIONS: CoachingOption[] = [
  { value: "emagrecer", label: "Emagrecer" },
  { value: "hipertrofia", label: "Ganhar massa" },
  { value: "definicao", label: "Definição" },
  { value: "condicionamento", label: "Condicionamento e saúde" }
];

export const SITE_LOCATION_OPTIONS: CoachingOption[] = [
  { value: "academia", label: "Academia" },
  { value: "casa", label: "Casa" },
  { value: "condominio", label: "Academia de condomínio" }
];

export const SITE_DAYS_OPTIONS: CoachingOption[] = [
  { value: "2", label: "2 dias" },
  { value: "3", label: "3 dias" },
  { value: "4", label: "4 dias" },
  { value: "5", label: "5 ou mais" }
];

export type CoachingAnswers = Partial<Record<CoachingQuestionId, string | string[]>> & {
  site_goal?: string;
  site_location?: string;
  site_days?: string;
  /** Página pública, sem login: disse que já usa o app? */
  uses_app?: boolean;
};

export type CoachingTemperature = "quente" | "morno" | "frio";

export type CoachingStatus = "nova" | "em_conversa" | "aprovada" | "aluno" | "perdida";

export const COACHING_STATUS_LABELS: Record<CoachingStatus, string> = {
  nova: "Novas",
  em_conversa: "Em conversa",
  aprovada: "Aprovadas · aguardando pagamento",
  aluno: "Alunos",
  perdida: "Perdidas"
};

export const COACHING_STATUSES: CoachingStatus[] = ["nova", "em_conversa", "aprovada", "aluno", "perdida"];

export const COACHING_TEMPERATURE_LABELS: Record<CoachingTemperature, string> = {
  quente: "Quente",
  morno: "Morno",
  frio: "Frio"
};

/** Texto da opção escolhida (para o admin). */
export function coachingAnswerLabel(questionId: string, value: string | string[] | undefined): string {
  if (value === undefined || value === null || value === "") return "—";
  const all = [
    ...COACHING_QUESTIONS,
    { id: "site_goal", options: SITE_GOAL_OPTIONS },
    { id: "site_location", options: SITE_LOCATION_OPTIONS },
    { id: "site_days", options: SITE_DAYS_OPTIONS }
  ] as { id: string; options?: CoachingOption[] }[];
  const question = all.find((q) => q.id === questionId);
  const toLabel = (v: string) => question?.options?.find((o) => o.value === v)?.label ?? v;
  return Array.isArray(value) ? value.map(toLabel).join(", ") : toLabel(value);
}

/**
 * Nota do lead (0–100) e temperatura.
 * Pesos (do maior para o menor): orçamento, urgência, o que já investe hoje,
 * acompanhamento anterior, há quanto tempo tenta.
 * Quem marca "Até R$ 100" é sempre Frio: o plano (R$ 450 no trimestre) não cabe.
 */
export function scoreCoachingLead(answers: CoachingAnswers): { score: number; temperature: CoachingTemperature } {
  let score = 0;

  const budgetPoints: Record<string, number> = { ate_100: 0, "100_200": 25, "200_400": 35, acima_400: 40 };
  score += budgetPoints[String(answers.monthly_budget ?? "")] ?? 0;

  const startPoints: Record<string, number> = { agora: 25, "30_dias": 15, pesquisando: 0 };
  score += startPoints[String(answers.start_when ?? "")] ?? 0;

  const investments = Array.isArray(answers.current_investments) ? answers.current_investments : [];
  const paid = investments.filter((v) => v !== "nenhum");
  score += Math.min(paid.length * 4, 16);

  const historyPoints: Record<string, number> = { tenho_hoje: 10, tive_gostei: 12, tive_nao_deu: 8, nunca: 3 };
  score += historyPoints[String(answers.coaching_history ?? "")] ?? 0;

  const tryingPoints: Record<string, number> = { menos_3m: 0, "3_12m": 3, "1_3a": 5, mais_3a: 5 };
  score += tryingPoints[String(answers.trying_for ?? "")] ?? 0;

  score = Math.max(0, Math.min(100, score));

  let temperature: CoachingTemperature = score >= 65 ? "quente" : score >= 40 ? "morno" : "frio";
  if (answers.monthly_budget === "ate_100") temperature = "frio";

  return { score, temperature };
}

/** Limpa as respostas recebidas do formulário: só ids e opções conhecidos. */
export function sanitizeCoachingAnswers(raw: unknown, source: "app" | "site"): CoachingAnswers {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const clean: CoachingAnswers = {};

  for (const question of COACHING_QUESTIONS) {
    const value = input[question.id];
    if (question.kind === "text") {
      if (typeof value === "string" && value.trim()) clean[question.id] = value.trim().slice(0, 120);
    } else if (question.kind === "multi") {
      if (Array.isArray(value)) {
        const allowed = new Set(question.options?.map((o) => o.value));
        const picked = value.filter((v): v is string => typeof v === "string" && allowed.has(v));
        if (picked.length) clean[question.id] = Array.from(new Set(picked));
      }
    } else if (typeof value === "string" && question.options?.some((o) => o.value === value)) {
      clean[question.id] = value;
    }
  }

  if (source === "site") {
    const pick = (key: "site_goal" | "site_location" | "site_days", options: CoachingOption[]) => {
      const value = input[key];
      if (typeof value === "string" && options.some((o) => o.value === value)) clean[key] = value;
    };
    pick("site_goal", SITE_GOAL_OPTIONS);
    pick("site_location", SITE_LOCATION_OPTIONS);
    pick("site_days", SITE_DAYS_OPTIONS);
    if (typeof input.uses_app === "boolean") clean.uses_app = input.uses_app;
  }

  return clean;
}

/** Perguntas obrigatórias que faltam (o texto de profissão é opcional). */
export function missingCoachingAnswers(answers: CoachingAnswers): CoachingQuestionId[] {
  return COACHING_QUESTIONS.filter((q) => q.kind !== "text" && !answers[q.id]).map((q) => q.id);
}

/** Deixa só os dígitos do WhatsApp e aceita 10 ou 11 dígitos (com DDD), com ou sem 55. */
export function normalizeWhatsapp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("55") && (digits.length === 12 || digits.length === 13)) digits = digits.slice(2);
  if (digits.length !== 10 && digits.length !== 11) return null;
  return digits;
}

/** WhatsApp do Renato (DDD + número), usado nos botões do aluno. */
export const RENATO_WHATSAPP = "11944923982";

/** Link wa.me com mensagem pronta (o admin usa para chamar o lead). */
export function buildWhatsappLink(whatsappDigits: string, message: string): string {
  return `https://wa.me/55${whatsappDigits}?text=${encodeURIComponent(message)}`;
}
