// Regras do editor de treinos (consultoria e, depois, Programas).
// Só funções puras: não acessa banco nem tela. O editor usa para montar e o
// servidor usa para validar antes de salvar.
//
// Formato salvo em programs.content:
//   { weeks: [{ week, label, sessions: [{ key, title, name, tip, exercises }] }] }
// É o mesmo dos Programas, com campos a mais: name (nome do treino), group
// (id do bloco combinado), type e muscles do exercício.

export type BuilderExerciseType =
  | "compound"
  | "isolation"
  | "functional"
  | "isometric"
  | "cardio"
  | "mobility"
  | "warmup";

export type BuilderExercise = {
  uid: string;
  exercise_id: string;
  /** Nome que o aluno vê. Pode ser diferente do catálogo; o vídeo vem do exercise_id. */
  name: string;
  type: BuilderExerciseType;
  /** O primeiro é o músculo principal. */
  muscles: string[];
  sets: number;
  reps: string;
  rest_sec: number;
  /** Mesmo id = exercícios combinados. null = exercício sozinho. */
  group: string | null;
  /** Drop-set, rest-pause... Só vale para exercício fora de bloco combinado. */
  technique: string | null;
  notes: string;
};

export type BuilderWorkout = {
  uid: string;
  /** Letra: A, B, C... Sempre segue a posição. */
  key: string;
  /** Nome opcional, ex.: "Peito e bíceps". */
  name: string;
  /** Dica do treinador para o treino. */
  tip: string;
  exercises: BuilderExercise[];
};

export type CatalogExercise = {
  id: string;
  name: string;
  type: BuilderExerciseType;
  muscles: string[];
  locations: string[];
  /** musculacao, funcional, calistenia, hiit. Um exercício pode ter mais de um. */
  styles: string[];
  thumbUrl: string | null;
  /** Link do YouTube ou referência do fornecedor (lib/exercise-video.ts). */
  videoUrl: string | null;
};

export type StoredExercise = {
  exercise_id?: string;
  name?: string;
  sets?: number | string;
  reps?: number | string;
  rest_sec?: number | string;
  block?: string;
  group?: string | null;
  type?: string;
  muscles?: string[];
  notes?: string;
};

export type StoredSession = {
  key?: string;
  title?: string;
  name?: string;
  tip?: string;
  exercises?: StoredExercise[];
};

export type BuilderPreset = { id: string; label: string; sets: number; reps: string; rest_sec: number };

export const BUILDER_PRESETS: BuilderPreset[] = [
  { id: "3x10-12", label: "3x 10 a 12 · 60s", sets: 3, reps: "10 a 12", rest_sec: 60 },
  { id: "3x8-10", label: "3x 8 a 10 · 90s", sets: 3, reps: "8 a 10", rest_sec: 90 },
  { id: "3x15", label: "3x 15 · 45s", sets: 3, reps: "15", rest_sec: 45 },
  { id: "4x10-12", label: "4x 10 a 12 · 60s", sets: 4, reps: "10 a 12", rest_sec: 60 },
  { id: "4x12-15", label: "4x 12 a 15 · 60s", sets: 4, reps: "12 a 15", rest_sec: 60 },
  { id: "warmup", label: "1x 15 sem descanso", sets: 1, reps: "15", rest_sec: 0 }
];

export const BUILDER_TECHNIQUES = [
  { value: "drop-set", label: "Drop-set" },
  { value: "rest-pause", label: "Rest-pause" },
  { value: "cluster", label: "Cluster" },
  { value: "tempo_controlado", label: "Tempo controlado" },
  { value: "parciais", label: "Parciais" }
] as const;

export const MAX_WORKOUTS = 7;
export const MAX_EXERCISES_PER_WORKOUT = 30;

const TYPES: BuilderExerciseType[] = [
  "compound",
  "isolation",
  "functional",
  "isometric",
  "cardio",
  "mobility",
  "warmup"
];
const COMBINED_BLOCKS = ["bi-set", "tri-set", "circuit", "superset"];
// Técnicas aceitas ao ler treinos antigos (o seletor mostra só BUILDER_TECHNIQUES).
const TECHNIQUE_BLOCKS = [
  "drop-set",
  "rest-pause",
  "cluster",
  "isometria",
  "tempo_controlado",
  "parciais",
  "pre-exaustao",
  "pos-exaustao"
];

let uidCounter = 0;
export function newUid(prefix = "x"): string {
  uidCounter += 1;
  return `${prefix}${Date.now().toString(36)}${uidCounter.toString(36)}`;
}

export function workoutLetter(index: number): string {
  return String.fromCharCode(65 + index);
}

/** Mobilidade e aquecimento: 1x 15, sem descanso e fora dos combinados. */
export function isPrep(exercise: { type: BuilderExerciseType }): boolean {
  return exercise.type === "mobility" || exercise.type === "warmup";
}

export function toBuilderType(value: unknown): BuilderExerciseType {
  return typeof value === "string" && (TYPES as string[]).includes(value) ? (value as BuilderExerciseType) : "compound";
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function clampSets(value: unknown): number {
  return clampInt(value, 1, 10, 3);
}

export function clampRest(value: unknown): number {
  return clampInt(value, 0, 600, 0);
}

/**
 * Deixa a lista sempre válida:
 * - mobilidade primeiro, depois aquecimento, depois o treino (a mesma ordem
 *   que o app mostra para o aluno);
 * - bloco combinado sempre junto, sem mobilidade/aquecimento;
 * - bloco com 1 exercício só deixa de ser bloco;
 * - todos do bloco com o mesmo número de séries (vale o menor).
 */
export function tidyExercises(exercises: BuilderExercise[]): BuilderExercise[] {
  const cleaned = exercises.map((e) => (isPrep(e) && e.group ? { ...e, group: null } : e));
  const mobility = cleaned.filter((e) => e.type === "mobility");
  const warmup = cleaned.filter((e) => e.type === "warmup");
  const main = cleaned.filter((e) => !isPrep(e));

  const result: BuilderExercise[] = [];
  const done = new Set<string>();
  for (const exercise of main) {
    if (!exercise.group) {
      result.push(exercise);
      continue;
    }
    if (done.has(exercise.group)) continue;
    done.add(exercise.group);
    const members = main.filter((e) => e.group === exercise.group);
    if (members.length === 1) {
      result.push({ ...exercise, group: null });
      continue;
    }
    const sets = Math.min(...members.map((e) => e.sets));
    result.push(...members.map((e) => (e.sets === sets ? e : { ...e, sets })));
  }
  return [...mobility, ...warmup, ...result];
}

/** Letras sempre na ordem das colunas: excluir o B faz o C virar B. */
export function reletter(workouts: BuilderWorkout[]): BuilderWorkout[] {
  return workouts.map((w, index) => (w.key === workoutLetter(index) ? w : { ...w, key: workoutLetter(index) }));
}

export function emptyWorkout(index: number): BuilderWorkout {
  return { uid: newUid("w"), key: workoutLetter(index), name: "", tip: "", exercises: [] };
}

function updateWorkout(
  workouts: BuilderWorkout[],
  workoutUid: string,
  update: (exercises: BuilderExercise[]) => BuilderExercise[]
): BuilderWorkout[] {
  return workouts.map((w) => (w.uid === workoutUid ? { ...w, exercises: tidyExercises(update(w.exercises)) } : w));
}

function updateAll(
  workouts: BuilderWorkout[],
  update: (exercises: BuilderExercise[]) => BuilderExercise[]
): BuilderWorkout[] {
  return workouts.map((w) => ({ ...w, exercises: tidyExercises(update(w.exercises)) }));
}

/** Adiciona vários exercícios do catálogo de uma vez, já com prescrição e pares. */
export function addExercises(
  workouts: BuilderWorkout[],
  workoutUid: string,
  picked: CatalogExercise[],
  options: { preset: BuilderPreset; pairs: boolean }
): BuilderWorkout[] {
  const pairable = picked.filter((e) => !isPrep(e));
  const groups = new Map<string, string>();
  if (options.pairs) {
    for (let i = 0; i + 1 < pairable.length; i += 2) {
      const group = newUid("g");
      groups.set(pairable[i].id, group);
      groups.set(pairable[i + 1].id, group);
    }
  }
  const added: BuilderExercise[] = picked.map((e) => {
    const prep = isPrep(e);
    return {
      uid: newUid("e"),
      exercise_id: e.id,
      name: e.name,
      type: e.type,
      muscles: e.muscles,
      sets: prep ? 1 : options.preset.sets,
      reps: prep ? "15" : e.type === "isometric" ? "30s" : options.preset.reps,
      rest_sec: prep ? 0 : options.preset.rest_sec,
      group: groups.get(e.id) ?? null,
      technique: null,
      notes: ""
    };
  });
  return updateWorkout(workouts, workoutUid, (list) => [...list, ...added].slice(0, MAX_EXERCISES_PER_WORKOUT));
}

/** Troca o exercício e mantém prescrição, posição, bloco e observação. */
export function swapExercise(workouts: BuilderWorkout[], uid: string, next: CatalogExercise): BuilderWorkout[] {
  return updateAll(workouts, (list) =>
    list.map((e) => {
      if (e.uid !== uid) return e;
      const swapped = { ...e, exercise_id: next.id, name: next.name, type: next.type, muscles: next.muscles };
      // Tempo não serve para exercício dinâmico, e vice-versa.
      const wasTimed = /\d\s*(s|seg|min)/i.test(e.reps);
      if (next.type === "isometric" && !wasTimed) return { ...swapped, reps: "30s" };
      if (e.type === "isometric" && next.type !== "isometric" && wasTimed) return { ...swapped, reps: "12" };
      return swapped;
    })
  );
}

/** Muda campos de um exercício. Séries valem para o bloco combinado inteiro. */
export function patchExercise(
  workouts: BuilderWorkout[],
  uid: string,
  patch: Partial<Pick<BuilderExercise, "name" | "sets" | "reps" | "rest_sec" | "technique" | "notes">>
): BuilderWorkout[] {
  return updateAll(workouts, (list) => {
    const target = list.find((e) => e.uid === uid);
    if (!target) return list;
    return list.map((e) => {
      if (e.uid === uid) return { ...e, ...patch };
      if (target.group && e.group === target.group && patch.sets !== undefined) return { ...e, sets: patch.sets };
      return e;
    });
  });
}

export function applyPreset(workouts: BuilderWorkout[], uids: string[], preset: BuilderPreset): BuilderWorkout[] {
  const selected = new Set(uids);
  return updateAll(workouts, (list) => {
    const touched = new Set(list.filter((e) => selected.has(e.uid) && e.group).map((e) => e.group));
    return list.map((e) => {
      if (selected.has(e.uid)) return { ...e, sets: preset.sets, reps: preset.reps, rest_sec: preset.rest_sec };
      if (e.group && touched.has(e.group)) return { ...e, sets: preset.sets };
      return e;
    });
  });
}

/** Mensagem do motivo quando não dá para combinar; null quando dá. */
export function combineError(workouts: BuilderWorkout[], uids: string[]): string | null {
  if (uids.length < 2) return "Selecione 2 ou mais exercícios para combinar.";
  const home = workouts.find((w) => w.exercises.some((e) => uids.includes(e.uid)));
  const selected = home?.exercises.filter((e) => uids.includes(e.uid)) ?? [];
  if (selected.length !== uids.length) return "Só dá para combinar exercícios do mesmo treino.";
  if (selected.some(isPrep)) return "Mobilidade e aquecimento não entram em bloco combinado.";
  return null;
}

export function combineExercises(workouts: BuilderWorkout[], uids: string[]): BuilderWorkout[] {
  if (combineError(workouts, uids)) return workouts;
  const group = newUid("g");
  return updateAll(workouts, (list) => list.map((e) => (uids.includes(e.uid) ? { ...e, group, technique: null } : e)));
}

export function separateExercises(workouts: BuilderWorkout[], uids: string[]): BuilderWorkout[] {
  return updateAll(workouts, (list) => {
    const groups = new Set(list.filter((e) => uids.includes(e.uid) && e.group).map((e) => e.group));
    return list.map((e) => (e.group && groups.has(e.group) ? { ...e, group: null } : e));
  });
}

export function removeExercises(workouts: BuilderWorkout[], uids: string[]): BuilderWorkout[] {
  return updateAll(workouts, (list) => list.filter((e) => !uids.includes(e.uid)));
}

/** Blocos na ordem da tela: cada combinado é um bloco, cada exercício sozinho também. */
export function toBlocks(exercises: BuilderExercise[]): BuilderExercise[][] {
  const blocks: BuilderExercise[][] = [];
  for (const exercise of exercises) {
    const last = blocks[blocks.length - 1];
    if (exercise.group && last?.[0].group === exercise.group) last.push(exercise);
    else blocks.push([exercise]);
  }
  return blocks;
}

/** Sobe/desce: dentro do bloco troca a ordem; na borda, o bloco inteiro anda. */
export function moveExercise(workouts: BuilderWorkout[], uid: string, direction: -1 | 1): BuilderWorkout[] {
  return workouts.map((w) => {
    const index = w.exercises.findIndex((e) => e.uid === uid);
    if (index < 0) return w;
    const current = w.exercises[index];
    const neighbor = w.exercises[index + direction];
    if (!neighbor) return w;
    if (current.group && neighbor.group === current.group) {
      const next = [...w.exercises];
      next[index] = neighbor;
      next[index + direction] = current;
      return { ...w, exercises: tidyExercises(next) };
    }
    const blocks = toBlocks(w.exercises);
    const from = blocks.findIndex((b) => b.some((e) => e.uid === uid));
    const to = from + direction;
    if (to < 0 || to >= blocks.length) return w;
    const next = [...blocks];
    [next[from], next[to]] = [next[to], next[from]];
    return { ...w, exercises: tidyExercises(next.flat()) };
  });
}

/** Arrastar: leva o bloco inteiro para antes de outro exercício, ou para o fim do treino. */
export function dropExercise(
  workouts: BuilderWorkout[],
  uid: string,
  target: { workoutUid: string; beforeUid: string | null }
): BuilderWorkout[] {
  const source = workouts.find((w) => w.exercises.some((e) => e.uid === uid));
  const block = source ? toBlocks(source.exercises).find((b) => b.some((e) => e.uid === uid)) : undefined;
  if (!block || block.some((e) => e.uid === target.beforeUid)) return workouts;
  const moving = new Set(block.map((e) => e.uid));
  return workouts.map((w) => {
    const rest = w.exercises.filter((e) => !moving.has(e.uid));
    if (w.uid !== target.workoutUid) return rest.length === w.exercises.length ? w : { ...w, exercises: tidyExercises(rest) };
    const blocks = toBlocks(rest);
    const at = target.beforeUid ? blocks.findIndex((b) => b.some((e) => e.uid === target.beforeUid)) : -1;
    const next = at < 0 ? [...blocks, block] : [...blocks.slice(0, at), block, ...blocks.slice(at)];
    return { ...w, exercises: tidyExercises(next.flat()) };
  });
}

export function duplicateWorkout(workouts: BuilderWorkout[], workoutUid: string): BuilderWorkout[] {
  const source = workouts.find((w) => w.uid === workoutUid);
  if (!source || workouts.length >= MAX_WORKOUTS) return workouts;
  return reletter([...workouts, { ...cloneWorkout(source), name: source.name }]);
}

export function removeWorkout(workouts: BuilderWorkout[], workoutUid: string): BuilderWorkout[] {
  return reletter(workouts.filter((w) => w.uid !== workoutUid));
}

export function moveWorkout(workouts: BuilderWorkout[], workoutUid: string, direction: -1 | 1): BuilderWorkout[] {
  const from = workouts.findIndex((w) => w.uid === workoutUid);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= workouts.length) return workouts;
  const next = [...workouts];
  [next[from], next[to]] = [next[to], next[from]];
  return reletter(next);
}

/** Cópia com ids novos (treino duplicado não pode dividir bloco com o original). */
export function cloneWorkout(workout: BuilderWorkout): BuilderWorkout {
  const groups = new Map<string, string>();
  return {
    ...workout,
    uid: newUid("w"),
    exercises: workout.exercises.map((e) => {
      if (e.group && !groups.has(e.group)) groups.set(e.group, newUid("g"));
      return { ...e, uid: newUid("e"), group: e.group ? groups.get(e.group) ?? null : null };
    })
  };
}

/** Séries por grupo muscular: músculo principal conta 1, os outros contam 0,5. */
export function muscleVolume(exercises: BuilderExercise[]): { muscle: string; sets: number }[] {
  const totals = new Map<string, number>();
  for (const exercise of exercises) {
    if (exercise.type === "mobility") continue;
    exercise.muscles.forEach((muscle, index) => {
      totals.set(muscle, (totals.get(muscle) ?? 0) + exercise.sets * (index === 0 ? 1 : 0.5));
    });
  }
  return Array.from(totals, ([muscle, sets]) => ({ muscle, sets })).sort((a, b) => b.sets - a.sets);
}

/** Descanso real: dentro do bloco só o último exercício descansa. */
export function effectiveRest(exercises: BuilderExercise[], index: number): number {
  const exercise = exercises[index];
  const next = exercises[index + 1];
  return exercise.group && next?.group === exercise.group ? 0 : exercise.rest_sec;
}

/** Estimativa simples: 40s por série + descansos. */
export function estimateMinutes(exercises: BuilderExercise[]): number {
  const seconds = exercises.reduce((sum, e, i) => sum + e.sets * (40 + effectiveRest(exercises, i)), 0);
  return Math.round(seconds / 60);
}

/**
 * Tipo do bloco no app: 2 = bi-set; 3 do mesmo músculo = tri-set;
 * 3 de músculos diferentes ou 4+ = circuito.
 */
export function combinedBlockType(members: BuilderExercise[]): "bi-set" | "tri-set" | "circuit" {
  if (members.length === 2) return "bi-set";
  const sameMuscle = members.every((e) => e.muscles[0] && e.muscles[0] === members[0].muscles[0]);
  return members.length === 3 && sameMuscle ? "tri-set" : "circuit";
}

export function combinedBlockLabel(members: BuilderExercise[]): string {
  const type = combinedBlockType(members);
  return type === "bi-set" ? "Bi-set" : type === "tri-set" ? "Tri-set" : "Circuito";
}

/** Editor → formato salvo no banco. */
export function toStoredSessions(workouts: BuilderWorkout[]): StoredSession[] {
  return reletter(workouts).map((w) => {
    const exercises = tidyExercises(w.exercises);
    const stored = toBlocks(exercises).flatMap((block) =>
      block.map((e, index) => ({
        exercise_id: e.exercise_id,
        name: e.name.trim(),
        sets: e.sets,
        reps: e.reps.trim(),
        rest_sec: block.length > 1 && index < block.length - 1 ? 0 : e.rest_sec,
        block:
          block.length > 1
            ? combinedBlockType(block)
            : e.type === "mobility"
              ? "mobility"
              : e.type === "warmup"
                ? "warmup"
                : e.technique ?? "normal",
        group: block.length > 1 ? e.group : null,
        type: e.type,
        muscles: e.muscles,
        notes: e.notes.trim()
      }))
    );
    return { key: w.key, title: `Treino ${w.key}`, name: w.name.trim(), tip: w.tip.trim(), exercises: stored };
  });
}

/** Banco → editor. Também lê os Programas antigos, que não tinham id de bloco. */
export function fromStoredSessions(
  sessions: StoredSession[] | undefined,
  catalog?: Map<string, CatalogExercise>
): BuilderWorkout[] {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && typeof s === "object").slice(0, MAX_WORKOUTS) : [];
  return reletter(
    list.map((session, index) => {
      let openGroup: { id: string; block: string; size: number } | null = null;
      const exercises: BuilderExercise[] = [];
      for (const raw of (Array.isArray(session.exercises) ? session.exercises : []).slice(0, MAX_EXERCISES_PER_WORKOUT)) {
        if (!raw || typeof raw !== "object") continue;
        const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 120) : "";
        if (!name) continue;
        const id = typeof raw.exercise_id === "string" ? raw.exercise_id : "";
        const known = catalog?.get(id);
        const block = typeof raw.block === "string" ? raw.block : "normal";
        const type =
          block === "mobility" || block === "warmup" ? block : raw.type ? toBuilderType(raw.type) : known?.type ?? "compound";

        let group: string | null = null;
        if (COMBINED_BLOCKS.includes(block)) {
          if (typeof raw.group === "string" && raw.group) {
            group = raw.group.slice(0, 40);
            openGroup = null;
          } else {
            const limit = block === "tri-set" ? 3 : block === "circuit" ? Number.POSITIVE_INFINITY : 2;
            if (!openGroup || openGroup.block !== block || openGroup.size >= limit) {
              openGroup = { id: newUid("g"), block, size: 0 };
            }
            openGroup.size += 1;
            group = openGroup.id;
          }
        } else {
          openGroup = null;
        }

        const muscles = Array.isArray(raw.muscles)
          ? raw.muscles.filter((m): m is string => typeof m === "string").slice(0, 8)
          : [];
        exercises.push({
          uid: newUid("e"),
          exercise_id: id,
          name,
          type,
          muscles: muscles.length ? muscles : known?.muscles ?? [],
          sets: clampSets(raw.sets),
          reps: String(raw.reps ?? "").trim().slice(0, 40),
          rest_sec: clampRest(raw.rest_sec),
          group,
          technique: TECHNIQUE_BLOCKS.includes(block) ? block : null,
          notes: typeof raw.notes === "string" ? raw.notes.slice(0, 500) : ""
        });
      }

      // Salvo com descanso 0 dentro do bloco: no editor todos mostram o do fim da rodada.
      const withRest = exercises.map((e) => {
        if (!e.group) return e;
        const members = exercises.filter((m) => m.group === e.group);
        return { ...e, rest_sec: members[members.length - 1].rest_sec };
      });

      return {
        uid: newUid("w"),
        key: workoutLetter(index),
        // Programas antigos guardavam o nome no título: "Treino A - Pernas" vira "Pernas".
        name: (typeof session.name === "string"
          ? session.name
          : String(session.title ?? "").replace(/^\s*treino(\s+[a-z])?\s*[-–—:·|]*\s*/i, "")
        ).slice(0, 60),
        tip: typeof session.tip === "string" ? session.tip.slice(0, 500) : "",
        exercises: tidyExercises(withRest)
      };
    })
  );
}

/** Usado pelo servidor: lê o que chegou e devolve só o que é válido. */
export function sanitizeSessions(raw: unknown): StoredSession[] {
  return toStoredSessions(fromStoredSessions(Array.isArray(raw) ? (raw as StoredSession[]) : []));
}

/** O que impede salvar, em português claro; null quando está tudo certo. */
export function storedSessionsProblem(sessions: StoredSession[]): string | null {
  if (sessions.length > MAX_WORKOUTS) return `O limite é de ${MAX_WORKOUTS} treinos.`;
  for (const [index, session] of sessions.entries()) {
    const label = `Treino ${workoutLetter(index)}`;
    const exercises = Array.isArray(session?.exercises) ? session.exercises : [];
    if (exercises.length > MAX_EXERCISES_PER_WORKOUT) return `${label}: o limite é de ${MAX_EXERCISES_PER_WORKOUT} exercícios.`;
    for (const [i, exercise] of exercises.entries()) {
      if (!String(exercise?.name ?? "").trim()) return `${label}: o exercício ${i + 1} está sem nome.`;
      if (!String(exercise?.reps ?? "").trim()) return `${label}: falta a repetição ou o tempo em "${exercise.name}".`;
    }
  }
  return null;
}
