// ─────────────────────────────────────────────────────────────────────────────
// Calendário festivo — datas especiais em que o app "se fantasia".
//
// Em cada data configurada abaixo:
//   - aparece um pop-up de boas-vindas na Início (uma vez por dia), com o rosto
//     do Renato fantasiado e um efeito (neve ou fogos);
//   - o pop-up de fim de treino troca o rosto, o título e as frases.
// Fora dessas datas nada muda.
//
// As datas seguem o horário de Brasília. Para acrescentar uma data nova
// (Carnaval, Páscoa, 1º de setembro…): salve os rostos em public/avatar/,
// cadastre-os em lib/avatar.ts e acrescente uma entrada em FESTIVE_DAYS.
//
// Testar no dev: abra qualquer tela com ?festa=natal (24/12), ?festa=natal-2 (25/12),
// ?festa=reveillon (31/12)
// ou ?festa=ano-novo (01/01). A simulação fica guardada até fechar a aba;
// ?festa=off desliga. Em produção esse parâmetro é ignorado.
// ─────────────────────────────────────────────────────────────────────────────

import type { AvatarExpression } from "@/lib/avatar";

export type FestiveEffect = "neve" | "fogos";

export type Festivity = {
  /** Identificador da data, usado na simulação do dev e nos eventos. */
  id: string;
  /** Dia de hoje (AAAA-MM-DD, horário de Brasília). */
  date: string;
  effect: FestiveEffect;
  /** Cores dos confetes/fogos. */
  colors: string[];
  welcome: {
    face: AvatarExpression;
    /** {nome} vira o primeiro nome do aluno. */
    title: string;
    message: string;
    button: string;
  };
  completion: {
    face: AvatarExpression;
    title: string;
    phrases: string[];
  };
};

type FestiveDay = Omit<Festivity, "date"> & {
  /** Dias do ano em que vale, no formato MM-DD. */
  days: string[];
};

const NATAL_COLORS = ["#ef4444", "#ffffff", "#5DE563", "#fca5a5", "#facc15"];
const ANO_NOVO_COLORS = ["#f5c451", "#facc15", "#ffffff", "#5DE563", "#fde68a"];

// Frases do fim de treino no Natal (iguais nos dias 24 e 25).
const NATAL_COMPLETION: FestiveDay["completion"] = {
  face: "natal-comemorando",
  title: "Feliz Natal!",
  phrases: [
    "Treino até no Natal! Impressionante, agora pode comer aquele panetone… de novo.",
    "Ho Ho Ho! Treino hoje foi disciplina ou consciência pesada?",
    "Treinou hoje! Pelo visto o pavê vai ser pra comer."
  ]
};

// {ano} vira o ano que está começando (2027 no réveillon de 2026).
const FESTIVE_DAYS: FestiveDay[] = [
  {
    id: "natal",
    days: ["12-24"],
    effect: "neve",
    colors: NATAL_COLORS,
    welcome: {
      face: "natal",
      title: "Feliz Natal, {nome}! 🎄",
      message: "Obrigado por treinar comigo esse ano. Boas festas!",
      button: "Feliz Natal, Renato!"
    },
    completion: NATAL_COMPLETION
  },
  {
    id: "natal-2",
    days: ["12-25"],
    effect: "neve",
    colors: NATAL_COLORS,
    welcome: {
      face: "natal",
      title: "Ho Ho Ho! Feliz Natal, {nome}! 🎄",
      message: "Que seu Natal seja leve… e seu treino de amanhã, pesado!",
      button: "Bora queimar o pavê!"
    },
    completion: NATAL_COMPLETION
  },
  {
    id: "reveillon",
    days: ["12-31"],
    effect: "fogos",
    colors: ANO_NOVO_COLORS,
    welcome: {
      face: "ano-novo-brinde",
      title: "Último treino do ano! 🥂",
      message: "Que {ano} tenha muito mais treino!",
      button: "Bora fechar o ano!"
    },
    completion: {
      face: "ano-novo-brinde-2",
      title: "Feliz Ano Novo!",
      phrases: ["Que seu {ano} seja leve. Os treinos, nem tanto!", "{ano} já vai começar no pump!"]
    }
  },
  {
    id: "ano-novo",
    days: ["01-01"],
    effect: "fogos",
    colors: ANO_NOVO_COLORS,
    welcome: {
      face: "ano-novo-brinde",
      title: "Primeiro treino do ano! 🥂",
      message: "Já vi que esse ano promete!",
      button: "Bora começar {ano}!"
    },
    completion: {
      face: "ano-novo-brinde-2",
      title: "Feliz {ano}!",
      phrases: [
        "Que seu {ano} seja leve. Os treinos, nem tanto!",
        "Impressionante! Já começou o ano pegando pesado assim… imagine no final de {ano}."
      ]
    }
  }
];

const DEV_STORAGE_KEY = "hdt_festa_dev";

/** Data de hoje no horário de Brasília, no formato AAAA-MM-DD. */
export function todayInBrazil(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now);
}

/** Simulação de data só no ambiente de desenvolvimento. */
function devOverrideId(): string | null {
  if (process.env.NODE_ENV !== "development" || typeof window === "undefined") return null;
  try {
    const param = new URLSearchParams(window.location.search).get("festa");
    if (param === "off") {
      window.sessionStorage.removeItem(DEV_STORAGE_KEY);
      return null;
    }
    if (param) window.sessionStorage.setItem(DEV_STORAGE_KEY, param);
    return window.sessionStorage.getItem(DEV_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** true quando a data de hoje está sendo simulada no dev. */
export function isFestivitySimulated(): boolean {
  return devOverrideId() !== null;
}

function fill(text: string, year: number): string {
  return text.replaceAll("{ano}", String(year));
}

/** A data festiva de hoje, ou null num dia comum. */
export function getActiveFestivity(now: Date = new Date()): Festivity | null {
  const date = todayInBrazil(now);
  const overrideId = devOverrideId();
  const monthDay = date.slice(5);
  const entry = overrideId
    ? FESTIVE_DAYS.find((day) => day.id === overrideId)
    : FESTIVE_DAYS.find((day) => day.days.includes(monthDay));
  if (!entry) return null;

  const currentYear = Number(date.slice(0, 4));
  // No réveillon o ano "que começa" é o seguinte; nos outros dias, o atual.
  const year = entry.id === "reveillon" || (overrideId && monthDay.startsWith("12")) ? currentYear + 1 : currentYear;

  return {
    id: entry.id,
    date,
    effect: entry.effect,
    colors: entry.colors,
    welcome: {
      face: entry.welcome.face,
      title: fill(entry.welcome.title, year),
      message: fill(entry.welcome.message, year),
      button: fill(entry.welcome.button, year)
    },
    completion: {
      face: entry.completion.face,
      title: fill(entry.completion.title, year),
      phrases: entry.completion.phrases.map((phrase) => fill(phrase, year))
    }
  };
}
