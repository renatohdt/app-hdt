// Agrupa exercícios consecutivos do mesmo bloco combinado (bi-set, tri-set...)
// para a tela exibi-los "juntos". Usado pelos Treinos A/B/C e pelo Treino Extra,
// para os dois seguirem exatamente a mesma regra.
import type { TrainingExerciseRow } from "@/lib/app-workout";

export type ExerciseGroupItem<Row extends TrainingExerciseRow = TrainingExerciseRow> = {
  exercise: Row;
  index: number;
};

export function groupExerciseRows<Row extends TrainingExerciseRow>(
  rows: Row[],
  // Opcional: impede juntar exercícios de seções diferentes (Treino Extra pode ter mais de uma).
  sameSection?: (a: Row, b: Row) => boolean
): ExerciseGroupItem<Row>[][] {
  const groups: ExerciseGroupItem<Row>[][] = [];
  rows.forEach((exercise, index) => {
    const isCombinable =
      Boolean(exercise.blockId) &&
      !exercise.isMobility &&
      exercise.blockType !== "normal" &&
      exercise.blockType !== "warmup";
    const last = groups[groups.length - 1];
    const lastItem = last?.[last.length - 1];
    if (
      isCombinable &&
      lastItem &&
      lastItem.exercise.blockId === exercise.blockId &&
      (!sameSection || sameSection(lastItem.exercise, exercise))
    ) {
      last.push({ exercise, index });
    } else {
      groups.push([{ exercise, index }]);
    }
  });
  return groups;
}
