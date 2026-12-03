import "server-only";
import OpenAI from "openai";
import { resolveBodyType } from "@/lib/body-type";
import { createHmac } from "node:crypto";
import {
  EXERCISE_EQUIPMENT_OPTIONS,
  formatExerciseMuscleLabel,
  getExerciseLevels,
  getExerciseMuscleGroups,
  getPrimaryExerciseMuscle,
  normalizeExerciseEquipmentList,
  normalizeExerciseMuscleGroup,
  normalizeStoredExerciseType
} from "@/lib/exercise-library";
import { repairPtBrText } from "@/lib/pt-br-text";
import { recordWorkoutGeneration } from "@/lib/ai-telemetry";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { normalizeWorkoutKey } from "@/lib/workout-sessions";
import {
  buildCoachBrief,
  buildExerciseProfile,
  buildWorkoutStrategy,
  formatMuscleLabel,
  isAdvancedBlockType,
  isCombinedBlockType,
  normalizeBlockType,
  type SessionBlueprint,
  type WorkoutStrategy
} from "@/lib/workout-strategy";
import {
  estimateWorkoutSectionDuration,
  summarizeWorkoutDurations
} from "@/lib/workout-time";
import { buildWorkoutSectionItems, flattenWorkoutSectionItems } from "@/lib/workout-section-items";
import { planCombinedGroups } from "@/lib/workout-combined-blocks";
import {
  buildSlimCatalogLines,
  buildTemplatePromptLines,
  collectTemplateMuscles,
  matchesTemplateSlot,
  matchesSlotTypeForMovement,
  resolveMatchedSlotType,
  type TemplateSlot,
  type WorkoutTemplate
} from "@/lib/workout-templates";
import {
  type GenderRules,
  isArmIsolatorInfo,
  isIsolatedGluteInfo,
  buildGenderRulePromptLines,
  enforceGenderRulesOnSession,
  focusRegionFromExtraFocus,
  isArmIsolatorExercise,
  isBlockedByGenderRules,
  resolveGenderRules
} from "@/lib/gender-rules";
import { selectPlanTemplates } from "@/lib/workout-models";
import {
  adjustRepsForDifficulty,
  adjustRestForDifficulty,
  buildProgressionPromptLines,
  resolveProgressionPlan,
  type ProgressionPlan
} from "@/lib/workout-progression";
import type {
  CombinedBlockType,
  DiagnosisResult,
  ExerciseRecord,
  HiitFormat,
  QuizAnswers,
  TrainingStyle,
  WorkoutBlockType,
  WorkoutExercise,
  WorkoutPlan,
  WorkoutSection
} from "@/lib/types";
import { resolveExerciseVideoUrl } from "@/lib/exercise-video";

// ---------------------------------------------------------------------------
// Serialização YAML mínima para o prompt da IA
// Reduz ~30% dos tokens em relação ao JSON formatado (sem dependência externa)
// ---------------------------------------------------------------------------
function toWorkoutYaml(value: unknown, indent = 0): string {
  const pad = "  ".repeat(indent);

  if (value === null || value === undefined) return "~";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);

  if (typeof value === "string") {
    // Quoted se contiver caracteres especiais YAML ou dois-pontos
    const needsQuote =
      value === "" ||
      /^[\s]|[\s]$/.test(value) ||
      /[:{}\[\],#&*?|<>=!%@`"']/.test(value) ||
      /^\d/.test(value);
    if (needsQuote) return `'${value.replace(/'/g, "''")}'`;
    return value;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const allSimple = value.every((item) => typeof item !== "object" || item === null);
    if (allSimple) {
      const inline = `[${value.map((item) => toWorkoutYaml(item, 0)).join(", ")}]`;
      if (inline.length <= 100) return inline;
    }
    return value
      .map((item) => {
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const entries = Object.entries(item as Record<string, unknown>).filter(
            ([, v]) => v !== undefined && v !== null
          );
          if (entries.length === 0) return `${pad}-`;
          const [firstKey, firstVal] = entries[0];
          const firstRendered = toWorkoutYaml(firstVal, indent + 1);
          const firstLine =
            typeof firstVal === "object" && !Array.isArray(firstVal)
              ? `${pad}- ${firstKey}:\n${firstRendered}`
              : `${pad}- ${firstKey}: ${firstRendered}`;
          const rest = entries.slice(1).map(([k, v]) => {
            const rendered = toWorkoutYaml(v, indent + 1);
            if (typeof v === "object" && !Array.isArray(v) && v !== null) {
              return `${pad}  ${k}:\n${rendered}`;
            }
            if (Array.isArray(v) && !rendered.startsWith("[")) {
              return `${pad}  ${k}:\n${rendered}`;
            }
            return `${pad}  ${k}: ${rendered}`;
          });
          return [firstLine, ...rest].join("\n");
        }
        return `${pad}- ${toWorkoutYaml(item, indent)}`;
      })
      .join("\n");
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined && v !== null
    );
    if (entries.length === 0) return "{}";
    return entries
      .map(([k, v]) => {
        const rendered = toWorkoutYaml(v, indent + 1);
        if (typeof v === "object" && !Array.isArray(v) && v !== null) {
          return `${pad}${k}:\n${rendered}`;
        }
        if (Array.isArray(v) && !rendered.startsWith("[")) {
          return `${pad}${k}:\n${rendered}`;
        }
        return `${pad}${k}: ${rendered}`;
      })
      .join("\n");
  }

  return String(value);
}

// ---------------------------------------------------------------------------
// System message estática (cacheável pela OpenAI)
// Contém todas as regras fixas + schema de saída sem campos não utilizados
// ---------------------------------------------------------------------------
const WORKOUT_SYSTEM_PROMPT = `Você é um personal trainer experiente especializado em prescrição de treino personalizado.
Responda em português do Brasil (UTF-8). Retorne APENAS o JSON especificado abaixo — sem texto extra, sem markdown.

CALIBRACAO DE TEMPO:
- Composto normal: ~6 min | Isolador normal: ~4 min
- Exercicio em bloco combinado: ~5 min | Tecnica avancada: +1 min

ORDEM DENTRO DA SESSAO:
1. Aquecimento (opcional, 1 no maximo) -> 2. Compostos dos musculos primarios -> 3. Compostos dos secundarios -> 4. Isoladores dos primarios -> 5. Isoladores dos secundarios -> 6. Abs/calves/core (sempre por ultimo)
Mobilidade e ativacao NAO aparecem aqui; o app adiciona antes do aquecimento automaticamente.
Agrupe exercicios do mesmo musculo lado a lado; nao intercale grupamentos.

SELECAO DE EXERCICIOS:
- Use EXCLUSIVAMENTE os nomes exatos de EXERCICIOS DISPONIVEIS fornecidos na mensagem; nao invente, traduza ou adapte
- UNICIDADE ABSOLUTA: cada exercicio deve aparecer NO MAXIMO 1 VEZ em todo o plano — nunca repita o mesmo nome em sessoes diferentes
- Nao repita o mesmo exercicio dentro da mesma sessao; sets/reps/rest = inteiros
- EXERCICIOS ISOMETRICOS (blockType: 'isometria'): o campo 'reps' DEVE ser tempo em segundos no formato string — ex: '30s', '45s', '60s'. NUNCA use numero inteiro de repeticoes para isometria
- Nao inclua exercicios de mobilidade ou ativacao (o app adiciona depois)
- Abs/core (abdominais, prancha, etc.): inclua SOMENTE nas sessoes onde 'abs' estiver listado como musculo PRIMARIO da sessao; em sessoes onde abs e apenas secundario (ex: push, pull) NAO adicione exercicios isolados de abs

SERIES, REPETICOES E DESCANSO:
Use os DADOS DO USUARIO (nivel, goal) para calibrar conforme a tabela abaixo. NUNCA use o mesmo valor de reps para todos os exercicios da sessao.

Repeticoes por objetivo e nivel:
| Objetivo       | Nivel         | Composto    | Isolador    |
| hipertrofia    | iniciante     | 12-15 reps  | 15-20 reps  |
| hipertrofia    | intermediario | 8-12 reps   | 10-15 reps  |
| hipertrofia    | avancado      | 6-10 reps   | 8-12 reps   |
| condicionamento| todos         | 12-20 reps  | 15-25 reps  |
| outros         | todos         | 10-15 reps  | 12-15 reps  |

Regras obrigatorias de reps:
- NUNCA ultrapasse 20 reps em exercicios de forca ou hipertrofia
- Compostos pesados (primeiro da sessao): use o LIMITE INFERIOR da faixa (mais carga, menos reps)
- Isoladores e finalizadores: use o LIMITE SUPERIOR da faixa (menos carga, mais reps)
- Varie as reps entre exercicios dentro da sessao — nao repita o mesmo numero em todos

Descanso entre series:
- Composto (hipertrofia): 90s | Composto (outros): 60s
- Isolador: 45s | Bloco combinado (entre exercicios): 0-15s | Bloco combinado (entre rounds): 60-90s
- Drop-set / rest-pause: 20-30s

BLOCOS COMBINADOS (use o tipo de bloco indicado pelo ESTILO de cada treino):
- Une exercicios muscularmente compativeis; descanso so ao final da volta
- Iniciante: superset simples ou circuit leve | Intermediario: bi-set moderado | Avancado: bi-set/tri-set/drop-set com parcimonia

AQUECIMENTO:
- Quando houver a lista AQUECIMENTOS DISPONIVEIS, inclua exatamente 1 exercicio de aquecimento por sessao (o app completa se faltar), nunca mais de 1
- Escolha o aquecimento que prepare os musculos principais da sessao
- Se incluir, deve vir DEPOIS da mobilidade (adicionada pelo app) e ANTES de qualquer composto ou isolador
- Nao conta no total de exercicios da sessao
- Use blockType 'warmup' e sets/reps adequados para ativacao (ex: 2 series, 12-15 reps, sem descanso)
- Escolha apenas da lista AQUECIMENTOS DISPONIVEIS quando fornecida; se nao houver lista, nao inclua aquecimento

RETORNE APENAS ESTE JSON (preencha splitType e sessionCount conforme a estrategia recebida):
{
  "splitType": "<splitType da estrategia>",
  "sessionCount": 3,
  "plan": [
    {
      "day": "A",
      "title": "Treino A",
      "splitType": "<splitType da estrategia>",
      "exercises": [
        {
          "name": "nome exato do exercicio composto principal",
          "blockType": "normal",
          "trainingTechnique": "tradicional",
          "sets": 4,
          "reps": 8,
          "rest": 90
        },
        {
          "name": "nome exato do exercicio isolador finalizador",
          "blockType": "normal",
          "trainingTechnique": "tradicional",
          "sets": 3,
          "reps": 15,
          "rest": 45
        }
      ]
    }
  ]
}`;

// System message ENXUTA para treinos 100% com modelo: o app já define estrutura, blocos,
// técnicas, mobilidade e corte por tempo; a IA só escolhe 1 exercício por vaga e a dose.
const WORKOUT_TEMPLATE_SYSTEM_PROMPT = `Você é um personal trainer experiente. Responda em português do Brasil (UTF-8). Retorne APENAS o JSON especificado abaixo — sem texto extra, sem markdown.

Voce recebe MODELOS de treino. Cada vaga define papel, musculo e tipo (C = composto, I = isolador, T = isometrico). Escolha 1 exercicio por vaga, com o nome EXATO da lista EXERCICIOS (nao invente, nao traduza), na ordem das vagas, e devolva o numero da vaga em "slot". O app monta blocos combinados, tecnicas, mobilidade e ajusta ao tempo.

SERIES, REPETICOES E DESCANSO (sets, reps e rest sao inteiros):
| Objetivo        | Nivel         | Composto   | Isolador   |
| hipertrofia     | iniciante     | 12-15 reps | 15-20 reps |
| hipertrofia     | intermediario | 8-12 reps  | 10-15 reps |
| hipertrofia     | avancado      | 6-10 reps  | 8-12 reps  |
| condicionamento | todos         | 12-20 reps | 15-25 reps |
| outros          | todos         | 10-15 reps | 12-15 reps |
- NUNCA mais de 20 reps em forca/hipertrofia; varie as reps entre exercicios.
- Composto principal: limite INFERIOR da faixa; isoladores: limite SUPERIOR.
- Descanso: composto 90s (hipertrofia) ou 60s (outros); isolador 45s.
- Isometrico (T): "reps" e o tempo em segundos como texto, ex.: "30s", "45s".

AQUECIMENTO (vaga 1): escolha 1 da lista AQUECIMENTOS que prepare os musculos do treino; sets 2, reps 12, rest 0.

RETORNE APENAS ESTE JSON:
{
  "plan": [
    {
      "day": "A",
      "exercises": [
        { "slot": 1, "name": "nome exato", "sets": 2, "reps": 12, "rest": 0 },
        { "slot": 2, "name": "nome exato", "sets": 4, "reps": 8, "rest": 90 }
      ]
    }
  ]
}`;

type AiWorkoutExercise = {
  name?: string;
  blockType?: string;
  type?: string;
  trainingTechnique?: string;
  technique?: string;
  primaryMuscles?: string[];
  secondaryMuscles?: string[];
  sets?: number | string;
  reps?: number | string;
  rest?: number | string;
  notes?: string;
  rationale?: string;
  // Número da vaga do modelo (treinos com modelo).
  slot?: number | string;
};

type AiWorkoutDay = {
  day?: string;
  title?: string;
  name?: string;
  splitType?: string;
  focus?: string[] | string;
  sessionFocus?: string;
  rationale?: string;
  exercises?: AiWorkoutExercise[];
};

type AiWorkoutResponse = {
  splitType?: string;
  rationale?: string;
  sessionCount?: number;
  progressionNotes?: string;
  sessions?: AiWorkoutDay[];
  plan?: AiWorkoutDay[];
  workout?: AiWorkoutDay[] | AiWorkoutExercise[];
};

type OpenAIWorkoutError = Error & {
  code?: string;
  status?: number;
};

type ExerciseLookup = {
  source: ExerciseRecord;
  profile: ReturnType<typeof buildExerciseProfile>;
};

type SanitizedExercise = WorkoutExercise & {
  movementType: string;
  // Treinos com modelo: dados da vaga, usados na montagem dos blocos e no corte
  // por tempo. São removidos antes de salvar (stripTemplateFields).
  templateSlot?: number;
  templateBlock?: string;
  templateCut?: number;
  /** Repetições/descanso já ajustados pela progressão (evita aplicar duas vezes). */
  progressionApplied?: boolean;
};

type MobilitySelectionContext = {
  previousWorkout?: WorkoutPlan | null;
  lastCompletedWorkoutKey?: string | null;
  excludedExerciseIds?: string[];
  // Opcional. Usado apenas para telemetria (gravar qual usuario gerou o
  // treino em public.ai_workout_generations). Nao afeta a logica de geracao.
  userId?: string | null;
  // Instrucoes extras injetadas no final do prompt (usado pelo treino extra).
  extraInstructions?: string[];
};

type BlockWindow = {
  start: number;
  indexes: number[];
  score: number;
};

let hasLoggedMissingWorkoutCacheSecret = false;

function getOpenAIClient() {
  const apiKey = process.env.OPENAI_API_KEY?.trim();

  if (!apiKey) {
    throw new Error("OPENAI_API_KEY não configurada.");
  }

  return new OpenAI({ apiKey });
}

export function buildWorkoutHash(answers: QuizAnswers) {
  const secret = process.env.WORKOUT_CACHE_SECRET?.trim();

  if (!secret) {
    if (!hasLoggedMissingWorkoutCacheSecret) {
      hasLoggedMissingWorkoutCacheSecret = true;
      logWarn("PRIVACY", "Workout cache secret missing; cache hash disabled.");
    }

    return null;
  }

  const cacheKey = {
    planVersion: "pt-v6-time-budget",
    goal: answers.goal,
    experience: answers.experience,
    gender: answers.gender,
    biotype: resolveBodyType(answers),
    days: Number(answers.days) || 0,
    time: Number(answers.time) || 0,
    location: normalizeLocation(typeof answers.location === "string" ? answers.location : "home"),
    equipment: normalizeEquipmentList(answers.equipment),
    // Só entra na chave quando há estilo(s) concreto(s). Para "personal"/indefinido
    // a chave fica idêntica à de hoje → usuários existentes NÃO são regenerados.
    ...(() => {
      const multi = Array.isArray(answers.trainingStyles)
        ? Array.from(new Set(answers.trainingStyles.filter((s) => s && s !== "personal"))).sort()
        : [];
      if (multi.length >= 2) return { trainingStyles: multi };
      if (answers.trainingStyle && answers.trainingStyle !== "personal") return { trainingStyle: answers.trainingStyle };
      return {};
    })()
  };

  return createHmac("sha256", secret).update(JSON.stringify(cacheKey)).digest("hex");
}

function isWorkoutTemplatesEnabled() {
  return process.env.WORKOUT_TEMPLATES_ENABLED?.trim().toLowerCase() === "true";
}

export function filterExercisesForAI(
  answers: QuizAnswers,
  exerciseLibrary: ExerciseRecord[],
  options?: { excludedExerciseIds?: string[] }
) {
  return selectExercisesForAiCatalog(answers, exerciseLibrary, {
    excludeMobility: true,
    excludedExerciseIds: options?.excludedExerciseIds ?? []
  });
}

/**
 * Tier de cada grupo muscular para montagem do catálogo da IA.
 *   Tier 1 (quota base 8) — grandes grupos primários
 *   Tier 2 (quota base 4) — grupos secundários relevantes
 *   Tier 3 (quota base 3) — grupos acessórios
 *   "abs" tratado separadamente com quota base 5
 */
const MUSCLE_TIER_MAP: Record<string, number> = {
  chest: 1, back: 1, quadriceps: 1,
  shoulders: 2, glutes: 2, hamstrings: 2, biceps: 2, triceps: 2,
  calves: 3, lower_back: 3, forearms: 3, adductors: 3, abductors: 3, tibialis: 3, hip_flexors: 3
};

// Cotas por músculo no catálogo enviado à IA. Quanto maior, mais opções a IA tem
// (mais variedade, menos repetição entre treinos) — ao custo de mais tokens.
const TIER_BASE_QUOTAS: Record<number, number> = { 1: 12, 2: 7, 3: 4 };
const ABS_QUOTA_BASE = 7;

/**
 * Músculos que recebem bônus de quota quando o usuário escolhe uma região de ênfase.
 */
const FOCUS_REGION_MUSCLES: Record<string, string[]> = {
  chest: ["chest"],
  back: ["back"],
  legs: ["quadriceps", "hamstrings", "calves"],
  legs_glutes: ["quadriceps", "hamstrings", "calves", "glutes"],
  arms: ["biceps", "triceps"],
  balanced: []
};

function selectExercisesForAiCatalog(
  answers: QuizAnswers,
  exerciseLibrary: ExerciseRecord[],
  options: {
    excludeMobility: boolean;
    excludedExerciseIds?: string[];
  }
) {
  const strategy = buildWorkoutStrategy(answers);
  const allowedEquipment = buildAllowedEquipment(answers);
  const excludedIds = new Set(options.excludedExerciseIds ?? []);
  const genderRules = resolveGenderRules(answers);

  // Filtros base (independentes do estilo de treino).
  const preLevelLibrary = exerciseLibrary
    .filter((exercise) => !excludedIds.has(exercise.id))
    .filter((exercise) => matchesLocation(exercise, answers.location))
    .filter((exercise) => matchesEquipment(exercise, allowedEquipment))
    .filter((exercise) => matchesGoalExerciseType(exercise, strategy.goalStyle))
    // Regras por gênero: homem sem glúteo isolado (exceto ênfase Pernas e Glúteo).
    .filter((exercise) => !isBlockedByGenderRules(exercise, genderRules));

  // Regra estrita de nível: só entra o exercício cuja lista de níveis contém o nível do
  // aluno. Se um músculo ficar com poucas opções, completa com o nível vizinho (opção B).
  const levelResult = applyStrictLevelRule(preLevelLibrary, strategy.level);
  const baseLibrary = levelResult.exercises;
  if (levelResult.fallbackByMuscle.length) {
    logInfo("AI", "Fallback de nivel aplicado (poucas opcoes no nivel do aluno)", {
      user_level: strategy.level,
      min_pool: MIN_LEVEL_POOL,
      muscles: levelResult.fallbackByMuscle
    });
  }

  // Filtro por estilo de treino. Multi-estilo: filtra pela UNIÃO dos estilos do plano.
  const styledLibrary = baseLibrary.filter((exercise) =>
    matchesTrainingStyle(exercise, strategy.trainingStyles)
  );

  // Guardrail: se o filtro de estilo deixar o catálogo pequeno demais para montar
  // um treino decente, cai para o catálogo base (sem filtro de estilo) e registra aviso.
  const MIN_VIABLE_CATALOG = 20;
  const styleFilterApplied = strategy.trainingStyles.some((style) => style !== "personal");
  const styleCatalogTooSmall = styleFilterApplied && styledLibrary.length < MIN_VIABLE_CATALOG;
  if (styleCatalogTooSmall) {
    logWarn("AI", "Catálogo por estilo pequeno demais; usando catálogo base", {
      training_style: strategy.trainingStyle,
      styled_catalog_size: styledLibrary.length,
      base_catalog_size: baseLibrary.length,
      min_viable: MIN_VIABLE_CATALOG
    });
  }
  const chosenLibrary = styleCatalogTooSmall ? baseLibrary : styledLibrary;

  const scored = chosenLibrary
    .map((exercise) => ({
      exercise,
      profile: buildExerciseProfile(exercise),
      score: scoreExerciseForStrategy(exercise, strategy)
    }))
    .filter((entry) => (options.excludeMobility ? entry.profile.movementType !== "mobility" : true))
    .sort((a, b) => b.score - a.score);

  const results: ExerciseRecord[] = [];
  const added = new Set<string>();

  // 1. Mobilidade: mantém lógica atual (seleção local, não via IA)
  if (!options.excludeMobility) {
    for (const item of scored
      .filter((entry) => entry.profile.movementType === "mobility")
      .slice(0, Math.max(2, strategy.sessions.length))) {
      pushExercise(results, added, item.exercise);
    }
  }

  // 2. Catálogo por tier muscular com quota dinâmica
  // Tier 1 primeiro (chest, back, quadriceps), depois tier 2, tier 3 e abs
  // A ordem garante que exercícios compostos relevantes são priorizados
  const nonMobility = scored.filter((entry) => entry.profile.movementType !== "mobility");
  const allMuscles = [...Object.keys(MUSCLE_TIER_MAP), "abs"];

  // Preenche a cota de cada músculo a partir dos candidatos que passam no filtro.
  const fillMuscleQuota = (styleFilter: (exercise: ExerciseRecord) => boolean) => {
    for (const muscle of allMuscles) {
      const quota = calcMuscleQuota(muscle, strategy);
      const candidates = nonMobility.filter(
        (entry) => entry.profile.primaryMuscles.includes(muscle) && styleFilter(entry.exercise)
      );
      let addedForMuscle = 0;
      for (const item of candidates) {
        if (addedForMuscle >= quota) break;
        if (!added.has(item.exercise.id)) {
          pushExercise(results, added, item.exercise);
          addedForMuscle++;
        }
      }
    }
  };

  const concreteStyles = strategy.trainingStyles.filter((style) => style !== "personal");
  if (concreteStyles.length >= 2) {
    // Multi-estilo: cada estilo recebe a própria cota por músculo, garantindo que
    // todos os estilos do plano fiquem bem representados (catálogo maior e equilibrado).
    for (const style of concreteStyles) {
      fillMuscleQuota((exercise) => matchesTrainingStyle(exercise, [style]));
    }
  } else {
    fillMuscleQuota(() => true);
  }

  return results;
}

type FeedbackContext = {
  avgLiked: number | null;
  avgIntensity: number | null;
  sessionCount: number;
  previousWorkoutSummary?: string | null;
  /** Tempo real médio (min) das últimas sessões com tempo confiável. */
  avgRealDurationMinutes?: number | null;
  /** % médio de séries concluídas nessas sessões (0–1). */
  avgCompletionRatio?: number | null;
  timedSessionCount?: number;
};

function buildFeedbackPromptLines(ctx: FeedbackContext, templateMode = false, progression?: ProgressionPlan): string[] {
  const lines: string[] = [];
  const { avgLiked: liked, avgIntensity: intensity } = ctx;

  // Com progressão decidida pelo app (programa novo), ela substitui as orientações
  // genéricas de gosto/intensidade e de tempo (o app ajusta ±1 exercício sozinho).
  if (progression) {
    lines.push(...buildProgressionPromptLines(progression));
  } else if (ctx.sessionCount > 0 && liked !== null && intensity !== null) {
    lines.push("", "HISTÓRICO E PREFERÊNCIAS DO USUÁRIO:");
    if (liked >= 0.7 && intensity >= 3.5) {
      lines.push("Usuário gosta de treinos desafiadores. Manter ou aumentar levemente intensidade e volume.");
    } else if (liked < 0.4 && intensity <= 2) {
      lines.push("Usuário não está engajado e acha o treino fácil demais. Aumentar intensidade, volume e variedade.");
    } else if (liked < 0.4 && intensity >= 4) {
      lines.push("Usuário não está gostando e acha muito difícil. Reduzir dificuldade, priorizar exercícios acessíveis.");
    } else if (liked >= 0.6 && intensity >= 2.5 && intensity <= 3.5) {
      lines.push("Usuário satisfeito com intensidade atual. Manter abordagem, variando exercícios.");
    } else {
      lines.push(`Orientação geral (${ctx.sessionCount} sessões): aprovação ${(liked * 100).toFixed(0)}%, intensidade média ${intensity.toFixed(1)}/5.`);
    }
  }

  // Tempo real de treino (registrado pelo "Treino em andamento"). Só entra com
  // pelo menos 3 sessões de tempo confiável, para não reagir a um dia atípico.
  // Com modelo, o tempo é ajustado pelo app (corte por vaga); não vai para a IA.
  if (!progression && !templateMode && (ctx.timedSessionCount ?? 0) >= 3 && ctx.avgRealDurationMinutes) {
    const completion =
      typeof ctx.avgCompletionRatio === "number" ? ` e concluiu em media ${Math.round(ctx.avgCompletionRatio * 100)}% das series` : "";
    lines.push(
      "",
      "TEMPO REAL DE TREINO:",
      `Nas ultimas ${ctx.timedSessionCount} sessoes o usuario levou em media ${Math.round(ctx.avgRealDurationMinutes)} min por treino${completion}.`,
      "Compare com o Tempo-alvo acima: se o tempo real passa do alvo em mais de 15%, reduza o volume (series ou exercicios) ou os descansos para caber no tempo; se fica abaixo do alvo em mais de 25% e a conclusao das series e alta (80% ou mais), pode aumentar levemente o volume. Conclusao abaixo de 70% indica treino longo ou pesado demais para a rotina dele."
    );
  }

  if (ctx.previousWorkoutSummary) {
    lines.push(
      "",
      templateMode
        ? "TREINO ANTERIOR (apenas para NAO repetir estes exercicios):"
        : "TREINO ANTERIOR (apenas para NAO repetir estes exercicios; NAO use como referencia de quantidade — siga o numero de Exercicios/sessao acima):",
      ctx.previousWorkoutSummary
    );
  }

  return lines;
}

/**
 * Módulo de estilo de treino injetado no prompt. Gated: para "personal" e
 * "musculacao" retorna [] (comportamento tradicional, idêntico ao de hoje).
 * Para HIIT/funcional/calistenia, sobrepõe a estrutura padrão de musculação
 * com as regras do estilo (ver docs/estilos-de-treino.md).
 */
function styleModuleLines(style: TrainingStyle): string[] {
  if (style === "hiit") {
    return [
      "ESTILO HIIT (alta intensidade intervalada). Para treinos deste estilo, IGNORE a tabela de repeticoes por objetivo do system e siga:",
      "- Estruture em CIRCUITOS: blockType 'circuit' nos exercicios principais, agrupados em voltas.",
      "- Trabalho por TEMPO: 'reps' como tempo em segundos no formato string (ex: '30s', '40s'); 20s a 40s.",
      "- Descanso CURTO: 'rest' entre 10 e 20 segundos.",
      "- 'sets' = numero de voltas do circuito: 2 a 4.",
      "- Exercicios explosivos e de corpo inteiro (functional/cardio/compostos); evite isoladores. Assinatura = descanso curto e ritmo continuo."
    ];
  }
  if (style === "funcional") {
    return [
      "ESTILO FUNCIONAL (padroes de movimento). Para treinos deste estilo:",
      "- Organize por padroes (empurrar, puxar, agachar, girar, carregar); multiarticular, muito core/estabilidade.",
      "- Prefira blockType 'circuit' ou 'superset'; evite isoladores.",
      "- 'rest' moderado (30 a 60s). 'reps' 10 a 15, ou tempo para core/estabilidade."
    ];
  }
  if (style === "calistenia") {
    return [
      "ESTILO CALISTENIA (peso corporal, progressoes). Para treinos deste estilo:",
      "- Sem carga externa: dificuldade vem do movimento. Do mais dificil (skill) ao mais facil (resistencia).",
      "- Use isometrias com frequencia (blockType 'isometria', 'reps' como tempo ex '30s').",
      "- Reps altas ate quase a falha nos dinamicos; 'rest' moderado (45 a 75s)."
    ];
  }
  // musculacao: estrutura tradicional (sem modulo extra).
  return [];
}

function buildTrainingStylePromptLines(strategy: WorkoutStrategy): string[] {
  const styles = Array.from(new Set(strategy.trainingStyles.filter((style) => style !== "personal")));
  const modules = styles.flatMap((style) => styleModuleLines(style));

  if (!modules.length) return [];

  const isMulti = strategy.sessions.some(
    (session) => session.trainingStyle && session.trainingStyle !== strategy.sessions[0]?.trainingStyle
  );

  const header = isMulti
    ? [
        "PLANO MULTI-ESTILO: cada treino segue o estilo indicado no campo trainingStyle do respectivo item em sessions (abaixo). Aplique as regras do estilo APENAS aos treinos daquele estilo, e escolha para cada treino SOMENTE exercicios cujo campo trainingStyles (no catalogo) inclua o estilo daquele treino."
      ]
    : [];

  return ["", ...header, ...modules];
}

export async function generateWorkoutWithAI(
  answers: QuizAnswers,
  diagnosis: DiagnosisResult,
  exerciseLibrary: ExerciseRecord[],
  mobilityContext: MobilitySelectionContext = {},
  feedbackContext?: FeedbackContext
): Promise<WorkoutPlan> {
  const openai = getOpenAIClient();
  const strategy = buildWorkoutStrategy(answers);
  // Progressão: só em programa NOVO de quem já tinha programa (não no 1º nem no Treino Extra).
  if (mobilityContext.previousWorkout && !mobilityContext.extraInstructions?.length) {
    strategy.progression = resolveProgressionPlan(
      feedbackContext ?? null,
      strategy.timeAvailable,
      averageProgramDifficulty(mobilityContext.previousWorkout, exerciseLibrary)
    );
    logInfo("AI", "Progressao do programa", { ...strategy.progression });
  }
  const catalogBeforeMobilityFilter = selectExercisesForAiCatalog(answers, exerciseLibrary, {
    excludeMobility: false
  });
  const filteredLibrary = filterExercisesForAI(answers, exerciseLibrary, {
    excludedExerciseIds: mobilityContext.excludedExerciseIds ?? []
  });

  if (!filteredLibrary.length) {
    throw new Error("Nenhum exercício elegível foi encontrado para a IA.");
  }

  const availableExercisesBeforeMobilityFilter = catalogBeforeMobilityFilter.map(buildAiCatalogExercise);

  // Aquecimentos: separados do catálogo principal, enviados como lista opcional ao prompt
  const allowedEquipmentForWarmup = buildAllowedEquipment(answers);
  const warmupRecords = exerciseLibrary
    .filter((ex) => normalizeStoredExerciseType(ex.type ?? ex.metadata?.type) === "warmup")
    .filter((ex) => matchesLocation(ex, answers.location))
    .filter((ex) => matchesEquipment(ex, allowedEquipmentForWarmup));
  const warmupExercises = warmupRecords.map(buildAiCatalogExercise);
  // O aquecimento é enviado à IA numa lista própria (fora da cota por músculo do catálogo).
  // Por isso também precisa estar na lista de nomes permitidos, senão a validação o descarta.
  const filteredIds = new Set(filteredLibrary.map((ex) => ex.id));
  const allowedLibrary = [...filteredLibrary, ...warmupRecords.filter((ex) => !filteredIds.has(ex.id))];

  const mainExercises = filteredLibrary.filter(
    (ex) => normalizeStoredExerciseType(ex.type ?? ex.metadata?.type) !== "warmup"
  );
  const availableExercises = mainExercises.map((exercise) => ({
    ...buildAiCatalogExercise(exercise),
    // Dificuldade 1–5 só quando a progressão precisa (economiza tokens no 1º programa).
    ...(strategy.progression && typeof exercise.difficulty === "number" ? { d: exercise.difficulty } : {})
  }));
  const mobilityExercisesExcludedFromCatalog = Math.max(0, catalogBeforeMobilityFilter.length - filteredLibrary.length);
  const promptCatalogCharsBeforeMobilityFilter = JSON.stringify(availableExercisesBeforeMobilityFilter).length;
  const promptCatalogCharsAfterMobilityFilter = JSON.stringify(availableExercises).length;

  logInfo("AI", "Mobility exercises excluded from AI catalog", {
    total_catalog_before_filter: exerciseLibrary.length,
    ai_catalog_before_mobility_filter: catalogBeforeMobilityFilter.length,
    mobility_excluded_count: mobilityExercisesExcludedFromCatalog,
    approx_catalog_chars_before_mobility_filter: promptCatalogCharsBeforeMobilityFilter,
    approx_catalog_chars_after_mobility_filter: promptCatalogCharsAfterMobilityFilter
  });
  logInfo("AI", "AI exercise catalog size after mobility filter", {
    catalog_size: filteredLibrary.length,
    mobility_candidates_sent_to_ai: availableExercises.filter((exercise) => exercise.movementType === "mobility").length,
    user_level: strategy.level,
    exercises_without_level: filteredLibrary.filter((ex) => !getExerciseLevels(ex).length).length
  });

  // Valores numericos derivados do timeBudget para serem exibidos de forma
  // explicita nas REGRAS do prompt. A IA tende a respeitar melhor alvos
  // numericos concretos do que descricoes qualitativas.
  const budget = strategy.timeBudget;
  const exerciseRangeLabel = `${budget.exerciseCountRange.min} a ${budget.exerciseCountRange.max}`;
  const exerciseTarget = budget.targetExerciseCount;
  const combinedRangeLabel = `${budget.combinedBlockRange.min} a ${budget.combinedBlockRange.max}`;
  const combinedTarget = budget.targetCombinedBlocks;
  const durationWindowLabel = `${budget.minDurationMinutes} a ${budget.maxDurationMinutes}`;
  const targetDurationMinutes = budget.targetDurationMinutes;
  const availableMinutes = budget.availableTimeMinutes;

  // Quantidade de sessoes ÚNICAS esperada no array "plan".
  // uniqueSessionCount <= dayCount: quando menor, os treinos se repetem na semana.
  // Ex: 2 treinos únicos para 4 dias → rotação A-B-A-B no app automaticamente.
  // HIIT é montado pelo app — o prompt descreve APENAS as sessões de outros
  // estilos. Assim o pedido de HIIT não interfere na criação dos demais treinos.
  const aiSessions = strategy.sessions
    .slice(0, strategy.uniqueSessionCount)
    .filter((session) => (session.trainingStyle ?? strategy.trainingStyle) !== "hiit");
  const promptStrategy: WorkoutStrategy = {
    ...strategy,
    sessions: aiSessions,
    uniqueSessionCount: aiSessions.length,
    trainingStyles: strategy.trainingStyles.filter((style) => style !== "hiit")
  };

  const sessionCountTarget = aiSessions.length;
  const expectedSessionLabels = aiSessions
    .map((session) => `Treino ${session.day}`)
    .join(", ");

  // MODELOS DE TREINO (piloto): quando o perfil tem modelo, a IA preenche as vagas
  // e o app valida/monta os blocos. Treinos sem modelo seguem o fluxo atual.
  // Liga/desliga por ambiente: WORKOUT_TEMPLATES_ENABLED=true (DEV). Em produção fica
  // desligado até os modelos ficarem prontos — o treino segue o fluxo atual.
  // Novo programa pega a PRÓXIMA variação do modelo que o aluno tinha (ex.: "não gostei").
  const previousModelCode = mobilityContext.previousWorkout?.templateModelCode ?? null;
  const planSelection = isWorkoutTemplatesEnabled()
    ? await selectPlanTemplates(strategy, aiSessions, previousModelCode)
    : { templates: new Map<string, WorkoutTemplate>(), modelCode: null };
  const sessionTemplates = planSelection.templates;
  const allSessionsTemplated = aiSessions.length > 0 && aiSessions.every((session) => sessionTemplates.has(session.day));
  if (sessionTemplates.size) {
    logInfo("AI", "Modelos de treino selecionados", {
      templates: Object.fromEntries([...sessionTemplates].map(([day, template]) => [day, template.id])),
      model: planSelection.modelCode,
      previous_model: previousModelCode
    });
  }
  const templatePromptLines = sessionTemplates.size
    ? allSessionsTemplated
      ? [...sessionTemplates].flatMap(([day, template]) => ["", ...buildTemplatePromptLines(day, template)])
      : [
          "",
          "MODELOS DE TREINO (obrigatorio nos treinos listados abaixo):",
          "- Nesses treinos o numero de exercicios e o numero de vagas; siga a ordem das vagas.",
          "- Use blockType 'normal' (o app monta os blocos combinados e as tecnicas); aquecimento 'warmup', isometrico 'isometria'.",
          "- A vaga de abdomen vale mesmo que abs nao seja musculo primario da sessao.",
          "- Nunca repita um exercicio entre os treinos; se nao houver opcao para uma vaga, escolha o mais proximo do mesmo musculo.",
          ...[...sessionTemplates].flatMap(([day, template]) => ["", ...buildTemplatePromptLines(day, template)])
        ]
    : [];

  // MODO MODELO (todos os treinos com modelo): prompt enxuto. Catálogo só com os músculos
  // das vagas (uma linha por músculo), sem estratégia/estilos/dados corporais que não mudam a escolha.
  const templateMuscles = collectTemplateMuscles(sessionTemplates.values());
  const promptModelo = [
    strategy.progression
      ? "EXERCICIOS (C = composto, I = isolador, T = isometrico; o numero e a dificuldade 1-5):"
      : "EXERCICIOS (C = composto, I = isolador, T = isometrico):",
    ...buildSlimCatalogLines(availableExercises, templateMuscles),
    ...(warmupExercises.length > 0 ? ["", `AQUECIMENTOS: ${warmupExercises.map((exercise) => exercise.name).join(", ")}`] : []),
    "",
    `Treinos: ${expectedSessionLabels}. Nao repita exercicio entre os treinos; se faltar opcao para uma vaga, use o mais proximo do mesmo musculo.`,
    ...templatePromptLines,
    "",
    "USUARIO:",
    toWorkoutYaml({
      goal: answers.goal,
      nivel: formatLevel(strategy.level),
      gender: answers.gender,
      age: answers.age,
      ...(strategy.focusRegion && strategy.focusRegion !== "balanced" ? { muscle_focus: strategy.focusRegion } : {})
    }),
    ...(feedbackContext ? buildFeedbackPromptLines(feedbackContext, true, strategy.progression) : []),
    ...(!feedbackContext && strategy.progression ? buildProgressionPromptLines(strategy.progression) : []),
    ...buildGenderRulePromptLines(resolveGenderRules(answers)),
    ...(mobilityContext.extraInstructions ?? [])
  ].join("\n");

  // User message: exercícios primeiro (semi-estático, maximiza prefixo cacheável),
  // depois os dados dinâmicos (restrições, estratégia, usuário).
  // Formato YAML reduz ~30% dos tokens vs JSON formatado.
  const promptMontagemTreino = [
    "EXERCÍCIOS DISPONÍVEIS:",
    toWorkoutYaml(availableExercises),
    "",
    ...(warmupExercises.length > 0
      ? [
          "AQUECIMENTOS DISPONÍVEIS:",
          toWorkoutYaml(warmupExercises),
          ""
        ]
      : []),
    "RESTRIÇÕES OBRIGATÓRIAS:",
    `- Sessoes: exatamente ${sessionCountTarget} (${expectedSessionLabels}), focos distintos conforme sessions abaixo`,
    "- Cada treino deve ser COMPLETO e NAO repetir exercicios dos outros treinos.",
    ...(allSessionsTemplated
      ? []
      : [
          `- Exercicios/sessao${sessionTemplates.size ? " (treinos SEM modelo)" : ""}: OBRIGATORIO ${exerciseRangeLabel} exercicios por treino (alvo ${exerciseTarget}); mobilidade NAO conta.`
        ]),
    ...(promptStrategy.trainingStyles.some((style) => style === "funcional") || allSessionsTemplated
      ? []
      : [`- Blocos combinados/sessao: ${combinedRangeLabel} (alvo ${combinedTarget})`]),
    `- Tempo-alvo: ${targetDurationMinutes} min (janela ${durationWindowLabel} min, disponivel: ${availableMinutes} min)`,
    ...(strategy.focusRegion && strategy.focusRegion !== "balanced"
      ? [`- Treino A OBRIGATORIAMENTE deve ser o primeiro treino da semana e DEVE priorizar os músculos de muscle_focus (${strategy.focusRegion}); os exercícios desse grupo muscular devem ocupar a maior parte do volume do Treino A`]
      : []),
    ...buildTrainingStylePromptLines(promptStrategy),
    ...templatePromptLines,
    "",
    "ESTRATEGIA BASE OBRIGATORIA:",
    toWorkoutYaml(buildCoachBrief(promptStrategy)),
    "",
    "DADOS DO USUÁRIO:",
    toWorkoutYaml({
      age: answers.age,
      weight: answers.weight,
      height: answers.height,
      goal: answers.goal,
      days: strategy.dayCount,
      time: strategy.timeAvailable,
      // equipment removido: o catálogo já vem filtrado pelo equipamento do usuário,
      // então a IA não consegue escolher fora dele — enviar de novo seria redundante.
      gender: answers.gender,
      // experiencia em texto legível (nivel) em vez do código cru "gt_1_year".
      nivel: formatLevel(strategy.level),
      body_type: resolveBodyType(answers),
      ...(strategy.focusRegion && strategy.focusRegion !== "balanced"
        ? { muscle_focus: strategy.focusRegion }
        : {})
    }),
    ...(feedbackContext ? buildFeedbackPromptLines(feedbackContext, false, strategy.progression) : []),
    ...(!feedbackContext && strategy.progression ? buildProgressionPromptLines(strategy.progression) : []),
    ...buildGenderRulePromptLines(resolveGenderRules(answers)),
    ...(mobilityContext.extraInstructions ?? [])
  ].join("\n");
  const systemPrompt = allSessionsTemplated ? WORKOUT_TEMPLATE_SYSTEM_PROMPT : WORKOUT_SYSTEM_PROMPT;
  const userPrompt = allSessionsTemplated ? promptModelo : promptMontagemTreino;

  logInfo("AI", "AI prompt payload diagnostics", {
    system_prompt_chars: systemPrompt.length,
    user_prompt_chars: userPrompt.length,
    total_prompt_chars: systemPrompt.length + userPrompt.length,
    prompt_catalog_chars_before_mobility_filter: promptCatalogCharsBeforeMobilityFilter,
    prompt_catalog_chars_after_mobility_filter: promptCatalogCharsAfterMobilityFilter
  });

  // Telemetria: modelo/tempo/tokens usados para alimentar o dashboard admin
  // de observabilidade da IA (public.ai_workout_generations).
  const telemetryModel = getWorkoutModel();
  const telemetryStartedAt = Date.now();

  // Plano 100% HIIT: o app monta tudo localmente (buildLocalHiitExercises),
  // então NÃO há motivo para chamar a OpenAI — economiza tokens/custo. A IA só é
  // chamada quando há algum treino de outro estilo no plano.
  const allHiit = strategy.sessions
    .slice(0, strategy.uniqueSessionCount)
    .every((session) => (session.trainingStyle ?? strategy.trainingStyle) === "hiit");

  if (allHiit) {
    logInfo("AI", "Plano 100% HIIT — montado localmente, sem chamada à OpenAI", {
      session_count: strategy.uniqueSessionCount
    });

    const localHiitPlan = validateAndBuildWorkoutPlan(
      {
        splitType: strategy.splitType,
        sessionCount: strategy.uniqueSessionCount,
        plan: strategy.sessions.slice(0, strategy.uniqueSessionCount).map((session) => ({
          day: session.day,
          title: `Treino ${session.day}`,
          splitType: strategy.splitType,
          exercises: []
        }))
      } as AiWorkoutResponse,
      answers,
      diagnosis,
      exerciseLibrary,
      allowedLibrary,
      strategy,
      mobilityContext
    );

    if (!localHiitPlan) {
      throw new Error("Não foi possível montar o treino HIIT localmente.");
    }

    await recordWorkoutGeneration({
      userId: mobilityContext.userId ?? null,
      model: "local-hiit",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      promptChars: 0,
      responseChars: 0,
      catalogSizeBeforeFilter: catalogBeforeMobilityFilter.length,
      catalogSizeAfterFilter: filteredLibrary.length,
      promptBody: "",
      responseBody: "",
      splitType: strategy.splitType ?? null,
      dayCount: strategy.dayCount ?? null,
      durationMs: Date.now() - telemetryStartedAt,
      status: "success"
    }).catch(() => {});

    return localHiitPlan;
  }

  try {
    logInfo("AI", "Workout AI request started", {
      split_type: strategy.splitType,
      session_count: strategy.sessions.length,
      body_type_raw: answers.body_type_raw ?? answers.wrist ?? null,
      body_type: resolveBodyType(answers)
    });

    const response = await openai.chat.completions.create({
      model: telemetryModel,
      ...getModelSamplingParams(telemetryModel, 0.6),
      messages: [
        {
          role: "system",
          content: systemPrompt
        },
        {
          role: "user",
          content: userPrompt
        }
      ]
    });

    const treinoIA = response.choices[0]?.message?.content;
    logInfo("AI", "Workout AI response received", {
      has_content: Boolean(treinoIA),
      choice_count: response.choices.length
    });

    // Captura metricas antes da validacao para que, mesmo se a validacao
    // falhar, a gente consiga registrar a geracao como "error" com os
    // numeros reais da chamada (tokens, custo, duracao).
    const telemetryDurationMs = Date.now() - telemetryStartedAt;
    const telemetryResponseBody = treinoIA ?? "";
    const telemetryUsage = response.usage ?? null;

    if (!treinoIA) {
      await recordWorkoutGeneration({
        userId: mobilityContext.userId ?? null,
        model: telemetryModel,
        promptTokens: telemetryUsage?.prompt_tokens ?? null,
        completionTokens: telemetryUsage?.completion_tokens ?? null,
        totalTokens: telemetryUsage?.total_tokens ?? null,
        promptChars: systemPrompt.length + userPrompt.length,
        responseChars: 0,
        catalogSizeBeforeFilter: catalogBeforeMobilityFilter.length,
        catalogSizeAfterFilter: filteredLibrary.length,
        promptBody: userPrompt,
        responseBody: "",
        splitType: strategy.splitType ?? null,
        dayCount: strategy.dayCount ?? null,
        durationMs: telemetryDurationMs,
        status: "error",
        errorMessage: "OpenAI retornou resposta vazia"
      });
      throw new Error("A OpenAI não retornou conteúdo para o treino.");
    }

    const parsed = extractAiWorkoutResponse(treinoIA);
    const validated = validateAndBuildWorkoutPlan(
      parsed,
      answers,
      diagnosis,
      exerciseLibrary,
      allowedLibrary,
      strategy,
      mobilityContext,
      sessionTemplates
    );

    if (!validated) {
      await recordWorkoutGeneration({
        userId: mobilityContext.userId ?? null,
        model: telemetryModel,
        promptTokens: telemetryUsage?.prompt_tokens ?? null,
        completionTokens: telemetryUsage?.completion_tokens ?? null,
        totalTokens: telemetryUsage?.total_tokens ?? null,
        promptChars: systemPrompt.length + userPrompt.length,
        responseChars: telemetryResponseBody.length,
        catalogSizeBeforeFilter: catalogBeforeMobilityFilter.length,
        catalogSizeAfterFilter: filteredLibrary.length,
        promptBody: userPrompt,
        responseBody: telemetryResponseBody,
        splitType: strategy.splitType ?? null,
        dayCount: strategy.dayCount ?? null,
        durationMs: telemetryDurationMs,
        status: "error",
        errorMessage: "Validação pós-IA falhou"
      });
      throw new Error("A resposta da IA não passou na validação do backend.");
    }

    await recordWorkoutGeneration({
      userId: mobilityContext.userId ?? null,
      model: telemetryModel,
      promptTokens: telemetryUsage?.prompt_tokens ?? null,
      completionTokens: telemetryUsage?.completion_tokens ?? null,
      totalTokens: telemetryUsage?.total_tokens ?? null,
      promptChars: userPrompt.length,
      responseChars: telemetryResponseBody.length,
      catalogSizeBeforeFilter: catalogBeforeMobilityFilter.length,
      catalogSizeAfterFilter: filteredLibrary.length,
      promptBody: userPrompt,
      responseBody: telemetryResponseBody,
      splitType: strategy.splitType ?? null,
      dayCount: strategy.dayCount ?? null,
      durationMs: telemetryDurationMs,
      status: "success"
    });

    validated.templateModelCode = planSelection.modelCode;
    return validated;
  } catch (error) {
    logError("AI", "OpenAI request failed", {
      code: typeof error === "object" && error && "code" in error ? (error as OpenAIWorkoutError).code ?? null : null,
      status: typeof error === "object" && error && "status" in error ? (error as OpenAIWorkoutError).status ?? null : null,
      message: error instanceof Error ? error.message : "unknown"
    });

    // Se o erro aconteceu ANTES de a gente conseguir gravar telemetria manual
    // (falha de rede, quota, etc.), ainda assim registramos uma linha com
    // status="error" para o dashboard mostrar o incidente.
    const alreadyRecorded =
      error instanceof Error &&
      (error.message === "A OpenAI não retornou conteúdo para o treino." ||
        error.message === "A resposta da IA não passou na validação do backend.");

    if (!alreadyRecorded) {
      await recordWorkoutGeneration({
        userId: mobilityContext.userId ?? null,
        model: telemetryModel,
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        promptChars: systemPrompt.length + userPrompt.length,
        responseChars: 0,
        catalogSizeBeforeFilter: catalogBeforeMobilityFilter.length,
        catalogSizeAfterFilter: filteredLibrary.length,
        promptBody: userPrompt,
        responseBody: "",
        splitType: strategy.splitType ?? null,
        dayCount: strategy.dayCount ?? null,
        durationMs: Date.now() - telemetryStartedAt,
        status: "error",
        errorMessage: error instanceof Error ? error.message : "unknown"
      });
    }

    if (isOpenAIQuotaError(error)) {
      const quotaError = new Error("IA indisponível no momento. Tente novamente mais tarde.") as OpenAIWorkoutError;
      quotaError.code = "insufficient_quota";
      quotaError.status = 429;
      throw quotaError;
    }

    throw error;
  }
}

/**
 * Modelo usado nas chamadas de treino. Configurável por OPENAI_WORKOUT_MODEL.
 * Padrão continua gpt-4o-mini até a migração ser ligada (OpenAI aposenta em 14/01/2027).
 */
function getWorkoutModel(): string {
  return process.env.OPENAI_WORKOUT_MODEL?.trim() || "gpt-4o-mini";
}

/**
 * Parâmetros de amostragem por família de modelo. Os modelos GPT-6 são de
 * raciocínio: rodamos com reasoning_effort "none" (rápido e barato, ~5-6 s) e
 * mantemos temperature. Em outros esforços a API rejeitaria temperature (400).
 */
function getModelSamplingParams(model: string, temperature: number) {
  if (model.startsWith("gpt-6")) {
    return { temperature, reasoning_effort: "none" } as { temperature: number };
  }
  return { temperature };
}

export async function runWorkoutTestPrompt(prompt = "Crie um treino de peito simples") {
  const openai = getOpenAIClient();
  logInfo("AI", "Workout test prompt started");

  const response = await openai.chat.completions.create({
    model: getWorkoutModel(),
    ...getModelSamplingParams(getWorkoutModel(), 0.7),
    messages: [{ role: "user", content: prompt }]
  });

  const content = response.choices[0]?.message?.content;

  if (!content) {
    throw new Error("A OpenAI não retornou conteúdo.");
  }

  return content;
}

export function isOpenAIQuotaError(error: unknown) {
  if (!error || typeof error !== "object") {
    return false;
  }

  const maybeError = error as {
    code?: string;
    status?: number;
    error?: { code?: string };
  };

  return (
    maybeError.code === "insufficient_quota" ||
    maybeError.status === 429 ||
    maybeError.error?.code === "insufficient_quota"
  );
}

function buildAiCatalogExercise(exercise: ExerciseRecord) {
  const profile = buildExerciseProfile(exercise);

  // recommendedBlockTypes removido (definido pelo estilo). Em troca, enviamos
  // trainingStyles: assim a IA aloca cada exercício no treino do estilo certo
  // (essencial no multi-estilo). O local NÃO vai aqui — o catálogo já é filtrado
  // pelo local do usuário, então seria redundante.
  return {
    name: exercise.name,
    primaryMuscles: profile.primaryMuscles,
    secondaryMuscles: profile.secondaryMuscles,
    movementType: profile.movementType,
    trainingStyles: normalizeStringArray(exercise.training_styles).map((value) => value.toLowerCase().trim())
  };
}

function extractAiWorkoutResponse(content: string): AiWorkoutResponse {
  const raw = content.trim();
  const fencedMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = fencedMatch?.[1]?.trim() ?? raw;
  const data = JSON.parse(jsonText) as AiWorkoutResponse;

  if (Array.isArray(data.sessions) && !data.plan) {
    data.plan = data.sessions;
  }

  if (data.plan && !data.workout) {
    data.workout = data.plan;
  }

  return data;
}

function validateAndBuildWorkoutPlan(
  aiResponse: AiWorkoutResponse,
  answers: QuizAnswers,
  diagnosis: DiagnosisResult,
  exerciseLibrary: ExerciseRecord[],
  allowedLibrary: ExerciseRecord[],
  strategy: WorkoutStrategy,
  mobilityContext: MobilitySelectionContext,
  sessionTemplates: Map<string, WorkoutTemplate> = new Map()
): WorkoutPlan | null {
  const responseData = aiResponse as AiWorkoutResponse & {
    workout?: AiWorkoutDay[] | AiWorkoutExercise[];
  };

  let normalizedPlan: AiWorkoutDay[] | null = null;

  if (Array.isArray(aiResponse.plan) && aiResponse.plan.length) {
    normalizedPlan = aiResponse.plan;
  } else if (Array.isArray(responseData.workout) && responseData.workout.length) {
    const firstItem = responseData.workout[0];

    if (firstItem && typeof firstItem === "object" && "exercises" in firstItem) {
      normalizedPlan = responseData.workout as AiWorkoutDay[];
    } else {
      normalizedPlan = [
        {
          day: "A",
          title: "Treino A",
          splitType: strategy.splitType,
          sessionFocus: strategy.sessions[0]?.sessionFocus ?? "Sessão principal",
          rationale: strategy.sessions[0]?.rationale ?? strategy.rationale,
          exercises: responseData.workout as AiWorkoutExercise[]
        }
      ];
    }
  }

  if (!normalizedPlan?.length) {
    throw new Error("Formato inválido da IA");
  }

  const exerciseMap = new Map<string, ExerciseLookup>(
    exerciseLibrary.map((exercise) => [
      exercise.name.trim().toLowerCase(),
      {
        source: exercise,
        profile: buildExerciseProfile(exercise)
      }
    ])
  );

  // Conjunto de nomes de exercícios que o usuário PODE receber
  // (já filtrados por equipamento, localização, exclusões etc.).
  // Serve como segunda camada de validação: se a IA responder com um
  // exercício que existe no banco mas não está no catálogo permitido,
  // esse exercício é descartado em sanitizeAiDayExercises.
  const allowedNames = new Set(
    allowedLibrary.map((exercise) => exercise.name.trim().toLowerCase())
  );

  const sections: WorkoutSection[] = [];
  const sectionEstimates: ReturnType<typeof estimateWorkoutSectionDuration>[] = [];

  // Garante unicidade de exercícios em todo o plano (cross-session).
  // Cada nome que passar pela sanitização entra aqui e é bloqueado nas próximas sessões.
  const usedAcrossSessions = new Set<string>();

  // Conta as sessões HIIT para alternar o formato (Tabata, 45/15, AMRAP, EMOM, Pirâmide).
  let hiitSessionCount = 0;
  // Cursor na resposta da IA: a IA só devolve as sessões NÃO-HIIT (o HIIT é do app),
  // então mapeamos cada sessão não-HIIT da estratégia ao próximo item da resposta.
  let aiCursor = 0;
  // Regras por gênero (glúteo isolado p/ homem, máx. 1 isolador de braço p/ mulher).
  const genderRules = resolveGenderRules(answers);

  for (const [index, blueprint] of strategy.sessions.slice(0, strategy.uniqueSessionCount).entries()) {
    // HIIT: o app monta o treino inteiro. Demais estilos: usa a resposta da IA.
    const isHiitSession = (blueprint.trainingStyle ?? strategy.trainingStyle) === "hiit";
    const day: AiWorkoutDay = isHiitSession
      ? ({ day: blueprint.day, title: `Treino ${blueprint.day}`, splitType: strategy.splitType, exercises: [] } as AiWorkoutDay)
      : ((normalizedPlan[aiCursor++] as AiWorkoutDay | undefined) ??
          ({ day: blueprint.day, title: `Treino ${blueprint.day}`, splitType: strategy.splitType, exercises: [] } as AiWorkoutDay));
    const rawExercises = Array.isArray(day.exercises) ? day.exercises : [];
    const template = isHiitSession ? undefined : sessionTemplates.get(blueprint.day);
    const sanitizedRaw = isHiitSession
      ? buildLocalHiitExercises(strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions)
      : template
        ? fillTemplateSlots(rawExercises, template, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions, genderRules)
        : sanitizeAiDayExercises(rawExercises, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
    const genderCheck = enforceGenderRulesOnSession(sanitizedRaw, genderRules);
    if (genderCheck.removed.length) {
      logInfo("AI", "Regra por genero removeu exercicios", {
        session: blueprint.day,
        removed: genderCheck.removed.map((exercise) => exercise.name)
      });
    }
    const sanitized = genderCheck.kept;

    if (!sanitized.length) {
      logWarn("AI", "Workout session adjusted after sanitization", { session_index: index + 1, hiit: isHiitSession });
      continue;
    }

    const aiMobilityExercises = sanitized.filter((exercise) => exercise.blockType === "mobility");
    const exercises = sanitized.filter((exercise) => exercise.blockType !== "mobility");

    if (aiMobilityExercises.length) {
      logInfo("AI", "Mobility returned by AI was ignored and replaced locally", {
        ignored_mobility_count: aiMobilityExercises.length,
        session_index: index + 1
      });
    }

    if (!exercises.length) {
      logWarn("AI", "Workout AI session adjusted after exercise validation");
      continue;
    }

    // Garantia do app: todo treino de musculação/personal tem 1 aquecimento. Se a IA não
    // mandou (a lista era opcional), o app escolhe um que combine com os músculos da sessão.
    const exercisesWithWarmup = ensureSessionWarmup({
      exercises,
      strategy,
      blueprint,
      exerciseMap,
      answers,
      excludedExerciseIds: mobilityContext.excludedExerciseIds ?? [],
      usedAcrossSessions,
      template
    });

    const mobility = selectLocalMobilityExercises({
      answers,
      strategy,
      blueprint,
      exerciseMap,
      sectionExercises: exercisesWithWarmup,
      previousWorkout: mobilityContext.previousWorkout,
      lastCompletedWorkoutKey: mobilityContext.lastCompletedWorkoutKey
    });

    const fittedSession = fitSessionToTimeBudget({
      mobility,
      exercises: exercisesWithWarmup,
      strategy,
      blueprint,
      exerciseMap,
      allowedNames,
      usedAcrossSessions
    });
    const structuredExercises = fittedSession.structuredExercises;
    const sessionFocus =
      buildSessionFocusLabel(
        typeof day.sessionFocus === "string" && day.sessionFocus.trim() ? day.sessionFocus.trim() : undefined,
        structuredExercises,
        blueprint
      ) || blueprint.sessionFocus;
    const progressionTip = buildSectionProgressionTip(strategy, structuredExercises);

    // HIIT: encaixa os exercícios num FORMATO pré-moldado (Tabata, 45/15, AMRAP,
    // EMOM, Pirâmide), alternando entre as sessões HIIT. O app passa a ser dono da
    // estrutura — tudo vira um circuito único, sem "circuito perdido".
    let items = fittedSession.items;
    let flattened = fittedSession.flattened;
    let sessionFormat: HiitFormat | undefined;
    let estimatedMinutes = fittedSession.estimate.totalMinutes;
    let durationRangeLabel = fittedSession.estimate.durationRange;
    if ((blueprint.trainingStyle ?? strategy.trainingStyle) === "hiit" && structuredExercises.length) {
      const formatted = applyHiitFormat(structuredExercises, strategy, hiitSessionCount);
      hiitSessionCount += 1;
      sessionFormat = formatted.format;
      items = buildWorkoutSectionItems(fittedSession.mobility, formatted.exercises);
      flattened = flattenWorkoutSectionItems(items);
      // HIIT dura 10-30 min — exibe o tempo capado, não o do formulário.
      estimatedMinutes = clamp(strategy.timeBudget.targetDurationMinutes, 10, 30);
      durationRangeLabel = `${estimatedMinutes} min`;
    }
    sectionEstimates.push(fittedSession.estimate);

    sections.push({
      title: `Treino ${normalizeDayLabel(day.day ?? day.title ?? day.name, index)}`,
      subtitle: sessionFocus,
      focus: normalizeFocus(day.focus, blueprint.primaryMuscles[0] ?? "full_body"),
      splitType: typeof day.splitType === "string" && day.splitType.trim() ? day.splitType : strategy.splitType,
      trainingStyle: blueprint.trainingStyle ?? strategy.trainingStyle,
      sessionFormat,
      sessionFocus,
      focusLabel: sessionFocus,
      rationale:
        typeof day.rationale === "string" && day.rationale.trim() ? day.rationale.trim() : blueprint.rationale,
      progressionTip,
      estimatedDurationMinutes: estimatedMinutes,
      durationRange: durationRangeLabel,
      timeFitRationale: buildSectionTimeFitRationale(strategy, fittedSession.estimate, items),
      mobility: flattened.mobility,
      exercises: flattened.exercises,
      items
    });
  }

  if (!sections.length) {
    throw new Error("Formato inválido da IA");
  }

  const durationSummary = summarizeWorkoutDurations(sectionEstimates, strategy.timeBudget);

  return {
    title: `Sugestão ${diagnosis.title}`,
    subtitle: `${strategy.splitLabel} pensado para ${formatGoal(answers.goal)} com foco em eficiencia real.`,
    estimatedDuration: durationSummary.durationRange,
    estimatedDurationMinutes: durationSummary.estimatedDurationMinutes,
    durationRange: durationSummary.durationRange,
    timeFitRationale: durationSummary.timeFitRationale,
    focus: [
      `Divisao: ${strategy.splitLabel}`,
      `Objetivo: ${formatGoal(answers.goal)}`,
      `Nivel: ${formatLevel(strategy.level)}`,
      `Frequencia: ${strategy.dayCount} dia(s)`,
      `Tempo por sessão: ${durationSummary.durationRange}`
    ],
    splitType: strategy.splitType,
    trainingStyle: strategy.trainingStyle,
    trainingStyles: strategy.trainingStyles,
    rationale:
      typeof aiResponse.rationale === "string" && aiResponse.rationale.trim() ? aiResponse.rationale.trim() : strategy.rationale,
    sessionCount: sections.length,
    progressionNotes:
      typeof aiResponse.progressionNotes === "string" && aiResponse.progressionNotes.trim()
        ? aiResponse.progressionNotes.trim()
        : buildPlanProgressionNotes(strategy, sections),
    sections,
    exercises: sections.flatMap((section) => [...section.mobility, ...section.exercises])
  };
}

function selectLocalMobilityExercises(input: {
  answers: QuizAnswers;
  strategy: WorkoutStrategy;
  blueprint: SessionBlueprint;
  exerciseMap: Map<string, ExerciseLookup>;
  sectionExercises: SanitizedExercise[];
  previousWorkout?: WorkoutPlan | null;
  lastCompletedWorkoutKey?: string | null;
}) {
  const desiredCount = getMobilityExerciseTargetCount(input.strategy.timeBudget.availableTimeMinutes);
  const targetMuscles = resolveMobilityTargetMuscles(input.sectionExercises, input.blueprint);
  const previousMobilityNames = getPreviousMobilityNames(input.previousWorkout, input.lastCompletedWorkoutKey);
  const allowedEquipment = buildAllowedEquipment(input.answers);
  const allMobilityLookups = Array.from(input.exerciseMap.values()).filter((lookup) => lookup.profile.movementType === "mobility");
  const strictMobilityLookups = allMobilityLookups
    .filter((lookup) => matchesLocation(lookup.source, input.answers.location))
    .filter((lookup) => matchesEquipment(lookup.source, allowedEquipment));
  const strictGroupLookups = strictMobilityLookups.filter((lookup) => matchesMobilityTargets(lookup.profile, targetMuscles));
  const strictLevelLookups = strictGroupLookups.filter((lookup) =>
    matchesMobilityLevel(lookup.source, input.strategy.level, false, false)
  );
  const strictNoRepeatLookups = strictLevelLookups.filter((lookup) => {
    const nameKey = normalizeText(lookup.source.name);
    return Boolean(nameKey) && !previousMobilityNames.has(nameKey);
  });

  const selected: SanitizedExercise[] = [];
  const selectedNames = new Set<string>();
  let selectedStage = "strict";
  const stages = [
    { label: "strict", relaxLevel: false, relaxGroup: false, allowRepeat: false, allowAnyLevel: false, relaxLocationEquipment: false },
    { label: "level_fallback", relaxLevel: true, relaxGroup: false, allowRepeat: false, allowAnyLevel: false, relaxLocationEquipment: false },
    { label: "group_fallback", relaxLevel: true, relaxGroup: true, allowRepeat: false, allowAnyLevel: false, relaxLocationEquipment: false },
    { label: "repeat_fallback", relaxLevel: true, relaxGroup: true, allowRepeat: true, allowAnyLevel: false, relaxLocationEquipment: false },
    { label: "equipment_location_fallback", relaxLevel: true, relaxGroup: true, allowRepeat: true, allowAnyLevel: false, relaxLocationEquipment: true },
    { label: "any_mobility_available", relaxLevel: true, relaxGroup: true, allowRepeat: true, allowAnyLevel: true, relaxLocationEquipment: true }
  ] as const;

  for (const stage of stages) {
    const sourceLookups = stage.relaxLocationEquipment ? allMobilityLookups : strictMobilityLookups;
    const candidates = sourceLookups
      .filter((lookup) => {
        const nameKey = normalizeText(lookup.source.name);
        if (!nameKey || selectedNames.has(nameKey)) {
          return false;
        }

        if (!stage.allowRepeat && previousMobilityNames.has(nameKey)) {
          return false;
        }

        if (!stage.relaxGroup && !matchesMobilityTargets(lookup.profile, targetMuscles)) {
          return false;
        }

        return matchesMobilityLevel(lookup.source, input.strategy.level, stage.relaxLevel, stage.allowAnyLevel);
      })
      .sort((left, right) => compareMobilityCandidates(left, right, targetMuscles, input.strategy.level));

    for (const candidate of candidates) {
      const nameKey = normalizeText(candidate.source.name);

      if (!nameKey || selectedNames.has(nameKey)) {
        continue;
      }

      selected.push(buildCatalogMobilityExercise(candidate, input.strategy, input.blueprint));
      selectedNames.add(nameKey);
      selectedStage = stage.label;

      if (selected.length >= desiredCount) {
        logInfo("AI", "Local mobility selection diagnostics", {
          available_time_field: "answers.time",
          available_time_raw: input.answers.time,
          strategy_time_available: input.strategy.timeAvailable,
          time_budget_available: input.strategy.timeBudget.availableTimeMinutes,
          expected_mobility_count: desiredCount,
          total_mobility_catalog: allMobilityLookups.length,
          mobility_after_location_equipment_filter: strictMobilityLookups.length,
          mobility_after_group_filter: strictGroupLookups.length,
          mobility_after_level_filter: strictLevelLookups.length,
          mobility_after_previous_workout_filter: strictNoRepeatLookups.length,
          inserted_mobility_count: selected.length,
          selected_stage: selectedStage,
          target_muscles: targetMuscles
        });
        return selected;
      }
    }
  }

  const finalSelection = selected.length ? selected : [buildFallbackMobility(input.blueprint)];

  logInfo("AI", "Local mobility selection diagnostics", {
    available_time_field: "answers.time",
    available_time_raw: input.answers.time,
    strategy_time_available: input.strategy.timeAvailable,
    time_budget_available: input.strategy.timeBudget.availableTimeMinutes,
    expected_mobility_count: desiredCount,
    total_mobility_catalog: allMobilityLookups.length,
    mobility_after_location_equipment_filter: strictMobilityLookups.length,
    mobility_after_group_filter: strictGroupLookups.length,
    mobility_after_level_filter: strictLevelLookups.length,
    mobility_after_previous_workout_filter: strictNoRepeatLookups.length,
    inserted_mobility_count: finalSelection.length,
    selected_stage: selectedStage,
    target_muscles: targetMuscles
  });

  if (finalSelection.length < desiredCount) {
    logWarn("AI", "Local mobility selection under target", {
      expected_mobility_count: desiredCount,
      inserted_mobility_count: finalSelection.length,
      total_mobility_catalog: allMobilityLookups.length,
      mobility_after_location_equipment_filter: strictMobilityLookups.length
    });
  }

  return finalSelection;
}

// Regiões corporais usadas para manter a mobilidade coerente com o treino do dia.
// O eixo central (abdômen/lombar) é "core": não define sozinho a região do treino
// e é compatível tanto com dias de tronco quanto de perna.
const UPPER_BODY_MUSCLES = new Set([
  "chest",
  "back",
  "shoulders",
  "biceps",
  "triceps",
  "lats",
  "trapezius",
  "forearms"
]);
const LOWER_BODY_MUSCLES = new Set([
  "quadriceps",
  "hamstrings",
  "glutes",
  "calves",
  "adductors",
  "abductors",
  "hip_flexors",
  "tibialis"
]);

function getMuscleRegion(muscle: string): "upper" | "lower" | "core" | null {
  const normalized = normalizeWorkoutMuscle(muscle) ?? muscle;
  if (UPPER_BODY_MUSCLES.has(normalized)) return "upper";
  if (LOWER_BODY_MUSCLES.has(normalized)) return "lower";
  if (normalized === "abs" || normalized === "lower_back") return "core";
  return null;
}

function resolveMobilityTargetMuscles(exercises: SanitizedExercise[], blueprint: SessionBlueprint) {
  // 1. Semear a partir dos músculos PRIMÁRIOS de cada exercício (o que o dia realmente
  //    treina). Músculos estabilizadores que aparecem só como secundários — como a lombar
  //    num exercício de braço — não devem definir a mobilidade do dia.
  const muscleCounts = new Map<string, number>();

  exercises.forEach((exercise) => {
    const primaryMuscles = exercise.primaryMuscles?.length
      ? exercise.primaryMuscles
      : exercise.muscleGroups ?? [];

    primaryMuscles.forEach((muscle) => {
      if (!muscle || muscle === "full_body") {
        return;
      }

      muscleCounts.set(muscle, (muscleCounts.get(muscle) ?? 0) + 1);
    });
  });

  const directMuscles = Array.from(muscleCounts.entries())
    .sort((left, right) => right[1] - left[1])
    .map(([muscle]) => muscle);
  const seedMuscles = directMuscles.length
    ? directMuscles
    : [...blueprint.primaryMuscles, ...blueprint.secondaryMuscles];

  // 2. Descobrir a região dominante do dia (superior x inferior) pelos músculos-semente.
  //    Empate ou indefinido (ex.: full body) => não restringe, mantém o comportamento amplo.
  let upperVotes = 0;
  let lowerVotes = 0;
  seedMuscles.forEach((muscle) => {
    const region = getMuscleRegion(muscle);
    if (region === "upper") upperVotes += 1;
    else if (region === "lower") lowerVotes += 1;
  });
  const dominantRegion =
    upperVotes === lowerVotes ? null : upperVotes > lowerVotes ? "upper" : "lower";

  // 3. Expandir para os músculos relacionados.
  const expanded = new Set<string>();
  seedMuscles.forEach((muscle) => {
    expandMobilityMuscles(muscle).forEach((item) => {
      if (item && item !== "full_body") {
        expanded.add(item);
      }
    });
  });

  // 4. Remover músculos da região oposta ao treino, para uma perna/quadril não vazar num
  //    dia de tronco (e vice-versa). O eixo central (core) permanece.
  if (dominantRegion) {
    const opposite = dominantRegion === "upper" ? "lower" : "upper";
    Array.from(expanded).forEach((muscle) => {
      if (getMuscleRegion(muscle) === opposite) {
        expanded.delete(muscle);
      }
    });
  }

  return Array.from(expanded);
}

function expandMobilityMuscles(muscle: string) {
  const normalized = normalizeWorkoutMuscle(muscle) ?? muscle;
  const relationMap: Record<string, string[]> = {
    chest: ["chest", "shoulders", "back"],
    back: ["back", "shoulders", "lower_back"],
    shoulders: ["shoulders", "chest", "back"],
    biceps: ["biceps", "back", "shoulders"],
    triceps: ["triceps", "shoulders", "chest"],
    quadriceps: ["quadriceps", "glutes", "adductors", "hip_flexors", "calves", "tibialis"],
    hamstrings: ["hamstrings", "glutes", "adductors", "lower_back"],
    glutes: ["glutes", "hamstrings", "adductors", "abductors", "hip_flexors"],
    calves: ["calves", "tibialis", "quadriceps"],
    abs: ["abs", "hip_flexors", "lower_back"],
    lower_back: ["lower_back", "back"],
    adductors: ["adductors", "quadriceps", "glutes", "hamstrings"],
    abductors: ["abductors", "glutes", "quadriceps"],
    tibialis: ["tibialis", "calves", "quadriceps"],
    hip_flexors: ["hip_flexors", "abs", "quadriceps", "glutes"],
    full_body: ["quadriceps", "hamstrings", "glutes", "back", "chest", "shoulders", "abs", "hip_flexors"]
  };

  return relationMap[normalized] ?? [normalized];
}

function getPreviousMobilityNames(previousWorkout?: WorkoutPlan | null, lastCompletedWorkoutKey?: string | null) {
  if (!previousWorkout?.sections?.length) {
    return new Set<string>();
  }

  const normalizedLastWorkoutKey = normalizeWorkoutKey(lastCompletedWorkoutKey);
  const targetSections = normalizedLastWorkoutKey
    ? previousWorkout.sections.filter((section) => normalizeWorkoutKey(section.title) === normalizedLastWorkoutKey)
    : previousWorkout.sections;

  return new Set(
    targetSections
      .flatMap((section) => section.mobility ?? [])
      .map((exercise) => normalizeText(exercise.name))
      .filter(Boolean)
  );
}

function matchesMobilityTargets(profile: ExerciseLookup["profile"], targetMuscles: string[]) {
  if (!targetMuscles.length) {
    return true;
  }

  const targetSet = new Set(targetMuscles);
  // Prioriza o músculo PRIMÁRIO da mobilidade: assim uma mobilidade de perna não entra
  // num dia de tronco só por compartilhar um músculo secundário (ex.: lombar).
  const primaryMuscles = profile.primaryMuscles?.length
    ? profile.primaryMuscles
    : profile.secondaryMuscles;
  return primaryMuscles.some((muscle) => targetSet.has(muscle));
}

// Mobilidade é preparatória (sempre fácil de executar): não há regra de nível.
// A preferência por nível continua só como desempate em compareMobilityCandidates.
function matchesMobilityLevel(
  _exercise: ExerciseRecord,
  _userLevel: WorkoutStrategy["level"],
  _relaxLevel: boolean,
  _allowAnyLevel: boolean
) {
  return true;
}

/**
 * Regra estrita de nível: o exercício só serve se o nível do aluno estiver na lista de
 * níveis dele (a lista cadastrada no admin é a verdade). Sem nível definido = aceito.
 */
function matchesExerciseLevel(exercise: ExerciseRecord, userLevel: WorkoutStrategy["level"]): boolean {
  const levels = getExerciseLevels(exercise);
  if (!levels.length) return true;
  return levels.includes(userLevel);
}

// Mínimo de opções por músculo antes de recorrer ao nível vizinho.
const MIN_LEVEL_POOL = 4;

/**
 * Opção B: quando um músculo tem menos de MIN_LEVEL_POOL exercícios no nível do aluno,
 * completa com exercícios do nível vizinho, respeitando a dificuldade (1-5):
 * - iniciante: intermediário com dificuldade até 3 (do mais fácil para o mais difícil)
 * - intermediário: iniciante, ou avançado com dificuldade até 4 (mais perto de 3 primeiro)
 * - avançado: só intermediário (os mais difíceis primeiro). NUNCA recebe exercício de iniciante.
 */
function getNeighborLevelRank(exercise: ExerciseRecord, userLevel: WorkoutStrategy["level"]): number | null {
  const levels = getExerciseLevels(exercise);
  if (!levels.length) return null;
  const d = exercise.difficulty ?? 3;
  if (userLevel === "beginner") return levels.includes("intermediate") && d <= 3 ? d : null;
  if (userLevel === "intermediate") {
    if (levels.includes("beginner")) return Math.abs(d - 3);
    return levels.includes("advanced") && d <= 4 ? Math.abs(d - 3) + 0.5 : null;
  }
  return levels.includes("intermediate") ? 5 - d : null;
}

function applyStrictLevelRule(pool: ExerciseRecord[], userLevel: WorkoutStrategy["level"]) {
  const exempt = (exercise: ExerciseRecord) => {
    const type = buildExerciseProfile(exercise).movementType;
    return type === "mobility" || normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type) === "warmup";
  };
  // Mobilidade e aquecimento são preparatórios (sempre fáceis): não têm regra de nível.
  const strict = pool.filter((exercise) => exempt(exercise) || matchesExerciseLevel(exercise, userLevel));
  const strictIds = new Set(strict.map((exercise) => exercise.id));
  const neighbors = (exercise: ExerciseRecord) => getNeighborLevelRank(exercise, userLevel);

  const countByMuscle = new Map<string, number>();
  for (const exercise of strict) {
    if (exempt(exercise)) continue;
    for (const muscle of buildExerciseProfile(exercise).primaryMuscles) {
      countByMuscle.set(muscle, (countByMuscle.get(muscle) ?? 0) + 1);
    }
  }

  const candidatesByMuscle = new Map<string, Array<{ exercise: ExerciseRecord; rank: number }>>();
  for (const exercise of pool) {
    if (strictIds.has(exercise.id) || exempt(exercise)) continue;
    const rank = neighbors(exercise);
    if (rank === null) continue;
    for (const muscle of buildExerciseProfile(exercise).primaryMuscles) {
      const list = candidatesByMuscle.get(muscle) ?? [];
      list.push({ exercise, rank });
      candidatesByMuscle.set(muscle, list);
    }
  }

  const added = new Map<string, ExerciseRecord>();
  const fallbackByMuscle: Array<{ muscle: string; strict: number; added: number }> = [];
  for (const [muscle, candidates] of candidatesByMuscle) {
    let count = countByMuscle.get(muscle) ?? 0;
    if (count >= MIN_LEVEL_POOL) continue;
    const startCount = count;
    for (const { exercise } of [...candidates].sort((a, b) => a.rank - b.rank)) {
      if (count >= MIN_LEVEL_POOL) break;
      if (!added.has(exercise.id)) added.set(exercise.id, exercise);
      count += 1;
    }
    fallbackByMuscle.push({ muscle, strict: startCount, added: count - startCount });
  }

  return { exercises: [...strict, ...added.values()], fallbackByMuscle };
}

/**
 * Filtra exercícios incompatíveis com o objetivo do treino:
 * - Cardio: excluído para hypertrophy (foco em força/volume, sem gasto aeróbico)
 * - Functional: excluído para hypertrophy (treinos funcionais não são o método
 *   principal para ganho de massa; para outros objetivos são válidos desde que
 *   respeitem o grupo muscular da sessão)
 */
function matchesGoalExerciseType(exercise: ExerciseRecord, goalStyle: WorkoutStrategy["goalStyle"]): boolean {
  const rawType = normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type);
  if (goalStyle === "hypertrophy" && (rawType === "cardio" || rawType === "functional")) {
    return false;
  }
  return true;
}

/**
 * Calcula a quota de exercícios a enviar para a IA para um dado grupo muscular.
 *
 * Regras de ajuste dinâmico:
 * - Músculo como primário em 2+ sessões do plano → +2 (músculo muito treinado)
 * - Músculo só como secundário, nunca primário → -1
 * - Músculo ausente do plano por completo → quota / 2 (economia de tokens)
 * - Plano com 4+ dias → +1 em todos (mais variedade necessária)
 */
function calcMuscleQuota(muscle: string, strategy: WorkoutStrategy): number {
  const isAbs = muscle === "abs";
  const base = isAbs ? ABS_QUOTA_BASE : (TIER_BASE_QUOTAS[MUSCLE_TIER_MAP[muscle] ?? 3] ?? 3);

  const sessionsAsPrimary = strategy.sessions.filter((s) => s.primaryMuscles.includes(muscle)).length;
  const sessionsAsSecondary = strategy.sessions.filter(
    (s) => !s.primaryMuscles.includes(muscle) && s.secondaryMuscles.includes(muscle)
  ).length;

  let quota = base;

  if (sessionsAsPrimary === 0 && sessionsAsSecondary === 0) {
    quota = Math.floor(base / 2); // músculo fora do plano
  } else if (sessionsAsPrimary === 0 && sessionsAsSecondary > 0) {
    quota -= 1; // apenas secundário
  } else if (sessionsAsPrimary >= 2) {
    quota += 2; // músculo muito trabalhado na semana
  }

  if (strategy.dayCount >= 4) quota += 1; // planos densos precisam de mais variedade

  // Bônus de ênfase regional escolhida pelo usuário
  const focusMuscles = FOCUS_REGION_MUSCLES[strategy.focusRegion] ?? [];
  if (focusMuscles.includes(muscle)) quota += 2;

  return Math.max(1, quota);
}

function compareMobilityCandidates(
  left: ExerciseLookup,
  right: ExerciseLookup,
  targetMuscles: string[],
  userLevel: WorkoutStrategy["level"]
) {
  const muscleHitsDifference = countMobilityTargetHits(right.profile, targetMuscles) - countMobilityTargetHits(left.profile, targetMuscles);
  if (muscleHitsDifference !== 0) {
    return muscleHitsDifference;
  }

  const levelDifference = getMobilityLevelPriority(left.source, userLevel) - getMobilityLevelPriority(right.source, userLevel);
  if (levelDifference !== 0) {
    return levelDifference;
  }

  return left.source.name.localeCompare(right.source.name, "pt-BR");
}

function countMobilityTargetHits(profile: ExerciseLookup["profile"], targetMuscles: string[]) {
  if (!targetMuscles.length) {
    return 0;
  }

  const candidateMuscles = new Set([...profile.primaryMuscles, ...profile.secondaryMuscles]);
  return targetMuscles.filter((muscle) => candidateMuscles.has(muscle)).length;
}

function getMobilityLevelPriority(exercise: ExerciseRecord, userLevel: WorkoutStrategy["level"]) {
  const levels = getExerciseLevels(exercise);

  if (!levels.length) {
    return 1;
  }

  const order =
    userLevel === "advanced"
      ? ["advanced", "intermediate", "beginner"]
      : userLevel === "intermediate"
        ? ["intermediate", "beginner", "advanced"]
        : ["beginner", "intermediate", "advanced"];
  const priorities = levels
    .map((level) => order.indexOf(level))
    .filter((value) => value >= 0);

  return priorities.length ? Math.min(...priorities) : order.length + 1;
}

function ensureSessionWarmup(input: {
  exercises: SanitizedExercise[];
  strategy: WorkoutStrategy;
  blueprint: SessionBlueprint;
  exerciseMap: Map<string, ExerciseLookup>;
  answers: QuizAnswers;
  excludedExerciseIds: string[];
  usedAcrossSessions: Set<string>;
  /** Treino com modelo: aquecimento só se o modelo tiver a vaga (é opcional no modelo). */
  template?: WorkoutTemplate;
}): SanitizedExercise[] {
  const style = input.blueprint.trainingStyle ?? input.strategy.trainingStyle;
  if (style !== "musculacao" && style !== "personal") return input.exercises;
  const warmupSlot = input.template?.slots.find((slot) => slot.type === "warmup");
  if (input.template && !warmupSlot) return input.exercises;
  const preferred = new Set(warmupSlot?.muscles ?? []);
  if (input.exercises.some((exercise) => exercise.blockType === "warmup" || exercise.movementType === "warmup")) {
    return input.exercises;
  }

  const allowedEquipment = buildAllowedEquipment(input.answers);
  const excluded = new Set(input.excludedExerciseIds);
  const primary = new Set(input.blueprint.primaryMuscles);
  const session = new Set([...input.blueprint.primaryMuscles, ...input.blueprint.secondaryMuscles]);

  const scored = [...input.exerciseMap.values()]
    .filter((lookup) => normalizeStoredExerciseType(lookup.source.type ?? lookup.source.metadata?.type) === "warmup")
    .filter((lookup) => !excluded.has(lookup.source.id))
    .filter((lookup) => !input.usedAcrossSessions.has(lookup.source.name.trim().toLowerCase()))
    .filter((lookup) => matchesLocation(lookup.source, input.answers.location))
    .filter((lookup) => matchesEquipment(lookup.source, allowedEquipment))
    .filter((lookup) => matchesTrainingStyle(lookup.source, [style]))
    .map((lookup) => {
      const own = lookup.profile.primaryMuscles ?? [];
      const sec = lookup.profile.secondaryMuscles ?? [];
      const score = own.some((m) => preferred.has(m))
        ? 3
        : own.some((m) => primary.has(m))
          ? 2
          : [...own, ...sec].some((m) => session.has(m))
            ? 1
            : 0;
      return { lookup, score };
    })
    .filter((entry) => entry.score > 0);

  if (!scored.length) return input.exercises;

  const best = Math.max(...scored.map((entry) => entry.score));
  const pool = scored.filter((entry) => entry.score === best);
  const { lookup } = pool[Math.floor(Math.random() * pool.length)];
  input.usedAcrossSessions.add(lookup.source.name.trim().toLowerCase());

  logInfo("AI", "Aquecimento adicionado pelo app (a IA nao enviou)", {
    session: input.blueprint.day,
    warmup: lookup.source.name
  });

  const warmup: SanitizedExercise = {
    name: lookup.source.name,
    sets: "2",
    reps: "15",
    rest: "0s",
    type: "normal",
    method: "tradicional",
    technique: "tradicional",
    blockType: "warmup",
    trainingTechnique: "tradicional",
    rationale: buildExerciseRationale("warmup", input.blueprint, lookup.profile.primaryMuscles[0]),
    notes: buildExerciseNotes("warmup", "warmup", input.strategy.level),
    muscleGroups: getExerciseMuscleGroups(lookup.source),
    primaryMuscles: lookup.profile.primaryMuscles,
    secondaryMuscles: lookup.profile.secondaryMuscles,
    videoUrl: resolveExerciseVideoUrl(lookup.source),
    movementType: "warmup"
  };

  return [warmup, ...input.exercises];
}

// Mobilidade pode sair por TEMPO ou por REPETIÇÃO (regra do Renato, dez/2026):
// o app sorteia em cada exercício. Tempo: 40s (treinos acima de 50 min) ou 30s.
// Repetição: sempre a faixa 10-15 (não fixamos um número por exercício).
const MOBILITY_REPS_PRESCRIPTION = "10-15 repetições";

function pickMobilityPrescription(strategy: WorkoutStrategy) {
  if (Math.random() < 0.5) return MOBILITY_REPS_PRESCRIPTION;
  return strategy.timeBudget.availableTimeMinutes > 50 ? "40 segundos" : "30 segundos";
}

function buildCatalogMobilityExercise(
  lookup: ExerciseLookup,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
): SanitizedExercise {
  return applyExerciseTimePrescription(
    {
      name: lookup.source.name,
      sets: "1",
      reps: pickMobilityPrescription(strategy),
      rest: "15s",
      type: "mobility",
      method: "mobilidade",
      technique: "mobilidade",
      blockType: "mobility",
      trainingTechnique: "mobilidade",
      rationale: buildExerciseRationale("mobility", blueprint, lookup.profile.primaryMuscles[0]),
      notes: buildExerciseNotes("mobility", "mobility", strategy.level),
      muscleGroups: getExerciseMuscleGroups(lookup.source),
      primaryMuscles: lookup.profile.primaryMuscles,
      secondaryMuscles: lookup.profile.secondaryMuscles,
      videoUrl: resolveExerciseVideoUrl(lookup.source),
      movementType: "mobility"
    },
    strategy
  );
}

function fitSessionToTimeBudget(input: {
  mobility: SanitizedExercise[];
  exercises: SanitizedExercise[];
  strategy: WorkoutStrategy;
  blueprint: SessionBlueprint;
  exerciseMap: Map<string, ExerciseLookup>;
  allowedNames: Set<string>;
  usedAcrossSessions?: Set<string>;
}) {
  const mobility = normalizeMobilityForTime(input.mobility, input.blueprint, input.strategy);

  // Treino com modelo: se passar do tempo, as vagas saem pela coluna Corte
  // (1 = primeira a sair). Vaga sem corte nunca sai.
  if (input.exercises.some((exercise) => exercise.templateSlot != null)) {
    let templated = input.exercises.map((exercise) => applyExerciseTimePrescription(exercise, input.strategy));
    // Progressão por tempo real: treino ficou longo → sai 1 vaga a mais (pela coluna Corte);
    // ficou curto → nenhuma vaga sai e entra 1 exercício a mais. Séries não mudam.
    const timePlan = input.strategy.progression?.time ?? "keep";
    if (timePlan === "shorter") {
      const removable = templated
        .filter((exercise) => typeof exercise.templateCut === "number")
        .sort((left, right) => (left.templateCut ?? 0) - (right.templateCut ?? 0))[0];
      if (removable) {
        templated = templated.filter((exercise) => exercise !== removable);
        logInfo("AI", "Progressao: treino longo, vaga cortada", { session: input.blueprint.day, slot: removable.templateSlot, exercise: removable.name });
      }
    }
    if (timePlan === "longer") {
      const extra = pickNextFallbackExercise(templated, input.strategy, input.blueprint, input.exerciseMap, input.allowedNames, input.usedAcrossSessions);
      if (extra) {
        input.usedAcrossSessions?.add(extra.name.trim().toLowerCase());
        templated = [...templated, applyExerciseTimePrescription(extra, input.strategy)];
        logInfo("AI", "Progressao: treino curto, exercicio a mais", { session: input.blueprint.day, exercise: extra.name });
      }
      return buildSessionDraft(mobility, templated, input.strategy, input.blueprint, input.exerciseMap);
    }
    let templatedDraft = buildSessionDraft(mobility, templated, input.strategy, input.blueprint, input.exerciseMap);
    while (templatedDraft.estimate.totalMinutesExact > input.strategy.timeBudget.maxDurationMinutes) {
      const removable = templated
        .filter((exercise) => typeof exercise.templateCut === "number")
        .sort((left, right) => (left.templateCut ?? 0) - (right.templateCut ?? 0))[0];
      if (!removable) break;
      templated = templated.filter((exercise) => exercise !== removable);
      logInfo("AI", "Vaga do modelo cortada por tempo", {
        session: input.blueprint.day,
        slot: removable.templateSlot,
        exercise: removable.name
      });
      templatedDraft = buildSessionDraft(mobility, templated, input.strategy, input.blueprint, input.exerciseMap);
    }
    return templatedDraft;
  }

  let exercises = alignExercisesToTimeBudget(
    input.exercises,
    input.strategy,
    input.blueprint,
    input.exerciseMap,
    input.allowedNames,
    input.usedAcrossSessions
  );
  let draft = buildSessionDraft(mobility, exercises, input.strategy, input.blueprint, input.exerciseMap);

  // Estilos da IA: respeita a lista da IA — não ajusta o nº de exercícios por
  // tempo (sem expandir nem simplificar). O HIIT (app) segue o ajuste por voltas.
  const respectAi = (input.blueprint.trainingStyle ?? input.strategy.trainingStyle) !== "hiit";
  if (respectAi) {
    // Progressão por tempo real (programa novo): ±1 exercício. Séries não mudam.
    const timePlan = input.strategy.progression?.time ?? "keep";
    const mainCount = exercises.filter((exercise) => exercise.blockType !== "warmup").length;
    if (timePlan === "shorter" && mainCount > 4) {
      const removal = exercises
        .filter((exercise) => exercise.blockType !== "warmup")
        .sort((left, right) => buildRetentionScore(left, input.strategy, input.blueprint) - buildRetentionScore(right, input.strategy, input.blueprint))[0];
      exercises = exercises.filter((exercise) => exercise !== removal);
      logInfo("AI", "Progressao: treino longo, exercicio removido", { session: input.blueprint.day, exercise: removal?.name });
      return buildSessionDraft(mobility, exercises, input.strategy, input.blueprint, input.exerciseMap);
    }
    if (timePlan === "longer") {
      const extra = pickNextFallbackExercise(exercises, input.strategy, input.blueprint, input.exerciseMap, input.allowedNames, input.usedAcrossSessions);
      if (extra) {
        input.usedAcrossSessions?.add(extra.name.trim().toLowerCase());
        exercises = [...exercises, applyExerciseTimePrescription(extra, input.strategy)];
        logInfo("AI", "Progressao: treino curto, exercicio a mais", { session: input.blueprint.day, exercise: extra.name });
        return buildSessionDraft(mobility, exercises, input.strategy, input.blueprint, input.exerciseMap);
      }
    }
    return draft;
  }

  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (draft.estimate.totalMinutesExact > input.strategy.timeBudget.maxDurationMinutes) {
      const simplified = simplifySessionForTime(exercises, input.strategy, input.blueprint);
      if (!simplified.length || areExercisesEqual(exercises, simplified)) {
        break;
      }
      exercises = alignExercisesToTimeBudget(
        simplified,
        input.strategy,
        input.blueprint,
        input.exerciseMap,
        input.allowedNames,
        input.usedAcrossSessions
      );
      draft = buildSessionDraft(mobility, exercises, input.strategy, input.blueprint, input.exerciseMap);
      continue;
    }

    if (draft.estimate.totalMinutesExact < input.strategy.timeBudget.minDurationMinutes) {
      const expanded = expandSessionForTime(
        exercises,
        input.strategy,
        input.blueprint,
        input.exerciseMap,
        input.allowedNames,
        input.usedAcrossSessions
      );
      if (!expanded.length || areExercisesEqual(exercises, expanded)) {
        break;
      }
      exercises = alignExercisesToTimeBudget(
        expanded,
        input.strategy,
        input.blueprint,
        input.exerciseMap,
        input.allowedNames,
        input.usedAcrossSessions
      );
      draft = buildSessionDraft(mobility, exercises, input.strategy, input.blueprint, input.exerciseMap);
      continue;
    }

    break;
  }

  return draft;
}

function buildSessionDraft(
  mobility: SanitizedExercise[],
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap?: Map<string, ExerciseLookup>
) {
  const structuredExercises = structureSessionExercises(exercises, strategy, blueprint, exerciseMap);
  const items = buildWorkoutSectionItems(mobility, structuredExercises);
  const flattened = flattenWorkoutSectionItems(items);
  const estimate = estimateWorkoutSectionDuration(items, strategy.timeBudget.availableTimeMinutes);

  return {
    mobility,
    structuredExercises,
    items,
    flattened,
    estimate
  };
}

function normalizeMobilityForTime(
  mobility: SanitizedExercise[],
  blueprint: SessionBlueprint,
  strategy: WorkoutStrategy
) {
  const desiredCount = getMobilityExerciseTargetCount(strategy.timeBudget.availableTimeMinutes);
  const limitedMobility = mobility
    .map((exercise) => applyExerciseTimePrescription(exercise, strategy))
    .slice(0, desiredCount);

  if (limitedMobility.length) {
    return limitedMobility;
  }

  return [buildFallbackMobility(blueprint)];
}

function getMobilityExerciseTargetCount(availableTimeMinutes: number) {
  if (availableTimeMinutes <= 30) {
    return 1;
  }

  if (availableTimeMinutes <= 50) {
    return 2;
  }

  return 3;
}

function alignExercisesToTimeBudget(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions?: Set<string>
) {
  const budget = strategy.timeBudget;
  let normalized = [...exercises].map((exercise) => applyExerciseTimePrescription(exercise, strategy));

  // Estilos da IA (Tradicional/Funcional/Calistenia): RESPEITA a lista da IA —
  // não corta nem preenche exercícios por tempo. O app não reescreve o treino.
  const respectAi = (blueprint.trainingStyle ?? strategy.trainingStyle) !== "hiit";
  if (respectAi) {
    return normalized;
  }

  normalized = trimExcessIsolationExercises(normalized, strategy, blueprint);

  if (normalized.length > budget.exerciseCountRange.max) {
    normalized = rankExercisesForRetention(normalized, strategy, blueprint).slice(0, budget.exerciseCountRange.max);
  }

  while (normalized.length < budget.exerciseCountRange.min) {
    const next = pickNextFallbackExercise(normalized, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
    if (!next) {
      break;
    }
    normalized.push(next);
  }

  return normalized;
}

function trimExcessIsolationExercises(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const result = [...exercises];

  while (countExercisesByMovementType(result, "isolation") > strategy.timeBudget.maxIsolationExercises) {
    const removalIndex = result
      .map((exercise, index) => ({ exercise, index }))
      .filter(({ exercise }) => exercise.movementType === "isolation")
      .sort(
        (left, right) =>
          buildRetentionScore(left.exercise, strategy, blueprint) - buildRetentionScore(right.exercise, strategy, blueprint)
      )[0]?.index;

    if (removalIndex === undefined) {
      break;
    }

    result.splice(removalIndex, 1);
  }

  return result;
}

function rankExercisesForRetention(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  return [...exercises].sort(
    (left, right) => buildRetentionScore(right, strategy, blueprint) - buildRetentionScore(left, strategy, blueprint)
  );
}

function buildRetentionScore(
  exercise: SanitizedExercise,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  let score = scoreExerciseOrder(exercise, blueprint);

  if (exercise.movementType === "compound") {
    score += strategy.timeBudget.bucket === "express" || strategy.timeBudget.bucket === "short" ? 12 : 6;
  }

  if (exercise.movementType === "isolation") {
    score += strategy.timeBudget.bucket === "extended" || strategy.timeBudget.bucket === "long" ? 8 : -6;
  }

  if (exercise.movementType === "functional") {
    score += strategy.goalStyle === "conditioning" ? 8 : 3;
  }

  if ((exercise.primaryMuscles ?? []).some((muscle) => blueprint.primaryMuscles.includes(muscle))) {
    score += 10;
  }

  if ((exercise.primaryMuscles ?? []).some((muscle) => blueprint.secondaryMuscles.includes(muscle))) {
    score += strategy.timeBudget.bucket === "extended" || strategy.timeBudget.bucket === "long" ? 6 : 2;
  }

  return score;
}

function pickNextFallbackExercise(
  currentExercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions?: Set<string>
) {
  const usedNames = new Set(currentExercises.map((exercise) => exercise.name.trim().toLowerCase()));
  const sessionStyle = blueprint.trainingStyle;
  const currentPrimaryCounts = new Map<string, number>();

  currentExercises.forEach((exercise) => {
    (exercise.primaryMuscles ?? []).forEach((muscle) => {
      currentPrimaryCounts.set(muscle, (currentPrimaryCounts.get(muscle) ?? 0) + 1);
    });
  });

  // O fallback NUNCA pode adicionar exercícios fora do catálogo permitido
  // (equipamento/localização do usuário). Mobilidade é tratada em outra rota.
  const candidates = Array.from(exerciseMap.values())
    .filter((lookup) => !usedNames.has(lookup.source.name.trim().toLowerCase()))
    // Unicidade entre treinos: não repescar exercício já usado em outra sessão do plano.
    .filter((lookup) => !usedAcrossSessions?.has(lookup.source.name.trim().toLowerCase()))
    .filter((lookup) => lookup.profile.movementType !== "mobility")
    .filter((lookup) => allowedNames.has(lookup.source.name.trim().toLowerCase()))
    // Respeita o estilo DESTE treino (não repescar exercício de outro estilo).
    .filter((lookup) => sessionStyle === undefined || sessionStyle === "personal" || matchesTrainingStyle(lookup.source, [sessionStyle]))
    .sort((left, right) => {
      const leftScore = scoreFallbackCandidate(left, currentExercises, strategy, blueprint, currentPrimaryCounts);
      const rightScore = scoreFallbackCandidate(right, currentExercises, strategy, blueprint, currentPrimaryCounts);
      return rightScore - leftScore;
    });

  const next = candidates[0];
  if (!next) {
    logWarn("AI", "Fallback exhausted: no allowed exercise left to fit time budget", {
      session_focus: blueprint.sessionFocus,
      current_count: currentExercises.length,
      target_count: strategy.timeBudget.targetExerciseCount,
      allowed_catalog_size: allowedNames.size
    });
    return null;
  }

  // Marca como usado no plano para não repetir nas próximas sessões.
  usedAcrossSessions?.add(next.source.name.trim().toLowerCase());

  return buildFallbackExercise(next, strategy, blueprint);
}

function scoreFallbackCandidate(
  lookup: ExerciseLookup,
  currentExercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  currentPrimaryCounts: Map<string, number>
) {
  const { profile } = lookup;
  let score = 0;

  for (const muscle of profile.primaryMuscles) {
    if (blueprint.primaryMuscles.includes(muscle)) {
      score += currentExercises.length < 4 ? 16 : 10;
    }
    if (blueprint.secondaryMuscles.includes(muscle)) {
      score += currentExercises.length >= 5 ? 10 : 4;
    }
    score -= (currentPrimaryCounts.get(muscle) ?? 0) * 2;
  }

  if (profile.movementType === "compound") {
    score += currentExercises.length < 4 || strategy.timeBudget.bucket === "express" ? 18 : 6;
  }

  if (profile.movementType === "isolation") {
    score += strategy.timeBudget.bucket === "extended" || strategy.timeBudget.bucket === "long" ? 14 : -2;
  }

  if (profile.movementType === "functional") {
    score += strategy.goalStyle === "conditioning" ? 12 : 4;
  }

  if (
    currentExercises.length >= strategy.timeBudget.targetExerciseCount - 1 &&
    profile.movementType === "compound" &&
    strategy.timeBudget.bucket !== "express"
  ) {
    score -= 6;
  }

  return score;
}

function buildFallbackExercise(
  lookup: ExerciseLookup,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
): SanitizedExercise {
  const sessionStyle = blueprint.trainingStyle;
  const movementType = lookup.profile.movementType;

  // O preenchimento respeita as mesmas regras da IA: isométrico → isometria;
  // HIIT → circuito por tempo. Senão, normal. (Antes saía sempre normal/reps.)
  let blockType: WorkoutBlockType = "normal";
  if (movementType === "isometric") {
    blockType = "isometria";
  } else if (sessionStyle === "hiit" && movementType !== "mobility") {
    blockType = "circuit";
  }

  const reps =
    blockType === "isometria"
      ? "30s"
      : sessionStyle === "hiit" && movementType !== "mobility"
        ? "30s"
        : String(normalizeRepsForBudget(getDefaultReps(strategy, movementType, blockType), strategy, movementType, blockType, sessionStyle));
  const rest = `${normalizeRestForBudget(getDefaultRest(strategy, blockType, movementType), strategy, blockType, movementType, sessionStyle)}s`;
  const trainingTechnique = resolveTrainingTechnique({}, blockType, blueprint, lookup.profile.primaryMuscles[0]);

  return applyExerciseTimePrescription(
    {
      name: lookup.source.name,
      sets: String(getDefaultSets(strategy, movementType)),
      reps,
      rest,
      type: isCombinedBlockType(blockType) ? "superset" : "normal",
      method: trainingTechnique,
      technique: trainingTechnique,
      blockType,
      trainingTechnique,
      rationale: buildExerciseRationale(blockType, blueprint, lookup.profile.primaryMuscles[0]),
      notes: buildExerciseNotes(blockType, lookup.profile.movementType, strategy.level),
      muscleGroups: getExerciseMuscleGroups(lookup.source),
      primaryMuscles: lookup.profile.primaryMuscles,
      secondaryMuscles: lookup.profile.secondaryMuscles,
      videoUrl: resolveExerciseVideoUrl(lookup.source),
      movementType: lookup.profile.movementType
    },
    strategy
  );
}

function simplifySessionForTime(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  if (exercises.length > strategy.timeBudget.targetExerciseCount) {
    return removeLowestPriorityExercise(exercises, strategy, blueprint);
  }

  const reducedSets = reduceSetsOnLowestPriorityExercise(exercises, strategy, blueprint);
  if (!areExercisesEqual(exercises, reducedSets)) {
    return reducedSets;
  }

  const reducedRest = tightenRestOnLowestPriorityExercise(exercises, strategy, blueprint);
  if (!areExercisesEqual(exercises, reducedRest)) {
    return reducedRest;
  }

  if (exercises.length > strategy.timeBudget.exerciseCountRange.min) {
    return removeLowestPriorityExercise(exercises, strategy, blueprint);
  }

  return exercises;
}

function expandSessionForTime(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions?: Set<string>
) {
  // Estilos de circuito (HIIT/funcional): o tempo é preenchido com mais VOLTAS,
  // NUNCA com mais exercícios. Um circuito é poucos exercícios repetidos em voltas
  // — adicionar exercícios o torna brutal (ex.: Tabata com 9 exercícios). No HIIT,
  // as voltas vêm do próprio formato (applyHiitFormat).
  const isCircuitStyle = blueprint.trainingStyle === "hiit" || blueprint.trainingStyle === "funcional";
  if (isCircuitStyle) {
    return increaseSetsOnHighValueExercise(exercises, strategy, blueprint);
  }

  if (exercises.length < strategy.timeBudget.targetExerciseCount) {
    const next = pickNextFallbackExercise(exercises, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
    if (next) {
      return [...exercises, next];
    }
  }

  const increasedSets = increaseSetsOnHighValueExercise(exercises, strategy, blueprint);
  if (!areExercisesEqual(exercises, increasedSets)) {
    return increasedSets;
  }

  if (exercises.length < strategy.timeBudget.exerciseCountRange.max) {
    const next = pickNextFallbackExercise(exercises, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
    if (next) {
      return [...exercises, next];
    }
  }

  return exercises;
}

function removeLowestPriorityExercise(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const removalIndex = exercises
    .map((exercise, index) => ({ exercise, index }))
    .sort(
      (left, right) =>
        buildRetentionScore(left.exercise, strategy, blueprint) - buildRetentionScore(right.exercise, strategy, blueprint)
    )[0]?.index;

  if (removalIndex === undefined) {
    return exercises;
  }

  return exercises.filter((_, index) => index !== removalIndex);
}

function reduceSetsOnLowestPriorityExercise(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const candidates = exercises
    .map((exercise, index) => ({
      exercise,
      index,
      bounds: resolveSetBounds(strategy, exercise.movementType, exercise.blockType)
    }))
    .filter(({ exercise, bounds }) => parsePrescriptionNumber(exercise.sets, bounds.target) > bounds.min)
    .sort(
      (left, right) =>
        buildRetentionScore(left.exercise, strategy, blueprint) - buildRetentionScore(right.exercise, strategy, blueprint)
    );

  const selected = candidates[0];
  if (!selected) {
    return exercises;
  }

  return exercises.map((exercise, index) =>
    index === selected.index
      ? {
          ...exercise,
          sets: String(Math.max(selected.bounds.min, parsePrescriptionNumber(exercise.sets, selected.bounds.target) - 1))
        }
      : exercise
  );
}

function tightenRestOnLowestPriorityExercise(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const candidates = exercises
    .map((exercise, index) => ({
      exercise,
      index,
      bounds: resolveRestBounds(strategy, exercise.blockType, exercise.movementType)
    }))
    .filter(({ exercise, bounds }) => parsePrescriptionNumber(exercise.rest, bounds.target) > bounds.min)
    .sort(
      (left, right) =>
        buildRetentionScore(left.exercise, strategy, blueprint) - buildRetentionScore(right.exercise, strategy, blueprint)
    );

  const selected = candidates[0];
  if (!selected) {
    return exercises;
  }

  return exercises.map((exercise, index) =>
    index === selected.index
      ? {
          ...exercise,
          rest: `${Math.max(selected.bounds.min, parsePrescriptionNumber(exercise.rest, selected.bounds.target) - 15)}s`
        }
      : exercise
  );
}

function increaseSetsOnHighValueExercise(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const candidates = exercises
    .map((exercise, index) => ({
      exercise,
      index,
      bounds: resolveSetBounds(strategy, exercise.movementType, exercise.blockType)
    }))
    .filter(({ exercise, bounds }) => parsePrescriptionNumber(exercise.sets, bounds.target) < bounds.max)
    .sort(
      (left, right) =>
        buildRetentionScore(right.exercise, strategy, blueprint) - buildRetentionScore(left.exercise, strategy, blueprint)
    );

  const selected = candidates[0];
  if (!selected) {
    return exercises;
  }

  return exercises.map((exercise, index) =>
    index === selected.index
      ? {
          ...exercise,
          sets: String(Math.min(selected.bounds.max, parsePrescriptionNumber(exercise.sets, selected.bounds.target) + 1))
        }
      : exercise
  );
}

function applyExerciseTimePrescription(exercise: SanitizedExercise, strategy: WorkoutStrategy) {
  const setBounds = resolveSetBounds(strategy, exercise.movementType, exercise.blockType);
  const restBounds = resolveRestBounds(strategy, exercise.blockType, exercise.movementType);
  const sets = clamp(
    parsePrescriptionNumber(exercise.sets, setBounds.target),
    setBounds.min,
    setBounds.max
  );
  const rest = clamp(
    parsePrescriptionNumber(exercise.rest, restBounds.target),
    restBounds.min,
    restBounds.max
  );

  // Progressão: dificultar/facilitar mexe em repetições e descanso (não em séries).
  // Aplica uma vez só: nas chamadas seguintes mantém reps/descanso já ajustados.
  const difficulty = strategy.progression?.difficulty ?? "keep";
  if (exercise.progressionApplied) return { ...exercise, sets: String(sets) };
  const isPrep = exercise.movementType === "mobility" || exercise.blockType === "warmup" || exercise.blockType === "mobility";
  if (isPrep || (difficulty !== "harder" && difficulty !== "easier")) {
    return { ...exercise, sets: String(sets), rest: `${rest}s` };
  }
  return {
    ...exercise,
    sets: String(sets),
    reps: adjustRepsForDifficulty(exercise.reps, difficulty),
    rest: `${adjustRestForDifficulty(rest, difficulty)}s`,
    progressionApplied: true
  };
}

/** Dificuldade média (1–5) dos exercícios principais de um programa. */
function averageProgramDifficulty(workout: WorkoutPlan, exerciseLibrary: ExerciseRecord[]): number | null {
  const byName = new Map(exerciseLibrary.map((exercise) => [exercise.name.trim().toLowerCase(), exercise.difficulty]));
  const values = workout.sections
    .flatMap((section) => section.exercises)
    .filter((exercise) => exercise.blockType !== "warmup")
    .map((exercise) => byName.get(exercise.name.trim().toLowerCase()))
    .filter((value): value is number => typeof value === "number");
  return values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10 : null;
}

function resolveSetBounds(
  strategy: WorkoutStrategy,
  movementType: string,
  blockType?: WorkoutBlockType
) {
  if (movementType === "mobility") {
    return {
      min: 1,
      max: strategy.timeBudget.allowExtendedMobility ? 2 : 1,
      target: 1
    };
  }

  if (isCombinedBlockType(blockType)) {
    return {
      min: 2,
      max: strategy.timeBudget.bucket === "express" ? 2 : 3,
      target: strategy.timeBudget.bucket === "express" ? 2 : 3
    };
  }

  if (strategy.timeBudget.bucket === "express") {
    if (movementType === "compound") return { min: 2, max: 3, target: 2 };
    return { min: 1, max: 2, target: 1 };
  }

  if (strategy.timeBudget.bucket === "short") {
    if (movementType === "compound") return { min: 2, max: 3, target: 3 };
    return { min: 2, max: 3, target: 2 };
  }

  if (strategy.timeBudget.bucket === "standard") {
    if (movementType === "compound") return { min: 3, max: 4, target: strategy.goalStyle === "hypertrophy" ? 4 : 3 };
    return { min: 2, max: 3, target: 3 };
  }

  if (strategy.timeBudget.bucket === "extended") {
    if (movementType === "compound") return { min: 3, max: 4, target: 4 };
    return { min: 3, max: 4, target: 3 };
  }

  if (movementType === "compound") {
    return { min: 4, max: 5, target: strategy.goalStyle === "hypertrophy" ? 5 : 4 };
  }

  return { min: 3, max: 4, target: 3 };
}

function resolveRestBounds(
  strategy: WorkoutStrategy,
  blockType: WorkoutBlockType | undefined,
  movementType: string,
  sessionStyle?: TrainingStyle
) {
  if (blockType === "mobility" || movementType === "mobility") {
    return { min: 10, max: 20, target: 15 };
  }

  if (isCombinedBlockType(blockType)) {
    return { min: 0, max: 15, target: 10 };
  }

  // Descanso por estilo do treino (multi-estilo); cai para o do plano se ausente.
  const effectiveStyle = sessionStyle ?? strategy.trainingStyle;
  // HIIT: descanso curto (assinatura do estilo).
  if (effectiveStyle === "hiit") {
    return { min: 10, max: 60, target: 20 };
  }
  // Calistenia: descanso moderado (controle e progressão).
  if (effectiveStyle === "calistenia") {
    return { min: 45, max: 75, target: 60 };
  }
  // Funcional: descanso curto-moderado (ritmo de circuito/padrões).
  if (effectiveStyle === "funcional") {
    return { min: 30, max: 60, target: 45 };
  }

  if (blockType === "drop-set" || blockType === "rest-pause") {
    return {
      min: strategy.timeBudget.bucket === "express" ? 10 : 15,
      max: 30,
      target: 20
    };
  }

  if (strategy.timeBudget.bucket === "express") {
    return movementType === "compound" ? { min: 30, max: 60, target: 45 } : { min: 20, max: 40, target: 30 };
  }

  if (strategy.timeBudget.bucket === "short") {
    return movementType === "compound" ? { min: 35, max: 75, target: 50 } : { min: 25, max: 45, target: 35 };
  }

  if (strategy.timeBudget.bucket === "standard") {
    if (movementType === "compound") {
      return strategy.goalStyle === "hypertrophy"
        ? { min: 60, max: 120, target: 90 }
        : { min: 45, max: 90,  target: 60 };
    }
    return { min: 30, max: 60, target: 45 };
  }

  if (strategy.timeBudget.bucket === "extended") {
    if (movementType === "compound") {
      return strategy.goalStyle === "hypertrophy"
        ? { min: 75, max: 120, target: 105 }
        : { min: 60, max: 105, target: 75  };
    }
    return { min: 35, max: 75, target: 50 };
  }

  return movementType === "compound" ? { min: 75, max: 120, target: 90 } : { min: 45, max: 75, target: 60 };
}

/**
 * Limites de repetições por objetivo, nível e tipo de movimento.
 *
 * Garante que a IA nunca gere valores absurdos (ex: 30 reps num composto
 * avançado de força) e define o target que o backend usa como fallback
 * quando o valor da IA está fora da faixa.
 *
 * Tabela de referência:
 *
 * Hipertrofia   | Composto          | Isolado
 * Iniciante     | 10-15  (alvo 12)  | 12-20 (alvo 15)
 * Intermediário | 8-12   (alvo 10)  | 10-15 (alvo 12)
 * Avançado      | 6-10   (alvo 8)   | 8-12  (alvo 10)
 *
 * Condicionamento (todos os níveis)
 * Composto: 12-20 (alvo 15) | Isolado: 15-25 (alvo 20)
 *
 * Outros objetivos (fat_loss / recomposition)
 * Composto: 10-15 (alvo 12) | Isolado: 12-15 (alvo 12)
 */
function resolveRepBounds(
  strategy: WorkoutStrategy,
  movementType: string,
  blockType?: WorkoutBlockType,
  sessionStyle?: TrainingStyle
): { min: number; max: number; target: number } {
  if (movementType === "mobility") return { min: 20, max: 40, target: 30 };

  const isCompound = movementType === "compound";
  const { goalStyle, level } = strategy;

  // Calistenia: sem carga externa → a intensidade vem de mais repetições.
  // Reps mais altas para os movimentos dinâmicos (isometria é tratada à parte).
  if (sessionStyle === "calistenia") {
    return isCompound
      ? { min: 10, max: 20, target: 15 }
      : { min: 12, max: 25, target: 18 };
  }

  if (goalStyle === "hypertrophy") {
    if (isCompound) {
      if (level === "beginner")     return { min: 10, max: 15, target: 12 };
      if (level === "intermediate") return { min: 8,  max: 12, target: 10 };
      return                               { min: 6,  max: 10, target: 8  }; // advanced
    }
    // isolation / functional
    if (level === "beginner")     return { min: 12, max: 20, target: 15 };
    if (level === "intermediate") return { min: 10, max: 15, target: 12 };
    return                               { min: 8,  max: 12, target: 10 }; // advanced
  }

  if (goalStyle === "conditioning") {
    return isCompound
      ? { min: 12, max: 20, target: 15 }
      : { min: 15, max: 25, target: 20 };
  }

  // fat_loss / recomposition
  return isCompound
    ? { min: 10, max: 15, target: 12 }
    : { min: 10, max: 15, target: 12 };
}

function normalizeRepsForBudget(
  value: unknown,
  strategy: WorkoutStrategy,
  movementType: string,
  blockType?: WorkoutBlockType,
  sessionStyle?: TrainingStyle
): number {
  const bounds = resolveRepBounds(strategy, movementType, blockType, sessionStyle);

  // Se a IA mandou um valor no formato tempo ("45s", "30s") mas o blockType
  // não é isometria, é um erro de prescrição da IA (confundiu o tipo do exercício).
  // Descarta o valor e usa o target dos bounds para não gerar reps absurdas.
  if (typeof value === "string" && /^\d+s$/i.test(value.trim()) && blockType !== "isometria") {
    logWarn("AI", "Reps in time format rejected for non-isometric blockType", { value, blockType, movementType });
    return bounds.target;
  }

  return clamp(sanitizeFixedNumber(value, bounds.target), bounds.min, bounds.max);
}

function parsePrescriptionNumber(value: string, fallback: number) {
  const numeric = Number.parseInt(value.replace(/[^\d]/g, ""), 10);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function countExercisesByMovementType(exercises: SanitizedExercise[], movementType: string) {
  return exercises.filter((exercise) => exercise.movementType === movementType).length;
}

function areExercisesEqual(left: SanitizedExercise[], right: SanitizedExercise[]) {
  if (left.length !== right.length) {
    return false;
  }

  return left.every(
    (exercise, index) =>
      exercise.name === right[index]?.name &&
      exercise.sets === right[index]?.sets &&
      exercise.rest === right[index]?.rest &&
      exercise.blockType === right[index]?.blockType
  );
}

function buildSectionTimeFitRationale(
  strategy: WorkoutStrategy,
  estimate: ReturnType<typeof estimateWorkoutSectionDuration>,
  items: ReturnType<typeof buildWorkoutSectionItems>
) {
  const combinedBlocks = items.filter((item) => item.type === "combined_block").length;
  const combinedNote =
    combinedBlocks > 0 ? `${combinedBlocks} bloco${combinedBlocks === 1 ? "" : "s"} combinado${combinedBlocks === 1 ? "" : "s"}` : "sem bloco combinado obrigatorio";

  return `Sessão ajustada para ${strategy.timeBudget.availableTimeMinutes} min com ${estimate.workingExerciseCount} exercícios úteis, ${combinedNote} e estimativa de ${estimate.durationRange}.`;
}

function sanitizeAiDayExercises(
  exercises: AiWorkoutExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions?: Set<string>,
  // Treinos com modelo: a vaga já define o músculo, então as travas de músculo
  // da sessão (abs só se primário, funcional com músculo da sessão) não se aplicam.
  options: { templateMode?: boolean } = {}
) {
  const seen = new Set<string>();
  let advancedBlocks = 0;
  // Estilo DESTE treino (multi-estilo). Cai para o estilo do plano se ausente.
  const sessionStyle: TrainingStyle = blueprint.trainingStyle ?? strategy.trainingStyle;

  const sanitized = exercises
    .map((exercise) => {
      const rawName = typeof exercise.name === "string" ? exercise.name.trim() : "";
      let key = rawName.toLowerCase();

      if (!rawName || seen.has(key)) {
        return null;
      }

      let lookup = exerciseMap.get(key);
      if (!lookup) {
        return null;
      }

      // Repetição entre treinos do plano: tenta um substituto SIMILAR (mesmo grupo
      // muscular primário, estilo, nível e equipamento). Se não houver substituto,
      // MANTÉM o exercício original (permite a repetição) — em vez de inventar
      // um exercício qualquer, que descaracterizava o treino da IA.
      if (usedAcrossSessions?.has(key)) {
        const substitute = findSimilarReplacement(lookup, exerciseMap, allowedNames, usedAcrossSessions, seen, sessionStyle);
        if (substitute) {
          lookup = substitute;
          key = substitute.source.name.trim().toLowerCase();
          logInfo("AI", "Exercício repetido substituído por similar", { from: rawName, to: substitute.source.name });
        } else {
          logInfo("AI", "Exercício repetido mantido (sem substituto similar)", { exercise_name: rawName });
        }
      }

      seen.add(key);
      usedAcrossSessions?.add(key);

      // Segunda camada de validação: a IA só pode escolher exercícios
      // que estejam no catálogo permitido (equipamento/localização/etc.).
      // Mobilidade é exceção porque é tratada localmente depois deste ponto.
      const isMobility = lookup.profile.movementType === "mobility";
      if (!isMobility && !allowedNames.has(key)) {
        logWarn("AI", "AI selected exercise outside allowed catalog", {
          exercise_name: lookup.source.name,
          exercise_id: lookup.source.id
        });
        return null;
      }

      // Trava por sessão (multi-estilo): o exercício precisa pertencer ao estilo
      // DESTE treino. Sem isso, a IA pode colocar um exercício de musculacao num
      // treino HIIT (o catálogo é a união dos estilos do plano).
      if (!isMobility && sessionStyle !== "personal" && !matchesTrainingStyle(lookup.source, [sessionStyle])) {
        logWarn("AI", "Exercise rejected — style mismatch for this session", {
          exercise_name: lookup.source.name,
          session_style: sessionStyle
        });
        return null;
      }

      // Terceira camada: exercícios de abs isolado só são permitidos quando
      // abs está nos músculos PRIMÁRIOS da sessão. Em sessões de push/pull/etc.
      // onde abs é apenas secundário, exercícios abdominais isolados não fazem sentido.
      const isAbsExercise = (lookup.profile.primaryMuscles ?? []).every((m) => m === "abs" || m === "lower_back");
      if (isAbsExercise && !options.templateMode && !blueprint.primaryMuscles.includes("abs")) {
        logWarn("AI", "Abs exercise rejected — abs is not primary in this session", {
          exercise_name: lookup.source.name,
          session_primary_muscles: blueprint.primaryMuscles
        });
        return null;
      }

      // Quarta camada: exercícios funcionais precisam ter ao menos um músculo
      // em comum com os músculos primários ou secundários da sessão.
      // Sem isso, a IA pode colocar um funcional de costas num dia de perna, por ex.
      const isFunctional = lookup.profile.movementType === "functional";
      if (isFunctional && !options.templateMode) {
        const sessionMuscles = new Set([...blueprint.primaryMuscles, ...blueprint.secondaryMuscles]);
        const exerciseMuscles = [...(lookup.profile.primaryMuscles ?? []), ...(lookup.profile.secondaryMuscles ?? [])];
        const hasOverlap = exerciseMuscles.some((m) => sessionMuscles.has(m));
        if (!hasOverlap) {
          logWarn("AI", "Functional exercise rejected — muscles don't match session blueprint", {
            exercise_name: lookup.source.name,
            exercise_muscles: exerciseMuscles,
            session_muscles: [...sessionMuscles]
          });
          return null;
        }
      }

      // Aquecimento (ativação isolada, ex.: manguito rotador) só faz sentido no
      // estilo TRADICIONAL. Em HIIT/funcional/calistenia o aquecimento é a própria
      // mobilidade + a primeira volta leve. Além disso, exige relação muscular com
      // a sessão (ex.: aquecimento de ombro não entra num treino de perna).
      const isWarmup = normalizeStoredExerciseType(lookup.source.type ?? lookup.source.metadata?.type) === "warmup";
      if (isWarmup) {
        const sessionMuscles = new Set([...blueprint.primaryMuscles, ...blueprint.secondaryMuscles]);
        const warmupMuscles = [
          ...(lookup.profile.primaryMuscles ?? []),
          ...(lookup.profile.secondaryMuscles ?? [])
        ];
        const styleAllowsWarmup = sessionStyle === "musculacao" || sessionStyle === "personal";
        if (!styleAllowsWarmup || !warmupMuscles.some((muscle) => sessionMuscles.has(muscle))) {
          logWarn("AI", "Warmup rejected — style/muscles don't match session", {
            exercise_name: lookup.source.name,
            session_style: sessionStyle,
            session_primary_muscles: blueprint.primaryMuscles
          });
          return null;
        }
      }

      let blockType = normalizeBlockType(exercise.blockType ?? exercise.type ?? exercise.trainingTechnique ?? exercise.technique);
      if (lookup.profile.movementType === "mobility") {
        blockType = "mobility";
      } else if (!strategy.allowedBlockTypes.includes(blockType)) {
        blockType = "normal";
      } else if (blockType === "drop-set" && lookup.profile.movementType === "compound") {
        blockType = "normal";
      } else if (blockType === "cluster" && strategy.level !== "advanced") {
        blockType = "normal";
      } else if (blockType === "isometria" && lookup.profile.movementType !== "isometric") {
        // 'isometria' (reps em tempo) só faz sentido em exercícios isométricos.
        // A IA às vezes marca um exercício dinâmico como isometria — rebaixa p/ normal.
        blockType = "normal";
      }

      // Aquecimento do catálogo SEMPRE vira bloco 'warmup', mesmo que a IA tenha mandado
      // outro blockType (ex.: 'normal') ou que o tipo não esteja na lista de blocos permitidos.
      if (isWarmup) {
        blockType = "warmup";
      }

      // Exercício ISOMÉTRICO sempre prescrito como 'isometria' (reps em tempo).
      // Impede que a IA/estruturação o transforme em bi-set/normal com repetições
      // (ex.: Prancha Isométrica saindo com "12 reps"). Em HIIT, a regra abaixo
      // sobrepõe para 'circuit' (mantendo reps em tempo).
      if (lookup.profile.movementType === "isometric") {
        blockType = "isometria";
      }

      // HIIT: a sessão inteira é UM circuito. Uniformiza os exercícios principais
      // como 'circuit' para ficarem agrupados (evita circuitos soltos no meio do
      // treino). Aquecimento e mobilidade ficam de fora.
      if (
        sessionStyle === "hiit" &&
        lookup.profile.movementType !== "mobility" &&
        blockType !== "warmup"
      ) {
        blockType = "circuit";
      }

      // Em HIIT/funcional o circuito é a estrutura base do treino, não uma
      // "técnica avançada" pontual — por isso fica isento do limite por sessão.
      const circuitIsStyleBase =
        blockType === "circuit" && (sessionStyle === "hiit" || sessionStyle === "funcional");

      if (isAdvancedBlockType(blockType) && !circuitIsStyleBase) {
        if (advancedBlocks >= strategy.maxAdvancedBlocksPerSession) {
          blockType = "normal";
        } else {
          advancedBlocks += 1;
        }
      }

      const movementType = lookup.profile.movementType;
      const legacyType = blockType === "mobility" ? "mobility" : isCombinedBlockType(blockType) ? "superset" : "normal";
      const trainingTechnique = resolveTrainingTechnique(exercise, blockType, blueprint, lookup.profile.primaryMuscles[0]);

      return {
        name: lookup.source.name,
        sets: String(normalizeSetsForBudget(exercise.sets, strategy, movementType, blockType)),
        reps: blockType === "isometria"
          ? (typeof exercise.reps === "string" && exercise.reps.trim() ? exercise.reps.trim() : "30s")
          : sessionStyle === "hiit" && movementType !== "mobility"
            ? resolveHiitTimeReps(exercise.reps)
            : String(normalizeRepsForBudget(exercise.reps, strategy, movementType, blockType, sessionStyle)),
        rest: `${normalizeRestForBudget(exercise.rest, strategy, blockType, movementType, sessionStyle)}s`,
        type: legacyType,
        method: trainingTechnique,
        technique: trainingTechnique,
        blockType,
        trainingTechnique,
        rationale:
          cleanText(exercise.rationale) || buildExerciseRationale(blockType, blueprint, lookup.profile.primaryMuscles[0]),
        notes: cleanText(exercise.notes) || buildExerciseNotes(blockType, movementType, strategy.level),
        muscleGroups: getExerciseMuscleGroups(lookup.source),
        primaryMuscles: normalizeMuscleList(exercise.primaryMuscles, lookup.profile.primaryMuscles),
        secondaryMuscles: normalizeMuscleList(exercise.secondaryMuscles, lookup.profile.secondaryMuscles),
        videoUrl: resolveExerciseVideoUrl(lookup.source),
        movementType
      } satisfies SanitizedExercise;
    })
    .filter(Boolean) as SanitizedExercise[];

  return enforceCombinedRuns(sanitized);
}

// ─── MODELOS DE TREINO (piloto) ────────────────────────────────────────────

function lookupSlotCandidate(name: string, exerciseMap: Map<string, ExerciseLookup>) {
  const lookup = exerciseMap.get(name.trim().toLowerCase());
  if (!lookup) return null;
  return {
    primaryMuscles: lookup.profile.primaryMuscles ?? [],
    movementType: lookup.profile.movementType,
    isWarmup: normalizeStoredExerciseType(lookup.source.type ?? lookup.source.metadata?.type) === "warmup"
  };
}

/**
 * Escolhe localmente um exercício para uma vaga que a IA deixou vazia ou
 * preencheu errado. Prefere não repetir; se não houver opção, repete (e loga).
 */
function pickTemplateSlotFallback(
  slot: TemplateSlot,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions: Set<string>,
  options: { avoidMachine?: boolean } = {}
): SanitizedExercise | null {
  const sessionStyle: TrainingStyle = blueprint.trainingStyle ?? strategy.trainingStyle;
  const collect = (target: TemplateSlot) =>
    Array.from(exerciseMap.values()).filter((lookup) => {
      const key = lookup.source.name.trim().toLowerCase();
      if (!allowedNames.has(key)) return false;
      if (sessionStyle !== "personal" && !matchesTrainingStyle(lookup.source, [sessionStyle])) return false;
      if (options.avoidMachine && isMachineExercise(lookup.source.name, exerciseMap)) return false;
      const candidate = lookupSlotCandidate(lookup.source.name, exerciseMap);
      return Boolean(candidate && matchesTemplateSlot(target, candidate));
    });

  let eligible = collect(slot);
  // Sem opção do tipo pedido (ex.: nenhum abdômen isométrico no catálogo do aluno):
  // aceita o mesmo músculo com outro tipo, para a vaga não ficar vazia.
  if (!eligible.length && slot.type !== "warmup") {
    eligible = collect({ ...slot, type: "core" });
    if (eligible.length) {
      logInfo("AI", "Vaga do modelo relaxada (mesmo musculo, outro tipo)", { session: blueprint.day, slot: slot.n });
    }
  }

  const fresh = eligible.filter((lookup) => !usedAcrossSessions.has(lookup.source.name.trim().toLowerCase()));
  const pool = fresh.length ? fresh : eligible;
  if (!pool.length) return null;

  // Progressão: perto da dificuldade-alvo primeiro; preferência por máquina desempata.
  const targetDifficulty = strategy.progression?.targetDifficulty ?? null;
  const scored = pool.map((lookup) => ({
    lookup,
    score:
      (targetDifficulty !== null && typeof lookup.source.difficulty === "number"
        ? -Math.round(Math.abs(lookup.source.difficulty - targetDifficulty)) * 10
        : 0) + (slot.machine && isMachineExercise(lookup.source.name, exerciseMap) ? 1 : 0)
  }));
  const best = Math.max(...scored.map((entry) => entry.score));
  const top = scored.filter((entry) => entry.score === best);
  const { lookup } = top[Math.floor(Math.random() * top.length)];

  if (!fresh.length) {
    logInfo("AI", "Vaga do modelo repetiu exercicio (sem outra opcao no catalogo)", {
      session: blueprint.day,
      slot: slot.n,
      exercise: lookup.source.name
    });
  }
  usedAcrossSessions.add(lookup.source.name.trim().toLowerCase());
  return buildFallbackExercise(lookup, strategy, blueprint);
}

/** Marca o exercício com os dados da vaga e aplica tipo/técnica definidos pelo modelo. */
function applyTemplateSlot(
  exercise: SanitizedExercise,
  slot: TemplateSlot,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
): SanitizedExercise {
  let blockType: WorkoutBlockType = "normal";
  if (exercise.blockType === "warmup" || slot.type === "warmup") blockType = "warmup";
  else if (exercise.movementType === "isometric") blockType = "isometria";
  else if (slot.technique && exercise.movementType !== "compound" && strategy.level !== "beginner") {
    blockType = slot.technique;
  }

  const trainingTechnique = resolveTrainingTechnique({}, blockType, blueprint, exercise.primaryMuscles?.[0]);
  const slotType =
    slot.type === "warmup"
      ? null
      : resolveMatchedSlotType(slot, {
          primaryMuscles: exercise.primaryMuscles ?? [],
          movementType: exercise.movementType,
          isWarmup: false
        });
  return {
    ...exercise,
    slotType,
    type: "normal",
    blockType,
    method: trainingTechnique,
    technique: trainingTechnique,
    trainingTechnique,
    blockId: undefined,
    blockLabel: undefined,
    rounds: undefined,
    restAfterRound: undefined,
    blockNotes: undefined,
    order: undefined,
    templateSlot: slot.n,
    templateBlock: slot.block,
    templateCut: slot.cut
  };
}

/**
 * Preenche as vagas do modelo com a resposta da IA. Cada exercício passa pela
 * sanitização normal (catálogo permitido, estilo, nível) e precisa servir à
 * vaga (músculo + tipo). Vaga inválida ou vazia → escolha local. Bloco com
 * máquina + máquina → troca o segundo por um sem máquina (ou desfaz o bloco).
 */
function fillTemplateSlots(
  rawExercises: AiWorkoutExercise[],
  template: WorkoutTemplate,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions: Set<string>,
  genderRules: GenderRules = { blockIsolatedGlutes: false, maxArmIsolatorsPerSession: null }
): SanitizedExercise[] {
  // 1) Liga cada exercício da IA à vaga (campo "slot"; sem ele, pela posição).
  const validSlots = new Set(template.slots.map((slot) => slot.n));
  const bySlot = new Map<number, AiWorkoutExercise>();
  const unassigned: AiWorkoutExercise[] = [];
  for (const raw of rawExercises) {
    const n = Number.parseInt(String(raw.slot ?? ""), 10);
    if (Number.isFinite(n) && validSlots.has(n) && !bySlot.has(n)) bySlot.set(n, raw);
    else unassigned.push(raw);
  }
  for (const slot of template.slots) {
    if (!bySlot.has(slot.n) && unassigned.length) bySlot.set(slot.n, unassigned.shift() as AiWorkoutExercise);
  }

  // 2) Valida vaga a vaga.
  const report: Record<string, string> = {};
  const filled: SanitizedExercise[] = [];
  for (const slot of template.slots) {
    const raw = bySlot.get(slot.n);
    let exercise: SanitizedExercise | null = null;

    if (raw) {
      const [candidate] = sanitizeAiDayExercises(
        [raw],
        strategy,
        blueprint,
        exerciseMap,
        allowedNames,
        usedAcrossSessions,
        { templateMode: true }
      );
      const info = candidate ? lookupSlotCandidate(candidate.name, exerciseMap) : null;
      if (candidate && info && matchesTemplateSlot(slot, info)) {
        exercise = candidate;
        report[slot.n] = "ia";
      } else if (candidate) {
        // Não serve para a vaga: libera o nome para outra vaga/treino.
        usedAcrossSessions.delete(candidate.name.trim().toLowerCase());
        report[slot.n] = `invalida (${candidate.name})`;
      } else {
        report[slot.n] = `rejeitada (${typeof raw.name === "string" ? raw.name : "?"})`;
      }
    }

    // Aquecimento vazio: o app completa depois (ensureSessionWarmup).
    if (!exercise && slot.type !== "warmup") {
      exercise = pickTemplateSlotFallback(slot, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
      if (exercise) report[slot.n] = `${report[slot.n] ?? "vazia"} → local (${exercise.name})`;
    }

    if (!exercise) {
      report[slot.n] = `${report[slot.n] ?? "vazia"} → sem exercicio`;
      continue;
    }
    filled.push(applyTemplateSlot(exercise, slot, strategy, blueprint));
  }

  // 2b) Regras por gênero: em vez de só tirar o exercício, tenta a alternativa da vaga
  //     ("também aceita"); ex.: tríceps → adutor quando a aluna já tem 1 isolador de braço.
  let armIsolators = 0;
  for (let index = 0; index < filled.length; index += 1) {
    const current = filled[index];
    const slot = template.slots.find((entry) => entry.n === current.templateSlot);
    if (!slot || current.blockType === "warmup") continue;
    const breaksRule = (exercise: SanitizedExercise) =>
      (genderRules.blockIsolatedGlutes && isIsolatedGluteInfo(exercise)) ||
      (genderRules.maxArmIsolatorsPerSession !== null &&
        isArmIsolatorInfo(exercise) &&
        armIsolators >= genderRules.maxArmIsolatorsPerSession);
    if (breaksRule(current)) {
      usedAcrossSessions.delete(current.name.trim().toLowerCase());
      const targets: TemplateSlot[] = [
        ...(slot.alsoAccept ?? []).map((extra) => ({
          ...slot,
          muscles: extra.muscles?.length ? extra.muscles : slot.muscles,
          type: extra.type ?? slot.type,
          alsoAccept: undefined
        })),
        { ...slot, alsoAccept: undefined }
      ];
      let replacement: SanitizedExercise | null = null;
      for (const target of targets) {
        const candidate = pickTemplateSlotFallback(target, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
        if (candidate && !breaksRule(candidate)) {
          replacement = candidate;
          break;
        }
        if (candidate) usedAcrossSessions.delete(candidate.name.trim().toLowerCase());
      }
      if (replacement) {
        filled[index] = applyTemplateSlot(replacement, slot, strategy, blueprint);
        report[slot.n] = `${report[slot.n] ?? ""} → regra de genero: ${replacement.name}`;
      } else {
        report[slot.n] = `${report[slot.n] ?? ""} → regra de genero: vaga removida`;
        filled.splice(index, 1);
        index -= 1;
        continue;
      }
    }
    if (genderRules.maxArmIsolatorsPerSession !== null && isArmIsolatorInfo(filled[index])) armIsolators += 1;
  }

  // 3) Regra fixa: nunca máquina com máquina no mesmo bloco.
  const blockIds = Array.from(new Set(filled.map((exercise) => exercise.templateBlock).filter(Boolean))) as string[];
  for (const blockId of blockIds) {
    const members = filled.filter((exercise) => exercise.templateBlock === blockId);
    const machines = members.filter((exercise) => isMachineExercise(exercise.name, exerciseMap));
    if (machines.length < 2) continue;

    const target = machines[machines.length - 1];
    const slot = template.slots.find((entry) => entry.n === target.templateSlot);
    const replacement = slot
      ? pickTemplateSlotFallback(slot, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions, { avoidMachine: true })
      : null;
    const index = filled.indexOf(target);
    if (replacement && slot) {
      usedAcrossSessions.delete(target.name.trim().toLowerCase());
      filled[index] = applyTemplateSlot(replacement, slot, strategy, blueprint);
      report[slot.n] = `maquina+maquina → ${replacement.name}`;
    } else {
      members.forEach((member) => {
        filled[filled.indexOf(member)] = { ...member, templateBlock: undefined };
      });
      report[`bloco ${blockId}`] = "desfeito (maquina+maquina sem alternativa)";
    }
  }

  logInfo("AI", "Vagas do modelo preenchidas", { session: blueprint.day, template: template.id, slots: report });
  return filled;
}

/** Ordem e blocos do modelo: aquecimento, depois as vagas na ordem; blocos pelos pares. */
function applyTemplateStructure(exercises: SanitizedExercise[], strategy: WorkoutStrategy, blueprint: SessionBlueprint) {
  const orderKey = (exercise: SanitizedExercise) =>
    exercise.blockType === "warmup" ? 0 : exercise.templateSlot ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...exercises].sort((left, right) => orderKey(left) - orderKey(right)).map(normalizeIsolatedRest);

  const groups: { blockType: CombinedBlockType; indexes: number[] }[] = [];
  let index = 0;
  while (index < ordered.length) {
    const blockId = ordered[index].templateBlock;
    let end = index + 1;
    while (blockId && end < ordered.length && ordered[end].templateBlock === blockId) end += 1;
    const indexes = Array.from({ length: end - index }, (_, offset) => index + offset);
    if (blockId && indexes.length >= 2 && indexes.length <= 3) {
      const muscles = new Set(indexes.map((position) => ordered[position].primaryMuscles?.[0] ?? ""));
      const sameMuscle = muscles.size === 1;
      const blockType: CombinedBlockType =
        indexes.length === 2 ? (sameMuscle ? "bi-set" : "superset") : sameMuscle ? "tri-set" : "circuit";
      groups.push({ blockType, indexes });
    }
    index = end;
  }

  const structured = groups.length ? applyCombinedGroups(ordered, groups, strategy, blueprint) : ordered;
  return structured.map(stripTemplateFields);
}

function stripTemplateFields(exercise: SanitizedExercise): SanitizedExercise {
  const { templateSlot: _slot, templateBlock: _block, templateCut: _cut, progressionApplied: _progression, ...rest } = exercise;
  return rest;
}

// Reordena para intercalar grupos musculares: evita 2 exercícios seguidos do
// mesmo músculo primário (ex.: flexão + flexão declinada + diamond). Importante
// no HIIT para não sobrecarregar o mesmo músculo e manter o ritmo do circuito.
function interleaveMuscleGroups(exercises: SanitizedExercise[]): SanitizedExercise[] {
  const remaining = [...exercises];
  const result: SanitizedExercise[] = [];

  while (remaining.length) {
    const lastMuscle = result.length ? result[result.length - 1].primaryMuscles?.[0] : undefined;
    // Prefere o próximo exercício cujo músculo primário difere do anterior.
    let index = remaining.findIndex((exercise) => (exercise.primaryMuscles?.[0]) !== lastMuscle);
    if (index === -1) index = 0; // só sobraram do mesmo músculo
    result.push(remaining[index]);
    remaining.splice(index, 1);
  }

  return result;
}

// O treino HIIT é montado INTEIRAMENTE pelo app (a IA cuida só dos outros estilos).
// Seleciona poucos exercícios HIIT, variando grupos musculares e sem repetir entre
// treinos. Reaproveita pickNextFallbackExercise (já respeita estilo/variedade/unicidade).
// Acha um exercício SIMILAR ao original (mesmo grupo muscular primário, mesmo
// estilo, dentro do catálogo permitido = nível/equipamento/local, e ainda não
// usado). Usado para substituir uma repetição entre treinos sem descaracterizar.
function findSimilarReplacement(
  original: ExerciseLookup,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions: Set<string> | undefined,
  seen: Set<string>,
  sessionStyle: TrainingStyle
): ExerciseLookup | null {
  const originalKey = original.source.name.trim().toLowerCase();
  const targetMuscle = original.profile.primaryMuscles?.[0];
  const targetMovement = original.profile.movementType;
  if (!targetMuscle) return null;

  const candidates = Array.from(exerciseMap.values()).filter((lookup) => {
    const key = lookup.source.name.trim().toLowerCase();
    if (key === originalKey) return false;
    if (seen.has(key) || usedAcrossSessions?.has(key)) return false;
    if (!allowedNames.has(key)) return false; // respeita equipamento/local/nível
    if (lookup.profile.movementType === "mobility") return false;
    if (sessionStyle !== "personal" && !matchesTrainingStyle(lookup.source, [sessionStyle])) return false;
    return lookup.profile.primaryMuscles?.[0] === targetMuscle;
  });

  // Prefere o mesmo tipo de movimento (composto/isolado/funcional/isométrico).
  candidates.sort((left, right) => {
    const leftScore = left.profile.movementType === targetMovement ? 1 : 0;
    const rightScore = right.profile.movementType === targetMovement ? 1 : 0;
    return rightScore - leftScore;
  });

  return candidates[0] ?? null;
}

function buildLocalHiitExercises(
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap: Map<string, ExerciseLookup>,
  allowedNames: Set<string>,
  usedAcrossSessions: Set<string>
): SanitizedExercise[] {
  const HIIT_EXERCISE_COUNT = 4; // circuito pequeno e intenso
  const result: SanitizedExercise[] = [];
  for (let i = 0; i < HIIT_EXERCISE_COUNT; i += 1) {
    const next = pickNextFallbackExercise(result, strategy, blueprint, exerciseMap, allowedNames, usedAcrossSessions);
    if (!next) break;
    result.push(next);
  }
  return result;
}

const HIIT_FORMAT_ROTATION: HiitFormat["id"][] = ["tabata", "intervals", "amrap", "emom", "pyramid"];

// Encaixa os exercícios do HIIT num FORMATO pré-moldado (o app é dono da
// estrutura). Intercala os músculos, marca tudo como UM circuito e sobrescreve
// séries/reps/descanso conforme a regra do formato. Elimina "circuito perdido".
function applyHiitFormat(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  hiitOrdinal: number
): { exercises: SanitizedExercise[]; format: HiitFormat } {
  // HIIT é um circuito PEQUENO (poucos exercícios, repetidos em voltas). Limita o
  // nº de exercícios para o treino não virar interminável (ex.: Tabata com 9).
  const HIIT_MAX_CIRCUIT_EXERCISES = 5;
  const circuitExercises = interleaveMuscleGroups(exercises).slice(0, HIIT_MAX_CIRCUIT_EXERCISES);
  const count = Math.max(1, circuitExercises.length);
  // HIIT dura entre 10 e 30 min — é intenso demais para durar mais, mesmo que a
  // pessoa peça 60 min no formulário. Por isso o tempo é capado aqui.
  const cappedMinutes = clamp(strategy.timeBudget.targetDurationMinutes, 10, 30);
  const availableSeconds = cappedMinutes * 60;
  const id = HIIT_FORMAT_ROTATION[hiitOrdinal % HIIT_FORMAT_ROTATION.length];

  let reps = "30s";
  let rest = "15s";
  let sets = 3;
  let label = "Circuito";
  let protocol = "";
  let description = "";

  if (id === "tabata") {
    const rounds = clamp(Math.round(availableSeconds / (count * 30)), 4, 8);
    reps = "20s"; rest = "10s"; sets = rounds;
    label = "Tabata";
    protocol = `${rounds} voltas · 20s trabalho / 10s descanso`;
    description = "Faça cada exercício por 20 segundos na máxima intensidade e descanse 10 segundos. Repita o circuito pelas voltas indicadas.";
  } else if (id === "intervals") {
    const variants = [{ w: 45, r: 15 }, { w: 40, r: 20 }, { w: 30, r: 30 }];
    const variant = variants[hiitOrdinal % variants.length];
    const rounds = clamp(Math.round(availableSeconds / (count * (variant.w + variant.r))), 3, 6);
    reps = `${variant.w}s`; rest = `${variant.r}s`; sets = rounds;
    label = `Intervalado ${variant.w}/${variant.r}`;
    protocol = `${rounds} voltas · ${variant.w}s trabalho / ${variant.r}s descanso`;
    description = `Trabalhe ${variant.w} segundos em cada exercício e descanse ${variant.r} segundos antes do próximo. Repita o circuito a cada volta.`;
  } else if (id === "amrap") {
    const minutes = cappedMinutes;
    reps = "12"; rest = "0s"; sets = 1;
    label = "AMRAP";
    protocol = `${minutes} min · faça o máximo de voltas do circuito`;
    description = `AMRAP = "o máximo de voltas possível". Faça quantas voltas do circuito conseguir em ${minutes} minutos, descansando só quando precisar.`;
  } else if (id === "emom") {
    const minutes = cappedMinutes;
    reps = "12"; rest = "0s"; sets = Math.max(2, Math.floor(minutes / count));
    label = "EMOM";
    protocol = `${minutes} min · 1 exercício por minuto`;
    description = "EMOM = a cada minuto, você completa a série do exercício. O tempo que sobrar dentro do minuto é o seu descanso.";
  } else {
    // pirâmide: repetições sobem e descem ao longo das séries
    reps = "10/15/20/15/10"; rest = "20s"; sets = 5;
    label = "Pirâmide";
    protocol = `5 séries em pirâmide (10→20→10 reps) · 20s descanso`;
    description = "As repetições sobem e depois descem a cada série (10, 15, 20, 15, 10), aumentando e reduzindo a intensidade ao longo do exercício.";
  }

  const applied = circuitExercises.map((exercise) => ({
    ...exercise,
    blockType: "circuit" as WorkoutBlockType,
    type: "superset",
    // Limpa o blockId/label individual para os exercícios formarem UM circuito só
    // (sem isso viram D1, D2, D3… separados no app).
    blockId: undefined,
    blockLabel: undefined,
    sets: String(sets),
    reps,
    rest,
    method: "circuito",
    technique: "circuito",
    trainingTechnique: "circuito"
  }));

  return { exercises: applied, format: { id, label, protocol, description } };
}

function structureSessionExercises(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap?: Map<string, ExerciseLookup>
) {
  // Treino com modelo: a ordem e os blocos vêm do modelo (sem reordenar).
  if (exercises.some((exercise) => exercise.templateSlot != null)) {
    return applyTemplateStructure(exercises, strategy, blueprint);
  }

  const ordered = [...exercises].sort((left, right) => scoreExerciseOrder(right, blueprint) - scoreExerciseOrder(left, blueprint));

  // Estilos da IA: o app é dono da estrutura dos blocos combinados (método do Renato).
  // A IA escolhe os exercícios; as regras de pareamento ficam em lib/workout-combined-blocks.ts.
  const respectAi = (blueprint.trainingStyle ?? strategy.trainingStyle) !== "hiit";
  if (respectAi) {
    return applyRuleBasedCombinedBlocks(ordered, strategy, blueprint, exerciseMap);
  }

  const withExistingBlocks = annotateExistingCombinedBlocks(ordered, strategy, blueprint);

  const withContextualBlocks = addContextualCombinedBlocks(withExistingBlocks, strategy, blueprint);
  const withTechniques = applyStandaloneIntensityTechniques(withContextualBlocks, strategy, blueprint);
  // Revalida os blocos combinados DEPOIS da reordenação: a reordenação pode ter
  // separado um circuito/bi-set, deixando um bloco "solto" (ex.: circuito de 1).
  // enforceCombinedRuns rebaixa para 'normal' qualquer bloco abaixo do mínimo.
  return enforceCombinedRuns(withTechniques);
}

function isMachineExercise(name: string, exerciseMap?: Map<string, ExerciseLookup>) {
  const lookup = exerciseMap?.get(name.trim().toLowerCase());
  if (!lookup) return false;
  return normalizeExerciseEquipmentList(lookup.source.equipment ?? lookup.source.metadata?.equipment).some(
    (item) => item === "machine" || item.includes("maquina")
  );
}

function parseSecondsValue(value: unknown) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

const COMBINED_TECHNIQUE_LABEL: Record<CombinedBlockType, string> = {
  superset: "superset",
  "bi-set": "bi-set",
  "tri-set": "tri-set",
  circuit: "circuito"
};

/**
 * Monta os blocos combinados do treino pelas regras do método (ver
 * lib/workout-combined-blocks.ts). Descarta os blocos que a IA tenha proposto
 * e refaz tudo, para o padrão ser o mesmo em todos os treinos do programa.
 */
function applyRuleBasedCombinedBlocks(
  ordered: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  exerciseMap?: Map<string, ExerciseLookup>
) {
  // 1) Zera blocos combinados vindos da IA (viram exercícios normais).
  const base = ordered.map((exercise) => {
    if (!isCombinedBlockType(exercise.blockType)) return exercise;
    return {
      ...exercise,
      type: "normal",
      blockType: "normal" as WorkoutBlockType,
      method: "tradicional",
      technique: "tradicional",
      trainingTechnique: "tradicional",
      blockId: undefined,
      blockLabel: undefined,
      rounds: undefined,
      restAfterRound: undefined,
      blockNotes: undefined,
      order: undefined
    } satisfies SanitizedExercise;
  });

  const groups = planCombinedGroups(
    base.map((exercise) => ({
      movementType: exercise.movementType,
      blockType: exercise.blockType ?? null,
      primaryMuscles: exercise.primaryMuscles ?? [],
      secondaryMuscles: exercise.secondaryMuscles ?? [],
      isMachine: isMachineExercise(exercise.name, exerciseMap)
    })),
    {
      level: strategy.level,
      style: blueprint.trainingStyle ?? strategy.trainingStyle,
      availableMinutes: strategy.timeBudget.availableTimeMinutes,
      goalStyle: strategy.goalStyle
    }
  );

  if (!groups.length) {
    return base.map(normalizeIsolatedRest);
  }

  return applyCombinedGroups(base.map(normalizeIsolatedRest), groups, strategy, blueprint);
}

// Rest de exercício vindo de circuito da IA pode ser ~0: não serve como descanso de fim de rodada.
function normalizeIsolatedRest(exercise: SanitizedExercise) {
  return parseSecondsValue(exercise.rest) > 15 ? exercise : { ...exercise, rest: "45s" };
}

/**
 * Aplica as regras fixas de bloco combinado a grupos já decididos: mesmo nº de
 * séries (o menor), 0 s dentro do bloco, descanso no fim da rodada, e deixa os
 * exercícios do bloco colados na posição do primeiro.
 */
function applyCombinedGroups(
  result: SanitizedExercise[],
  groups: { blockType: CombinedBlockType; indexes: number[] }[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  groups.forEach((group, groupIndex) => {
    const members = group.indexes.map((index) => result[index]);
    // Regra fixa: mesmo nº de séries no bloco = o MENOR valor.
    const setsList = members.map((member) => parseSecondsValue(member.sets)).filter((value) => value > 0);
    const sets = setsList.length ? Math.min(...setsList) : 3;
    // Descanso só no fim da rodada: o maior descanso entre os exercícios do bloco.
    const roundRest = Math.max(45, ...members.map((member) => parseSecondsValue(member.rest)));

    applyCombinedBlockMetadata(result, group.indexes, group.blockType, groupIndex + 1, strategy, blueprint);

    group.indexes.forEach((index, position) => {
      const label = COMBINED_TECHNIQUE_LABEL[group.blockType];
      result[index] = {
        ...result[index],
        sets: String(sets),
        rest: position === group.indexes.length - 1 ? `${roundRest}s` : "0s",
        rounds: String(sets),
        restAfterRound: `${roundRest} segundos`,
        method: label,
        technique: label,
        trainingTechnique: label
      };
    });
  });

  // 2) Deixa os exercícios do mesmo bloco colados, na posição do primeiro deles.
  const firstOfGroup = new Map(groups.map((group) => [group.indexes[0], group]));
  const inGroup = new Set(groups.flatMap((group) => group.indexes));
  const output: SanitizedExercise[] = [];
  result.forEach((exercise, index) => {
    const group = firstOfGroup.get(index);
    if (group) {
      group.indexes.forEach((memberIndex) => output.push(result[memberIndex]));
    } else if (!inGroup.has(index)) {
      output.push(exercise);
    }
  });

  return output;
}

function scoreExerciseOrder(exercise: SanitizedExercise, blueprint: SessionBlueprint) {
  let score = 0;

  // Aquecimento sempre primeiro (logo após a mobilidade, que é adicionada à parte).
  if (exercise.blockType === "warmup" || exercise.movementType === "warmup") {
    return 1000;
  }

  if (exercise.movementType === "compound") score += 28;
  if (exercise.movementType === "functional") score += 6;
  if ((exercise.primaryMuscles ?? []).some((muscle) => blueprint.primaryMuscles.includes(muscle))) score += 16;
  if ((exercise.primaryMuscles ?? []).some((muscle) => blueprint.secondaryMuscles.includes(muscle))) score += 9;
  if ((exercise.secondaryMuscles ?? []).some((muscle) => blueprint.primaryMuscles.includes(muscle))) score += 5;
  if ((exercise.primaryMuscles ?? []).includes("abs")) score -= 6;
  if ((exercise.primaryMuscles ?? []).includes("calves")) score -= 4;
  if (exercise.blockType === "circuit") score -= 10;
  if (isCombinedBlockType(exercise.blockType)) score -= 2;

  return score;
}

function annotateExistingCombinedBlocks(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const result = [...exercises];
  let cursor = 0;
  let blockIndex = 1;

  while (cursor < result.length) {
    const currentBlockType = result[cursor].blockType;

    if (!isCombinedBlockType(currentBlockType)) {
      cursor += 1;
      continue;
    }

    const blockType = currentBlockType as CombinedBlockType;

    const indexes = [cursor];
    let lookahead = cursor + 1;

    while (lookahead < result.length && result[lookahead].blockType === blockType) {
      indexes.push(lookahead);
      lookahead += 1;
    }

    if (indexes.length >= getCombinedBlockSize(blockType)) {
      applyCombinedBlockMetadata(result, indexes, blockType, blockIndex, strategy, blueprint);
      blockIndex += 1;
    }

    cursor = lookahead;
  }

  return result;
}

function addContextualCombinedBlocks(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const result = [...exercises];
  const targetBlocks = resolveTargetCombinedBlocks(strategy, result);
  let currentBlocks = countCombinedBlocks(result);
  let blockSequence = currentBlocks + 1;

  if (currentBlocks >= targetBlocks) {
    return result;
  }

  const desiredTypes = resolveDesiredCombinedTypes(strategy, blueprint, targetBlocks);

  for (const desiredType of desiredTypes) {
    if (currentBlocks >= targetBlocks) {
      break;
    }

    const window = pickCombinedBlockWindow(result, desiredType, strategy, blueprint);
    if (!window) {
      continue;
    }

    applyCombinedBlockMetadata(result, window.indexes, desiredType, blockSequence, strategy, blueprint);
    currentBlocks += 1;
    blockSequence += 1;
  }

  return result;
}

function applyStandaloneIntensityTechniques(
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  if (exercises.some((exercise) => isAdvancedBlockType(exercise.blockType) && !isCombinedBlockType(exercise.blockType))) {
    return exercises;
  }

  const candidateIndex = [...exercises]
    .map((exercise, index) => ({ exercise, index }))
    .reverse()
    .find(({ exercise }) => {
      if (exercise.blockType !== "normal") return false;
      if (exercise.movementType === "mobility") return false;
      if (exercise.movementType === "compound") return false;
      return true;
    })?.index;

  if (candidateIndex === undefined) {
    return exercises;
  }

  let blockType: WorkoutBlockType | null = null;

  if (strategy.level === "beginner") {
    blockType = strategy.allowedBlockTypes.includes("tempo_controlado")
      ? "tempo_controlado"
      : strategy.allowedBlockTypes.includes("isometria")
        ? "isometria"
        : null;
  } else if (strategy.goalStyle === "hypertrophy") {
    blockType = strategy.allowedBlockTypes.includes("drop-set")
      ? "drop-set"
      : strategy.allowedBlockTypes.includes("tempo_controlado")
        ? "tempo_controlado"
        : null;
  } else if (strategy.goalStyle === "conditioning") {
    blockType = strategy.allowedBlockTypes.includes("tempo_controlado") ? "tempo_controlado" : null;
  }

  if (!blockType) {
    return exercises;
  }

  const result = [...exercises];
  const candidate = result[candidateIndex];
  const trainingTechnique = resolveTrainingTechnique({ trainingTechnique: candidate.trainingTechnique ?? candidate.technique ?? undefined }, blockType, blueprint, candidate.primaryMuscles?.[0]);

  result[candidateIndex] = {
    ...candidate,
    blockType,
    method: trainingTechnique,
    technique: trainingTechnique,
    trainingTechnique,
    notes: candidate.notes || buildExerciseNotes(blockType, candidate.movementType, strategy.level)
  };

  return result;
}

function enforceCombinedRuns(exercises: SanitizedExercise[]) {
  const result = [...exercises];
  let index = 0;

  while (index < result.length) {
    const blockType = result[index].blockType;

    if (!isCombinedBlockType(blockType)) {
      index += 1;
      continue;
    }

    let end = index;
    while (end + 1 < result.length && result[end + 1].blockType === blockType) {
      end += 1;
    }

    const runLength = end - index + 1;
    const required = blockType === "tri-set" || blockType === "circuit" ? 3 : 2;

    if (runLength < required) {
      for (let cursor = index; cursor <= end; cursor += 1) {
        result[cursor] = {
          ...result[cursor],
          type: "normal",
          blockType: "normal",
          technique: "tradicional",
          trainingTechnique: "tradicional"
        };
      }
    }

    index = end + 1;
  }

  return result;
}

function countCombinedBlocks(exercises: SanitizedExercise[]) {
  let count = 0;
  let cursor = 0;

  while (cursor < exercises.length) {
    const blockType = exercises[cursor].blockType;
    if (!isCombinedBlockType(blockType)) {
      cursor += 1;
      continue;
    }

    count += 1;

    let lookahead = cursor + 1;
    while (lookahead < exercises.length && exercises[lookahead].blockType === blockType) {
      lookahead += 1;
    }
    cursor = lookahead;
  }

  return count;
}

function resolveTargetCombinedBlocks(strategy: WorkoutStrategy, exercises: SanitizedExercise[]) {
  if (exercises.length < 4) return 0;
  const maxAllowedByLength = Math.max(0, Math.floor(exercises.length / 2));
  const beginnerCap = strategy.level === "beginner" ? 1 : strategy.level === "intermediate" ? 2 : 3;
  const target = Math.min(strategy.timeBudget.targetCombinedBlocks, maxAllowedByLength, beginnerCap);

  if (!strategy.allowedBlockTypes.some(isCombinedBlockType)) {
    return 0;
  }

  if (strategy.timeBudget.bucket === "express" && exercises.length < 5) {
    return Math.min(target, 1);
  }

  return Math.max(strategy.timeBudget.combinedBlockRange.min, target);
}

function resolveDesiredCombinedTypes(
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint,
  targetBlocks: number
): CombinedBlockType[] {
  const preferred = blueprint.preferredBlockTypes.filter(isCombinedBlockType) as CombinedBlockType[];
  const defaults: CombinedBlockType[] =
    strategy.goalStyle === "conditioning"
      ? ["circuit", "superset", "bi-set", "tri-set"]
      : strategy.level === "advanced"
        ? ["bi-set", "superset", "tri-set", "circuit"]
        : ["superset", "bi-set", "circuit", "tri-set"];

  const merged = Array.from(new Set([...preferred, ...defaults])).filter((blockType) =>
    strategy.allowedBlockTypes.includes(blockType)
  );

  while (merged.length < targetBlocks && defaults.length) {
    const next = defaults[merged.length % defaults.length];
    if (!merged.includes(next) && strategy.allowedBlockTypes.includes(next)) {
      merged.push(next);
    } else if (merged.length >= defaults.length) {
      break;
    }
  }

  return merged.slice(0, Math.max(targetBlocks, 1));
}

function pickCombinedBlockWindow(
  exercises: SanitizedExercise[],
  blockType: CombinedBlockType,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const size = getCombinedBlockSize(blockType);
  const startIndex = resolvePrimeBoundary(exercises, strategy);
  let bestWindow: BlockWindow | null = null;

  for (let cursor = startIndex; cursor <= exercises.length - size; cursor += 1) {
    const indexes = Array.from({ length: size }, (_, offset) => cursor + offset);
    const windowExercises = indexes.map((index) => exercises[index]);

    if (
      windowExercises.some((exercise) => exercise.blockType !== "normal") ||
      windowExercises.some((exercise) => !canUseInAutoCombinedBlock(exercise, blockType, strategy))
    ) {
      continue;
    }

    const score = scoreCombinedWindow(windowExercises, blockType, blueprint, cursor, exercises.length);
    if (!bestWindow || score > bestWindow.score) {
      bestWindow = {
        start: cursor,
        indexes,
        score
      };
    }
  }

  return bestWindow;
}

function canUseInAutoCombinedBlock(
  exercise: SanitizedExercise,
  blockType: CombinedBlockType,
  strategy: WorkoutStrategy
) {
  if (exercise.movementType === "mobility") {
    return false;
  }

  if (exercise.movementType === "compound") {
    if (strategy.level !== "advanced") {
      return false;
    }

    return !((exercise.primaryMuscles ?? []).includes("quadriceps") || (exercise.primaryMuscles ?? []).includes("hamstrings"));
  }

  if (blockType === "circuit") {
    return exercise.movementType === "functional" || exercise.movementType === "isolation" || (exercise.primaryMuscles ?? []).includes("abs");
  }

  return true;
}

function scoreCombinedWindow(
  exercises: SanitizedExercise[],
  blockType: CombinedBlockType,
  blueprint: SessionBlueprint,
  startIndex: number,
  totalExercises: number
) {
  const primaryMuscles = exercises.flatMap((exercise) => exercise.primaryMuscles ?? []);
  const uniquePrimary = new Set(primaryMuscles);
  let score = 0;

  score += primaryMuscles.filter((muscle) => blueprint.primaryMuscles.includes(muscle)).length * 4;
  score += primaryMuscles.filter((muscle) => blueprint.secondaryMuscles.includes(muscle)).length * 2;

  if (blockType === "superset") {
    score += uniquePrimary.size >= 2 ? 8 : 3;
  } else if (blockType === "bi-set") {
    score += uniquePrimary.size === 1 ? 10 : 5;
  } else if (blockType === "tri-set") {
    const lowerBodyHits = primaryMuscles.filter((muscle) => ["quadriceps", "hamstrings", "glutes", "calves"].includes(muscle)).length;
    score += lowerBodyHits >= 2 ? 10 : 6;
  } else if (blockType === "circuit") {
    const functionalHits = exercises.filter((exercise) => exercise.movementType === "functional").length;
    score += uniquePrimary.size >= 2 ? 8 : 4;
    score += functionalHits * 3;
    score += startIndex >= Math.max(1, totalExercises - 4) ? 4 : 0;
  }

  return score;
}

function resolvePrimeBoundary(exercises: SanitizedExercise[], strategy: WorkoutStrategy) {
  const maxPrime =
    strategy.timeBudget.bucket === "express"
      ? 1
      : strategy.timeBudget.bucket === "short"
        ? strategy.level === "beginner"
          ? 1
          : 2
        : strategy.timeBudget.bucket === "long" && strategy.level === "advanced"
          ? 3
          : strategy.level === "beginner"
            ? 1
            : 2;
  let count = 0;

  for (const exercise of exercises) {
    if (exercise.movementType !== "compound") {
      break;
    }
    count += 1;
    if (count >= maxPrime) {
      break;
    }
  }

  return count;
}

function applyCombinedBlockMetadata(
  exercises: SanitizedExercise[],
  indexes: number[],
  blockType: CombinedBlockType,
  blockSequence: number,
  strategy: WorkoutStrategy,
  blueprint: SessionBlueprint
) {
  const blockId = `${blockType}-${blockSequence}`;
  const blockExercises = indexes.map((index) => exercises[index]);
  const blockLabel = buildContextualBlockLabel(blockType, blockExercises);
  const rounds = resolveCombinedBlockRounds(blockType, blockExercises, strategy);
  const restAfterRound = resolveCombinedBlockRest(blockType, strategy);
  const blockNotes = buildContextualBlockNotes(blockType);

  indexes.forEach((index, exerciseIndex) => {
    const current = exercises[index];
    const trainingTechnique = resolveTrainingTechnique(
      { trainingTechnique: current.trainingTechnique ?? current.technique ?? undefined },
      blockType,
      blueprint,
      current.primaryMuscles?.[0]
    );

    exercises[index] = {
      ...current,
      type: "normal",
      method: trainingTechnique,
      technique: trainingTechnique,
      trainingTechnique,
      blockType,
      blockId,
      blockLabel,
      rounds,
      restAfterRound,
      blockNotes,
      order: buildCombinedExerciseOrder(blockType, exerciseIndex),
      rest: exerciseIndex === 0 ? "0-15 segundos" : "0 segundos"
    };
  });
}

function buildContextualBlockLabel(blockType: CombinedBlockType, exercises: SanitizedExercise[]) {
  const labels = Array.from(
    new Set(
      exercises
        .flatMap((exercise) => exercise.primaryMuscles ?? [])
        .map((muscle) => formatFocusMuscleLabel(muscle))
        .filter(Boolean)
    )
  ).slice(0, 3);

  if (!labels.length) {
    return getCombinedBlockDisplayLabel(blockType);
  }

  return `${getCombinedBlockDisplayLabel(blockType)} de ${joinHumanLabels(labels)}`;
}

function resolveCombinedBlockRounds(
  blockType: CombinedBlockType,
  exercises: SanitizedExercise[],
  strategy: WorkoutStrategy
) {
  const base =
    strategy.timeBudget.bucket === "express"
      ? 2
      : strategy.level === "beginner"
        ? 2
        : blockType === "tri-set" || blockType === "circuit"
          ? strategy.timeBudget.bucket === "long" ? 4 : 3
          : strategy.timeBudget.bucket === "extended" || strategy.timeBudget.bucket === "long"
            ? 4
            : 3;
  const parsedSets = exercises
    .map((exercise) => Number.parseInt(exercise.sets, 10))
    .filter((value) => Number.isFinite(value) && value > 0);

  if (!parsedSets.length) {
    return String(base);
  }

  const minRounds = strategy.timeBudget.bucket === "express" ? 2 : 2;
  return String(Math.max(minRounds, Math.min(base, Math.min(...parsedSets))));
}

function resolveCombinedBlockRest(blockType: CombinedBlockType, strategy: WorkoutStrategy) {
  if (blockType === "circuit") {
    if (strategy.timeBudget.bucket === "express" || strategy.timeBudget.bucket === "short") {
      return "45-60 segundos";
    }

    return strategy.level === "beginner" ? "60-75 segundos" : "45-60 segundos";
  }

  if (blockType === "tri-set") {
    if (strategy.timeBudget.bucket === "long") {
      return strategy.level === "advanced" ? "75-90 segundos" : "75 segundos";
    }

    return strategy.level === "advanced" ? "60-75 segundos" : "75 segundos";
  }

  if (strategy.timeBudget.bucket === "express") {
    return "45-60 segundos";
  }

  if (strategy.timeBudget.bucket === "short") {
    return strategy.level === "beginner" ? "60-75 segundos" : "45-60 segundos";
  }

  if (strategy.timeBudget.bucket === "long") {
    return strategy.level === "advanced" ? "75-90 segundos" : "60-75 segundos";
  }

  return strategy.level === "beginner" ? "75-90 segundos" : "60-75 segundos";
}

function buildContextualBlockNotes(blockType: CombinedBlockType) {
  if (blockType === "circuit") {
    return "Complete todos os exercícios em sequência e só então descanse ao final da volta.";
  }

  return "Execute a sequência completa antes de descansar ao final da volta.";
}

function buildCombinedExerciseOrder(blockType: CombinedBlockType, exerciseIndex: number) {
  const prefixMap: Record<CombinedBlockType, string> = {
    superset: "A",
    "bi-set": "B",
    "tri-set": "C",
    circuit: "D"
  };

  return `${prefixMap[blockType]}${exerciseIndex + 1}`;
}

function getCombinedBlockSize(blockType: CombinedBlockType) {
  return blockType === "tri-set" || blockType === "circuit" ? 3 : 2;
}

function getCombinedBlockDisplayLabel(blockType: CombinedBlockType) {
  if (blockType === "superset") return "Supersérie";
  if (blockType === "bi-set") return "Bi-set";
  if (blockType === "tri-set") return "Tri-set";
  return "Circuito";
}

function buildSessionFocusLabel(
  rawFocus: string | undefined,
  exercises: SanitizedExercise[],
  blueprint: SessionBlueprint
) {
  const manualFocus = cleanText(rawFocus);
  if (manualFocus && !normalizeText(manualFocus).includes("full body")) {
    return manualFocus;
  }

  const weightedMuscles = new Map<string, number>();

  exercises.forEach((exercise) => {
    (exercise.primaryMuscles ?? []).forEach((muscle) => {
      weightedMuscles.set(muscle, (weightedMuscles.get(muscle) ?? 0) + 3);
    });
    (exercise.secondaryMuscles ?? []).forEach((muscle) => {
      weightedMuscles.set(muscle, (weightedMuscles.get(muscle) ?? 0) + 1);
    });
  });

  const rankedPrimary = Array.from(weightedMuscles.entries())
    .sort((left, right) => right[1] - left[1])
    .map(([muscle]) => muscle)
    .filter((muscle) => blueprint.primaryMuscles.includes(muscle))
    .slice(0, 3);

  const rankedSecondary = Array.from(weightedMuscles.entries())
    .sort((left, right) => right[1] - left[1])
    .map(([muscle]) => muscle)
    .filter((muscle) => !rankedPrimary.includes(muscle) && blueprint.secondaryMuscles.includes(muscle))
    .slice(0, 2);

  const primaryLabel = joinHumanLabels(rankedPrimary.map(formatFocusMuscleLabel).filter(Boolean));
  const secondaryLabel = joinHumanLabels(rankedSecondary.map(formatFocusMuscleLabel).filter(Boolean));

  if (primaryLabel && secondaryLabel) {
    return `${primaryLabel} e ${secondaryLabel} complementares`;
  }

  return primaryLabel || blueprint.sessionFocus;
}

function buildSectionProgressionTip(strategy: WorkoutStrategy, exercises: SanitizedExercise[]) {
  const hasCombinedBlock = exercises.some((exercise) => isCombinedBlockType(exercise.blockType));
  const hasAdvancedTechnique = exercises.some(
    (exercise) => isAdvancedBlockType(exercise.blockType) && !isCombinedBlockType(exercise.blockType)
  );

  if (strategy.level === "beginner") {
    if (hasCombinedBlock || strategy.goalStyle === "conditioning") {
      return "Complete as voltas com boa técnica e respiração controlada antes de reduzir descansos ou acelerar o ritmo.";
    }

    return "Quando completar todas as séries com boa técnica e sem perder controle do movimento, aumente levemente a carga na próxima sessão.";
  }

  if (strategy.level === "intermediate") {
    if (strategy.goalStyle === "conditioning") {
      return "Tente manter a mesma qualidade de movimento enquanto reduz ligeiramente os descansos ou aumenta uma repetição por exercício a cada 1-2 semanas.";
    }

    if (hasCombinedBlock) {
      return "Tente progredir em carga ou repetições a cada 1-2 semanas, mantendo execução consistente e descansos controlados entre os blocos.";
    }

    return "Progrida em carga ou repetições a cada 1-2 semanas, preservando técnica limpa e estabilidade nas séries principais.";
  }

  if (hasAdvancedTechnique || hasCombinedBlock) {
    return "Priorize progressão dupla: aumente repetições dentro da faixa proposta antes de subir a carga. Nos blocos intensificadores, mantenha a execução antes de buscar mais peso.";
  }

  return "Use progressão dupla nas séries principais: feche o topo da faixa de repetições com técnica consistente antes de subir a carga.";
}

function buildPlanProgressionNotes(strategy: WorkoutStrategy, sections: WorkoutSection[]) {
  const firstSpecificTip = sections.find((section) => section.progressionTip)?.progressionTip;
  if (firstSpecificTip) {
    return firstSpecificTip;
  }

  if (strategy.level === "beginner") {
    return "Quando completar todas as séries com boa técnica e sem perder controle do movimento, aumente levemente a carga na próxima sessão.";
  }

  if (strategy.level === "intermediate") {
    return "Tente progredir em carga ou repetições a cada 1-2 semanas, mantendo execução consistente e descansos controlados.";
  }

  return "Priorize progressão dupla: aumente repetições dentro da faixa proposta antes de subir a carga e preserve a técnica nas técnicas intensificadoras.";
}

function formatFocusMuscleLabel(value?: string | null) {
  const normalized = normalizeWorkoutMuscle(value);
  const labels: Record<string, string> = {
    chest: "peito",
    back: "costas",
    quadriceps: "quadríceps",
    hamstrings: "posterior de coxa",
    glutes: "glúteos",
    shoulders: "ombros",
    biceps: "bíceps",
    triceps: "tríceps",
    calves: "panturrilhas",
    abs: "abdômen",
    lower_back: "lombar",
    hip_flexors: "flexores do quadril",
    full_body: "corpo inteiro"
  };

  if (!normalized) {
    return "";
  }

  return labels[normalized] ?? formatExerciseMuscleLabel(normalized).toLowerCase();
}

function joinHumanLabels(values: string[]) {
  if (!values.length) return "";
  if (values.length === 1) return values[0];
  if (values.length === 2) return `${values[0]} e ${values[1]}`;
  return `${values.slice(0, -1).join(", ")} e ${values[values.length - 1]}`;
}

function buildFallbackMobility(blueprint: SessionBlueprint): SanitizedExercise {
  return {
    name: mobilityNameByFocus(blueprint.primaryMuscles[0] ?? "full_body"),
    sets: "1",
    reps: "30-40 segundos",
    rest: "15s",
    type: "mobility",
    method: "mobilidade",
    technique: "mobilidade",
    blockType: "mobility",
    trainingTechnique: "mobilidade",
    rationale: "Prepara articulações e melhora a qualidade do primeiro movimento principal.",
    notes: "Use ritmo controlado e respiração constante.",
    muscleGroups: [blueprint.primaryMuscles[0] ?? "full_body"],
    primaryMuscles: [blueprint.primaryMuscles[0] ?? "full_body"],
    secondaryMuscles: [],
    videoUrl: null,
    movementType: "mobility"
  };
}

function resolveTrainingTechnique(
  exercise: AiWorkoutExercise,
  blockType: WorkoutBlockType,
  blueprint: SessionBlueprint,
  primaryMuscle: string | undefined
) {
  const raw = cleanText(exercise.trainingTechnique ?? exercise.technique);
  if (raw) {
    return raw;
  }

  if (blockType === "normal") return "tradicional";
  if (blockType === "mobility") return "mobilidade";
  if (blockType === "superset") return "supersérie para otimizar tempo";
  if (blockType === "bi-set") return `bi-set focado em ${formatMuscleLabel(primaryMuscle)}`;
  if (blockType === "tri-set") return "tri-set metabólico controlado";
  if (blockType === "drop-set") return "drop-set na última série";
  if (blockType === "rest-pause") return "rest-pause para manter tensão";
  if (blockType === "cluster") return "cluster técnico";
  if (blockType === "isometria") return "isometria no pico da contração";
  if (blockType === "tempo_controlado") return "tempo controlado na fase excêntrica";
  if (blockType === "parciais") return "repetições parciais controladas";
  if (blockType === "pre-exaustao") return `pré-exaustão para ${formatMuscleLabel(primaryMuscle)}`;
  if (blockType === "pos-exaustao") return `pós-exaustão para ${formatMuscleLabel(primaryMuscle)}`;
  // Rótulo curto e limpo (igual aos demais), em vez de uma frase descritiva.
  return "circuito";
}

function buildExerciseRationale(blockType: WorkoutBlockType, blueprint: SessionBlueprint, primaryMuscle: string | undefined) {
  if (blockType === "mobility") {
    return "Abre a sessão com preparação articular e ativação específica.";
  }

  if (isCombinedBlockType(blockType)) {
    return `Aumenta a densidade do treino sem perder o foco em ${formatMuscleLabel(primaryMuscle)}.`;
  }

  if (blockType === "drop-set" || blockType === "rest-pause" || blockType === "cluster") {
    return `Intensifica ${formatMuscleLabel(primaryMuscle)} sem inflar o volume total da sessão.`;
  }

  return `Exercício alinhado ao foco da sessão: ${blueprint.sessionFocus.toLowerCase()}.`;
}

function buildExerciseNotes(blockType: WorkoutBlockType, movementType: string, level: WorkoutStrategy["level"]) {
  if (blockType === "mobility") {
    return "Sem fadiga alta. Foque amplitude e controle.";
  }

  if (blockType === "drop-set" || blockType === "rest-pause") {
    return "Aplique a técnica apenas na última série planejada.";
  }

  if (movementType === "compound") {
    return level === "beginner"
      ? "Priorize técnica, amplitude segura e carga controlada."
      : "Mantenha execução estável antes de aumentar a carga.";
  }

  return "Mantenha tensão contínua na musculatura alvo.";
}

function scoreExerciseForStrategy(exercise: ExerciseRecord, strategy: WorkoutStrategy) {
  const profile = buildExerciseProfile(exercise);
  const targetWeights: Record<string, number> = {};

  for (const session of strategy.sessions) {
    for (const muscle of session.primaryMuscles) {
      targetWeights[muscle] = (targetWeights[muscle] ?? 0) + 4;
    }
    for (const muscle of session.secondaryMuscles) {
      targetWeights[muscle] = (targetWeights[muscle] ?? 0) + 2;
    }
  }

  let score = 0;
  for (const muscle of profile.primaryMuscles) {
    score += targetWeights[muscle] ?? 0;
  }
  for (const muscle of profile.secondaryMuscles) {
    score += Math.max(0, (targetWeights[muscle] ?? 0) - 1);
  }

  if (profile.movementType === "mobility") score += 6;
  if (profile.movementType === "compound") score += 5;
  if (profile.movementType === "functional") score += strategy.goalStyle === "conditioning" ? 4 : 1;
  if (profile.movementType === "isolation") score += 2;

  return score;
}

function getDefaultSets(strategy: WorkoutStrategy, movementType: string) {
  return resolveSetBounds(strategy, movementType, "normal").target;
}

function getDefaultReps(strategy: WorkoutStrategy, movementType: string, blockType?: WorkoutBlockType): number | string {
  if (blockType === "isometria") return "30s";
  return resolveRepBounds(strategy, movementType, blockType).target;
}

function getDefaultRest(strategy: WorkoutStrategy, blockType: WorkoutBlockType, movementType: string) {
  return resolveRestBounds(strategy, blockType, movementType).target;
}

function normalizeSetsForBudget(
  value: unknown,
  strategy: WorkoutStrategy,
  movementType: string,
  blockType: WorkoutBlockType
) {
  const bounds = resolveSetBounds(strategy, movementType, blockType);
  return clamp(sanitizeFixedNumber(value, bounds.target), bounds.min, bounds.max);
}

/**
 * Reps em formato tempo para HIIT (trabalho por tempo, não repetições).
 * Se a IA enviou um tempo válido, usa-o (clamp 15-60s); senão default 30s.
 */
function resolveHiitTimeReps(value: unknown): string {
  if (typeof value === "string") {
    const match = value.trim().match(/^(\d+)\s*s$/i);
    if (match) {
      return `${clamp(Number(match[1]), 15, 60)}s`;
    }
  }
  return "30s";
}

function normalizeRestForBudget(
  value: unknown,
  strategy: WorkoutStrategy,
  blockType: WorkoutBlockType,
  movementType: string,
  sessionStyle?: TrainingStyle
) {
  const bounds = resolveRestBounds(strategy, blockType, movementType, sessionStyle);
  return clamp(sanitizeFixedNumber(value, bounds.target), bounds.min, bounds.max);
}

function sanitizeFixedNumber(value: unknown, fallback: number) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(1, Math.round(value));
  }

  if (typeof value === "string") {
    const numeric = Number.parseInt(value.replace(/[^\d]/g, ""), 10);
    if (Number.isFinite(numeric)) {
      return Math.max(1, Math.round(numeric));
    }
  }

  return fallback;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function normalizeDayLabel(value: string | undefined, index: number) {
  const trimmed = (value ?? "").replace("Treino ", "").trim();
  if (!trimmed) {
    return String.fromCharCode(65 + index);
  }
  return trimmed.toUpperCase().slice(0, 1);
}

function normalizeFocus(value: string[] | string | undefined, fallback: string) {
  const normalized = normalizeWorkoutMuscle(Array.isArray(value) ? value[0] : value);
  return normalized || fallback;
}

function normalizeMuscleList(value: string[] | undefined, fallback: string[]) {
  if (!Array.isArray(value) || !value.length) {
    return [...fallback];
  }

  const normalized = value
    .map((item) => normalizeWorkoutMuscle(item))
    .filter((item): item is string => Boolean(item));
  return normalized.length ? Array.from(new Set(normalized)) : [...fallback];
}

function normalizeWorkoutMuscle(value?: string | null) {
  const normalized = normalizeExerciseMuscleGroup(value);

  if (normalized) {
    return normalized;
  }

  const raw = normalizeText(value);
  if (raw === "full body" || raw === "full_body") {
    return "full_body";
  }

  return raw || null;
}

function pushExercise(target: ExerciseRecord[], added: Set<string>, exercise: ExerciseRecord) {
  if (added.has(exercise.id)) {
    return;
  }

  added.add(exercise.id);
  target.push(exercise);
}

function matchesLocation(exercise: ExerciseRecord, location: QuizAnswers["location"]) {
  const locations = normalizeStringArray(exercise.location ?? exercise.metadata?.location).map(normalizeLocation);
  if (!locations.length) return true;

  // Academia completa pode usar exercícios de academia de condomínio (subconjunto)
  if (location === "gym" && locations.includes("condo_gym")) return true;

  return locations.includes(location);
}

function matchesEquipment(exercise: ExerciseRecord, allowedEquipment: Set<string>) {
  // Se o exercício tem equipamentos obrigatórios (todos necessários ao mesmo tempo),
  // o usuário precisa ter TODOS eles — lógica AND.
  const requiredEquipment = normalizeStringArray(
    exercise.required_equipment ?? exercise.metadata?.required_equipment
  ).map(normalizeEquipment).filter(Boolean);

  if (requiredEquipment.length > 0) {
    return requiredEquipment.every((item) => allowedEquipment.has(item));
  }

  // Sem required_equipment: comportamento padrão — usuário precisa de qualquer um — lógica OR.
  const equipment = normalizeStringArray(exercise.equipment ?? exercise.metadata?.equipment).map(normalizeEquipment);
  if (!equipment.length) return true;
  return equipment.some((item) => allowedEquipment.has(item));
}

function matchesTrainingStyle(exercise: ExerciseRecord, trainingStyles: TrainingStyle[]) {
  // União dos estilos do plano (multi-estilo). Sem estilo concreto → sem filtro.
  const wanted = trainingStyles.filter((style) => style !== "personal");
  if (!wanted.length) return true;

  const styles = normalizeStringArray(exercise.training_styles).map((value) => value.toLowerCase().trim());

  // Quando há estilo concreto, exercícios sem estilo marcado não entram.
  if (!styles.length) return false;

  return styles.some((style) => (wanted as string[]).includes(style));
}

function cleanText(value?: string | null) {
  const normalized = repairPtBrText(value);
  return normalized ? normalized : "";
}

function normalizeStringArray(value?: string | string[] | null) {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function normalizeText(value?: string | null) {
  return value
    ?.normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase() ?? "";
}

function normalizeLocation(value: string) {
  const normalized = normalizeText(value).replaceAll(" ", "_");
  if (normalized === "academia") return "gym";
  if (normalized === "casa") return "home";
  if (normalized === "academia_de_condominio" || normalized === "academia_condominio" || normalized === "condominio") return "condo_gym";
  return normalized;
}

function normalizeEquipment(value: string) {
  const normalized = normalizeText(value).replaceAll(" ", "_");

  const map: Record<string, string> = {
    peso_corporal: "bodyweight",
    "peso-corporal": "bodyweight",
    bodyweight: "bodyweight",
    halteres: "halteres",
    dumbbell: "halteres",
    elasticos: "elasticos",
    elastico: "elasticos",
    fita_suspensa: "fita_suspensa",
    fitball: "fitball",
    caneleira: "caneleira",
    kettlebell: "kettlebell",
    rolo_abdominal: "rolo_abdominal",
    rolo: "rolo_abdominal",
    rolinho: "rolo_abdominal",
    ab_wheel: "rolo_abdominal",
    barra_fixa: "barra_fixa",
    barra_anilhas: "barra_anilhas",
    barra_e_anilhas: "barra_anilhas",
    anilhas: "barra_anilhas",
    paralelas: "paralelas",
    paralela: "paralelas",
    disco_equilibrio: "disco_equilibrio",
    bosu: "disco_equilibrio",
    nenhum: "nenhum"
  };

  return map[normalized] ?? normalized;
}

function normalizeEquipmentList(values?: string[] | null) {
  return Array.from(new Set((values ?? []).map(normalizeEquipment))).sort();
}

// Locais equipados pelo ambiente (academia e academia de condomínio): o próprio
// local fornece os equipamentos, então liberamos todo o kit — inclusive "machine".
// O filtro de LOCAL (matchesLocation) já restringe aos exercícios cadastrados para
// aquele local. Em "casa" mantém o comportamento atual: só peso corporal + materiais
// que o usuário marcou (portanto "machine" continua barrado em casa).
const VENUE_EQUIPPED_LOCATIONS = new Set<QuizAnswers["location"]>(["gym", "condo_gym"]);

function buildAllowedEquipment(answers: Pick<QuizAnswers, "location" | "equipment">) {
  if (VENUE_EQUIPPED_LOCATIONS.has(answers.location)) {
    return new Set<string>(["bodyweight", ...EXERCISE_EQUIPMENT_OPTIONS.map((option) => option.value)]);
  }
  return new Set(["bodyweight", ...normalizeEquipmentList(answers.equipment)]);
}

function mobilityNameByFocus(focus: string) {
  const labels: Record<string, string> = {
    chest: "Mobilidade torácica",
    back: "Mobilidade escapular",
    quadriceps: "Mobilidade de quadril",
    hamstrings: "Mobilidade de posterior",
    glutes: "Ativação de glúteos",
    shoulders: "Rotação de ombros",
    abs: "Ativação de core",
    lower_back: "Mobilidade de coluna lombar",
    full_body: "Mobilidade global"
  };

  return labels[focus] ?? "Mobilidade global";
}

function formatGoal(goal: QuizAnswers["goal"]) {
  const labels: Record<QuizAnswers["goal"], string> = {
    lose_weight: "emagrecimento",
    gain_muscle: "hipertrofia",
    body_recomposition: "recomposição corporal",
    improve_conditioning: "condicionamento"
  };

  return labels[goal];
}

function formatLevel(level: WorkoutStrategy["level"]) {
  const labels = {
    beginner: "Iniciante",
    intermediate: "Intermediario",
    advanced: "Avancado"
  };

  return labels[level];
}

/**
 * Substituição: respeita o NÍVEL do aluno e a DIFICULDADE (1-5) do exercício original.
 * A dificuldade não limita o nível: um exercício do mesmo nível pode ter dificuldades diferentes.
 * - Muito difícil: mesmo nível, dificuldade MENOR (a mais próxima primeiro)
 * - Muito fácil: mesmo nível, dificuldade MAIOR (a mais próxima primeiro)
 * - Outros motivos: mesmo nível, dificuldade parecida (±1)
 * Se não houver, tenta o nível vizinho na mesma direção (avançado nunca recebe iniciante),
 * depois o mesmo nível com qualquer dificuldade. Original de aquecimento: sem regra.
 */
function selectReplacementByLevelAndDifficulty(
  pool: ExerciseRecord[],
  original: ExerciseRecord,
  userLevel: WorkoutStrategy["level"],
  reason?: string
): ExerciseRecord[] {
  if (normalizeStoredExerciseType(original.type ?? original.metadata?.type ?? null) === "warmup") return pool;

  const origDiff = original.difficulty ?? 3;
  const diff = (exercise: ExerciseRecord) => exercise.difficulty ?? 3;
  const closeness = (a: ExerciseRecord, b: ExerciseRecord) => Math.abs(diff(a) - origDiff) - Math.abs(diff(b) - origDiff);
  const inDirection = (exercise: ExerciseRecord) =>
    reason === "too_hard" ? diff(exercise) < origDiff
    : reason === "too_easy" ? diff(exercise) > origDiff
    : Math.abs(diff(exercise) - origDiff) <= 1;
  const MAX_CANDIDATES = 20;

  const sameLevel = pool.filter((exercise) => matchesExerciseLevel(exercise, userLevel));
  const stages: Array<{ label: string; list: ExerciseRecord[] }> = [
    { label: "mesmo_nivel_direcao", list: sameLevel.filter(inDirection) },
    {
      label: "nivel_vizinho_direcao",
      list: pool.filter((exercise) => !sameLevel.includes(exercise) && getNeighborLevelRank(exercise, userLevel) !== null && inDirection(exercise))
    },
    { label: "mesmo_nivel_qualquer", list: sameLevel }
  ];

  for (const stage of stages) {
    if (stage.list.length) {
      if (stage.label !== "mesmo_nivel_direcao") {
        logInfo("AI", "Substituicao usando fallback de nivel/dificuldade", {
          user_level: userLevel,
          reason: reason ?? null,
          original_difficulty: origDiff,
          stage: stage.label,
          candidates: stage.list.length
        });
      }
      return [...stage.list].sort(closeness).slice(0, MAX_CANDIDATES);
    }
  }
  return [];
}

/**
 * Ajusta a prescrição (repetições, descanso, tipo do bloco e técnica) ao exercício
 * que entrou na troca, seguindo as mesmas regras da geração do treino.
 *
 * - Isométrico → dinâmico: sai o tempo ("30s") e entram repetições; sai a técnica "isometria".
 * - Dinâmico → isométrico: repetições viram tempo ("30s") e o bloco vira "isometria".
 * - Dinâmico → dinâmico: só corrige reps/descanso que fiquem fora da faixa do novo tipo
 *   (ex.: composto ↔ isolador). Drop-set em exercício composto volta a ser normal.
 * - Séries NUNCA mudam (exercícios de um bloco combinado precisam ter as mesmas séries).
 * - Dentro de bloco combinado o descanso é estrutura do bloco (0s no par) → não mexe.
 * - HIIT (circuito por tempo), mobilidade e aquecimento ficam como estão.
 */
export function adaptReplacementPrescription(
  original: WorkoutExercise,
  replacement: ExerciseRecord,
  answers: QuizAnswers,
  sessionStyle?: string | null
): Pick<WorkoutExercise, "reps" | "rest" | "blockType" | "method" | "technique" | "trainingTechnique"> {
  const kept = {
    reps: original.reps,
    rest: original.rest,
    blockType: original.blockType,
    method: original.method,
    technique: original.technique,
    trainingTechnique: original.trainingTechnique
  };

  const originalBlockType = normalizeBlockType(original.blockType ?? null);
  if (
    originalBlockType === "warmup" ||
    originalBlockType === "mobility" ||
    originalBlockType === "circuit" ||
    original.type === "mobility" ||
    sessionStyle === "hiit"
  ) {
    return kept;
  }

  const strategy = buildWorkoutStrategy(answers);
  const movementType = buildExerciseProfile(replacement).movementType;
  if (movementType === "mobility") return kept;

  const style = (sessionStyle ?? undefined) as TrainingStyle | undefined;
  const isTimeReps = (value: string) => /^\d+\s*s$/i.test((value ?? "").trim());
  const originalIsIsometric = originalBlockType === "isometria" || isTimeReps(original.reps);
  const replacementIsIsometric = movementType === "isometric";

  let blockType: WorkoutBlockType = originalBlockType;
  if (replacementIsIsometric) {
    blockType = "isometria";
  } else if (blockType === "isometria") {
    blockType = "normal";
  } else if (blockType === "drop-set" && movementType === "compound") {
    blockType = "normal";
  }

  let reps = original.reps;
  if (replacementIsIsometric) {
    reps = originalIsIsometric ? original.reps : "30s";
  } else if (originalIsIsometric) {
    reps = String(resolveRepBounds(strategy, movementType, blockType, style).target);
  } else {
    // Mantém o número se couber na faixa do novo tipo; senão encaixa na faixa.
    reps = String(normalizeRepsForBudget(original.reps, strategy, movementType, blockType, style));
  }

  // Trocou entre isométrico e dinâmico → descanso padrão do novo tipo; senão mantém
  // o atual se couber na faixa. Em bloco combinado o descanso é do bloco (não mexe).
  const changedKind = originalIsIsometric !== replacementIsIsometric;
  const inCombinedBlock = Boolean(original.blockId);
  const rest = inCombinedBlock
    ? original.rest
    : `${normalizeRestForBudget(changedKind ? null : original.rest, strategy, blockType, movementType, style)}s`;

  if (blockType === originalBlockType) {
    return { ...kept, reps, rest };
  }

  const technique = resolveTrainingTechnique({}, blockType, {} as SessionBlueprint, getPrimaryExerciseMuscle(replacement) ?? undefined);
  return { reps, rest, blockType, method: technique, technique, trainingTechnique: technique };
}

export function filterReplacementCandidates(
  originalExercise: ExerciseRecord,
  exercisesInWorkoutDay: string[],
  answers: QuizAnswers,
  exerciseLibrary: ExerciseRecord[],
  excludedExerciseIds: string[] = [],
  reason?: string,
  // Treino com modelo: mantém o tipo da vaga (isolador continua isolador) e, em bloco
  // combinado com máquina, evita outra máquina. O músculo é sempre o do exercício trocado.
  options: { slotType?: string | null; avoidMachine?: boolean } = {}
) {
  const primaryMuscle = getPrimaryExerciseMuscle(originalExercise);
  const allowedEquipment = buildAllowedEquipment(answers);
  const daySet = new Set(exercisesInWorkoutDay);
  // Exercícios já descartados pelo usuário (lista user_excluded_exercises).
  // Nunca devem voltar como substitutos até o usuário removê-los da lista.
  const excludedSet = new Set(excludedExerciseIds);
  // Regras por gênero: homem não recebe glúteo isolado; mulher só recebe isolador de
  // braço se o treino ainda não tiver outro (o exercício trocado não conta).
  const genderRules = resolveGenderRules(answers);
  const otherArmIsolators =
    genderRules.maxArmIsolatorsPerSession === null
      ? 0
      : exerciseLibrary.filter(
          (exercise) => daySet.has(exercise.id) && exercise.id !== originalExercise.id && isArmIsolatorExercise(exercise)
        ).length;
  const armIsolatorsFull =
    genderRules.maxArmIsolatorsPerSession !== null && otherArmIsolators >= genderRules.maxArmIsolatorsPerSession;

  const baseCandidates = exerciseLibrary
    .filter((exercise) => exercise.id !== originalExercise.id)
    .filter((exercise) => !daySet.has(exercise.id))
    .filter((exercise) => !excludedSet.has(exercise.id))
    .filter((exercise) => normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type ?? null) !== "mobility")
    // Exercício principal nunca vira aquecimento (aquecimento tem troca própria: pickPrepReplacement).
    .filter((exercise) => normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type ?? null) !== "warmup")
    .filter((exercise) => getPrimaryExerciseMuscle(exercise) === primaryMuscle)
    .filter((exercise) => matchesLocation(exercise, answers.location))
    .filter((exercise) => matchesEquipment(exercise, allowedEquipment));
  const genderCandidates = baseCandidates
    .filter((exercise) => !isBlockedByGenderRules(exercise, genderRules))
    .filter((exercise) => !(armIsolatorsFull && isArmIsolatorExercise(exercise)));
  // Nunca trava a troca: se a regra zerar as opções (plano antigo), usa a lista sem ela.
  let candidates = genderCandidates.length ? genderCandidates : baseCandidates;
  if (options.slotType) {
    const sameSlotType = candidates.filter((exercise) =>
      matchesSlotTypeForMovement(options.slotType as string, buildExerciseProfile(exercise).movementType)
    );
    if (sameSlotType.length) candidates = sameSlotType;
  }
  if (options.avoidMachine) {
    const notMachine = candidates.filter(
      (exercise) =>
        !normalizeExerciseEquipmentList(exercise.equipment ?? exercise.metadata?.equipment).some(
          (item) => item === "machine" || item.includes("maquina")
        )
    );
    if (notMachine.length) candidates = notMachine;
  }

  const selectedCandidates = selectReplacementByLevelAndDifficulty(
    candidates,
    originalExercise,
    buildWorkoutStrategy(answers).level,
    reason
  );

  return selectedCandidates.map((exercise) => ({
    id: exercise.id,
    name: exercise.name,
    difficulty: exercise.difficulty ?? null,
    primaryMuscle: getPrimaryExerciseMuscle(exercise),
    type: normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type ?? null),
    equipment: normalizeExerciseEquipmentList(exercise.equipment ?? exercise.metadata?.equipment)
  }));
}

/**
 * Troca de mobilidade/aquecimento: escolha local (sem IA, sem regra de nível/dificuldade —
 * são exercícios preparatórios). Mantém o MESMO tipo (mobilidade→mobilidade, aquecimento→aquecimento),
 * respeita local/equipamento, não repete exercício já no treino nem os descartados pelo aluno,
 * e prefere o mesmo músculo principal. "Equipamento indisponível" evita o mesmo material.
 */
export function pickPrepReplacement(
  original: ExerciseRecord,
  namesInWorkout: string[],
  answers: QuizAnswers,
  exerciseLibrary: ExerciseRecord[],
  excludedExerciseIds: string[] = [],
  reason?: string
): ExerciseRecord | null {
  const prepType = normalizeStoredExerciseType(original.type ?? original.metadata?.type ?? null);
  const used = new Set(namesInWorkout.map((name) => name.trim().toLowerCase()));
  const excluded = new Set(excludedExerciseIds);
  const allowedEquipment = buildAllowedEquipment(answers);
  const primary = getPrimaryExerciseMuscle(original);

  let pool = exerciseLibrary
    .filter((exercise) => exercise.id !== original.id)
    .filter((exercise) => !excluded.has(exercise.id))
    .filter((exercise) => !used.has(exercise.name.trim().toLowerCase()))
    .filter((exercise) => normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type ?? null) === prepType)
    .filter((exercise) => matchesLocation(exercise, answers.location))
    .filter((exercise) => matchesEquipment(exercise, allowedEquipment));

  if (reason === "no_equipment") {
    const blocked = new Set(
      normalizeExerciseEquipmentList(original.equipment ?? original.metadata?.equipment).filter(
        (item) => item !== "bodyweight" && item !== "machine"
      )
    );
    if (blocked.size) {
      const different = pool.filter(
        (exercise) =>
          !normalizeExerciseEquipmentList(exercise.equipment ?? exercise.metadata?.equipment).some((item) => blocked.has(item))
      );
      if (different.length) pool = different;
    }
  }

  const samePrimary = pool.filter((exercise) => getPrimaryExerciseMuscle(exercise) === primary);
  const finalPool = samePrimary.length ? samePrimary : pool;
  if (!finalPool.length) return null;
  return finalPool[Math.floor(Math.random() * finalPool.length)];
}

type ReplacementCandidate = ReturnType<typeof filterReplacementCandidates>[number];

export async function callAIForReplacement(
  originalExercise: { id: string; name: string; primaryMuscle: string | null; type: string | null; difficulty?: number | null },
  reason: string,
  candidates: ReplacementCandidate[],
  answers: QuizAnswers
): Promise<{ replacementExerciseId: string; replacementExerciseName: string; reasoning: string }> {
  const openai = getOpenAIClient();

  const levelByExperience: Record<string, string> = {
    no_training: "Iniciante",
    lt_6_months: "Iniciante",
    "6_to_12_months": "Intermediário",
    gt_1_year: "Avançado"
  };

  const reasonLabel: Record<string, string> = {
    too_hard: "Muito difícil",
    too_easy: "Muito fácil",
    no_equipment: "Equipamento indisponível",
    dont_like: "Não gostei"
  };

  const level = levelByExperience[answers.experience] ?? "Iniciante";
  const location = answers.location === "gym" ? "Academia" : answers.location === "condo_gym" ? "Academia do condomínio" : "Casa";
  const reasonPt = reasonLabel[reason] ?? reason;

  const prompt = `Você é um seletor de exercícios. Sua única tarefa é escolher um exercício substituto a partir da lista de candidatos fornecida.

REGRAS OBRIGATÓRIAS:
- Escolha exatamente 1 exercício da lista de candidatos abaixo.
- Não invente exercícios. Use somente os da lista.
- Não altere séries, repetições, descanso, técnica ou estrutura do treino.
- Não inclua exercícios de mobilidade.

CONTEXTO DO USUÁRIO:
- Objetivo: ${answers.goal}
- Nível: ${level}
- Local: ${location}

EXERCÍCIO A SUBSTITUIR:
- Nome: ${originalExercise.name}
- Músculo principal: ${originalExercise.primaryMuscle}
- Tipo: ${originalExercise.type ?? ""}
- Dificuldade (1 a 5): ${originalExercise.difficulty ?? "não informada"}

MOTIVO DA SUBSTITUICAO: ${reasonPt}

CRITERIO DE SELECAO POR MOTIVO:
- Os candidatos já foram filtrados pelo nível do aluno e pela dificuldade (campo "difficulty", de 1 a 5). Não escolha fora da lista.
- "Muito difícil": os candidatos têm dificuldade menor; escolha a variação mais próxima em movimento/função (prefira a de dificuldade imediatamente menor).
- "Muito fácil": os candidatos têm dificuldade maior; escolha a variação mais próxima em movimento/função (prefira a de dificuldade imediatamente maior).
- "Equipamento indisponível": escolha exercício com equipamento diferente, mesmo grupo muscular.
- "Não gostei": escolha alternativa equivalente em função e grupo muscular.

CANDIDATOS DISPONÍVEIS:
${JSON.stringify(candidates, null, 2)}

Responda APENAS com JSON válido, sem texto adicional:
{
  "replacementExerciseId": "id_do_exercicio",
  "replacementExerciseName": "Nome do exercício",
  "reasoning": "Motivo objetivo em uma frase."
}`;

  const response = await openai.chat.completions.create({
    model: getWorkoutModel(),
    ...getModelSamplingParams(getWorkoutModel(), 0.4),
    messages: [{ role: "user", content: prompt }]
  });

  const raw = response.choices[0]?.message?.content;

  if (!raw) {
    throw new Error("A OpenAI não retornou conteúdo para a substituição de exercício.");
  }

  const fencedMatch = raw.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = fencedMatch?.[1]?.trim() ?? raw.trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error(`Resposta da IA para substituição não é JSON válido: ${raw}`);
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>).replacementExerciseId !== "string" ||
    typeof (parsed as Record<string, unknown>).replacementExerciseName !== "string" ||
    typeof (parsed as Record<string, unknown>).reasoning !== "string"
  ) {
    throw new Error(`Resposta da IA para substituição está incompleta: ${JSON.stringify(parsed)}`);
  }

  const result = parsed as { replacementExerciseId: string; replacementExerciseName: string; reasoning: string };
  return result;
}



/**
 * Escolha entre opções (Fase 2 das substituições): a IA ordena as melhores opções
 * da lista de candidatos (já filtrada pelas regras do app) e devolve até `count` ids.
 * Premium recebe 3 opções para escolher; Free recebe 1 (a "minha escolha").
 *
 * Nunca trava a troca: se a IA falhar ou devolver ids fora da lista, completa com
 * os primeiros candidatos (que já vêm ordenados por nível/dificuldade).
 */
export async function rankReplacementOptions(
  originalExercise: { id: string; name: string; primaryMuscle: string | null; type: string | null; difficulty?: number | null },
  reason: string,
  candidates: ReplacementCandidate[],
  answers: QuizAnswers,
  count: number
): Promise<string[]> {
  const wanted = Math.max(1, Math.min(count, candidates.length));
  const candidateIds = candidates.map((candidate) => candidate.id);
  if (candidates.length <= wanted) return candidateIds.slice(0, wanted);

  const levelByExperience: Record<string, string> = {
    no_training: "Iniciante",
    lt_6_months: "Iniciante",
    "6_to_12_months": "Intermediário",
    gt_1_year: "Avançado"
  };
  const reasonLabel: Record<string, string> = {
    too_hard: "Muito difícil",
    too_easy: "Muito fácil",
    no_equipment: "Equipamento indisponível",
    dont_like: "Não gostei"
  };
  const level = levelByExperience[answers.experience] ?? "Iniciante";
  const location = answers.location === "gym" ? "Academia" : answers.location === "condo_gym" ? "Academia do condomínio" : "Casa";

  const prompt = `Você é um seletor de exercícios. Sua tarefa é escolher os ${wanted} melhores exercícios substitutos a partir da lista de candidatos e ordená-los do melhor para o pior.

REGRAS OBRIGATÓRIAS:
- Escolha exatamente ${wanted} exercício(s) DIFERENTES da lista de candidatos abaixo.
- Não invente exercícios. Use somente os ids da lista.
- O primeiro da lista deve ser a sua melhor indicação.
- Prefira opções variadas entre si (equipamento ou variação diferentes), para o aluno ter escolha de verdade.

CONTEXTO DO USUÁRIO:
- Objetivo: ${answers.goal}
- Nível: ${level}
- Local: ${location}

EXERCÍCIO A SUBSTITUIR:
- Nome: ${originalExercise.name}
- Músculo principal: ${originalExercise.primaryMuscle}
- Tipo: ${originalExercise.type ?? ""}
- Dificuldade (1 a 5): ${originalExercise.difficulty ?? "não informada"}

MOTIVO DA SUBSTITUICAO: ${reasonLabel[reason] ?? reason}

CRITERIO DE SELECAO POR MOTIVO:
- Os candidatos já foram filtrados pelo nível do aluno e pela dificuldade (campo "difficulty", de 1 a 5).
- "Muito difícil": prefira as variações mais próximas em movimento/função, com dificuldade imediatamente menor.
- "Muito fácil": prefira as variações mais próximas em movimento/função, com dificuldade imediatamente maior.
- "Equipamento indisponível": exercícios com equipamento diferente, mesmo grupo muscular.
- "Não gostei": alternativas equivalentes em função e grupo muscular.

CANDIDATOS DISPONÍVEIS:
${JSON.stringify(candidates, null, 2)}

Responda APENAS com JSON válido, sem texto adicional:
{
  "optionIds": ["id_1", "id_2"]
}`;

  const picked: string[] = [];
  try {
    const openai = getOpenAIClient();
    const response = await openai.chat.completions.create({
      model: getWorkoutModel(),
      ...getModelSamplingParams(getWorkoutModel(), 0.4),
      messages: [{ role: "user", content: prompt }]
    });
    const raw = response.choices[0]?.message?.content ?? "";
    const fencedMatch = raw.trim().match(/```(?:json)?\s*([\s\S]*?)```/i);
    const jsonText = fencedMatch?.[1]?.trim() ?? raw.trim();
    const parsed = JSON.parse(jsonText) as { optionIds?: unknown };
    if (Array.isArray(parsed.optionIds)) {
      const valid = new Set(candidateIds);
      for (const id of parsed.optionIds) {
        if (typeof id === "string" && valid.has(id) && !picked.includes(id)) picked.push(id);
        if (picked.length >= wanted) break;
      }
    }
  } catch {
    // Segue com o complemento abaixo (primeiros candidatos).
  }

  for (const id of candidateIds) {
    if (picked.length >= wanted) break;
    if (!picked.includes(id)) picked.push(id);
  }
  return picked;
}

// ── Treino Extra ────────────────────────────────────────────────────────────

export type ExtraWorkoutContext = {
  availableMinutes: number;
  availableEquipment: import("@/lib/types").HomeEquipment[];
  focusMuscleGroup: string;
  // Estilo escolhido para o treino extra (1 estilo). "personal" = app decide.
  trainingStyle?: import("@/lib/types").TrainingStyle;
  previousWorkout: WorkoutPlan | null;
  recentSessionKeys: string[];
  excludedExerciseIds: string[];
  userId?: string | null;
};

/**
 * Gera um treino avulso ("extra") de sessão única.
 * Usa a mesma engine da geração regular, mas com answers modificados (days=1,
 * time/equipment do contexto) e instruções extras injetadas no prompt.
 */
export async function generateExtraWorkoutWithAI(
  answers: import("@/lib/types").QuizAnswers,
  diagnosis: import("@/lib/types").DiagnosisResult,
  exerciseLibrary: import("@/lib/types").ExerciseRecord[],
  extraContext: ExtraWorkoutContext
): Promise<WorkoutPlan> {
  const extraAnswers = {
    ...answers,
    days: 1,
    time: extraContext.availableMinutes,
    equipment: extraContext.availableEquipment.includes("nenhum") || extraContext.availableEquipment.length === 0
      ? []
      : extraContext.availableEquipment,
    focusRegion: "balanced" as import("@/lib/types").FocusRegion,
    // O foco escolhido no Treino Extra (Glúteos, Bíceps, Tríceps) libera a regra por gênero.
    genderRuleFocus: focusRegionFromExtraFocus(extraContext.focusMuscleGroup),
    // Estilo do treino extra (1 estilo). Reusa toda a engine de estilo da geração
    // regular: filtro de catálogo, HIIT montado pelo app + formatos, etc.
    trainingStyle: extraContext.trainingStyle ?? answers.trainingStyle ?? "personal",
    trainingStyles: undefined
  };

  const regularExerciseNames = extraContext.previousWorkout
    ? extraContext.previousWorkout.sections
        .flatMap((s) => s.exercises.map((e) => e.name))
        .slice(0, 20)
    : [];

  const hasFocus = extraContext.focusMuscleGroup && extraContext.focusMuscleGroup !== "Sem preferência";

  const extraInstructions = [
    "",
    "INSTRUÇÕES PARA TREINO EXTRA:",
    "Este é um treino EXTRA avulso, fora do programa regular. Deve ser COMPLETO e independente (única sessão, apenas 1 Treino A).",
    `Duração: ${extraContext.availableMinutes} minutos. Respeite rigorosamente esse tempo.`,
    // Em locais equipados (condomínio/academia) o catálogo já vem filtrado para os
    // exercícios cadastrados do local — não restringe a "peso corporal".
    VENUE_EQUIPPED_LOCATIONS.has(answers.location)
      ? `Local do treino: ${answers.location === "condo_gym" ? "academia do condomínio" : "academia"}. Use os equipamentos e exercícios disponíveis nesse local (o catálogo já está filtrado para ele).`
      : extraContext.availableEquipment.length > 0 && !extraContext.availableEquipment.includes("nenhum")
        ? `Equipamentos disponíveis AGORA: ${extraContext.availableEquipment.join(", ")}. Use APENAS esses equipamentos.`
        : "Equipamentos disponíveis AGORA: apenas peso corporal (bodyweight). Use APENAS exercícios sem equipamento.",
    hasFocus
      ? `Intensificar grupo muscular: ${extraContext.focusMuscleGroup}. Priorize exercícios para este grupo.`
      : "Treino equilibrado, sem foco específico em grupo muscular.",
    ...(regularExerciseNames.length > 0
      ? [`Evite repetir estes exercícios do programa regular: ${regularExerciseNames.join(", ")}.`]
      : []),
    "Mantenha o mesmo estímulo e nível de dificuldade do programa regular."
  ];

  return generateWorkoutWithAI(
    extraAnswers as import("@/lib/types").QuizAnswers,
    diagnosis,
    exerciseLibrary,
    {
      previousWorkout: extraContext.previousWorkout,
      lastCompletedWorkoutKey: extraContext.recentSessionKeys[0] ?? null,
      excludedExerciseIds: extraContext.excludedExerciseIds,
      userId: extraContext.userId,
      extraInstructions
    }
  );
}
