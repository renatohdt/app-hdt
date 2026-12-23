import {
  getExerciseLocations,
  getExerciseMuscleGroups,
  getExerciseTrainingStyles,
  normalizeStoredExerciseType
} from "@/lib/exercise-library";
import { parseProviderVideoRef, resolveExerciseVideoUrl } from "@/lib/exercise-video";
import type { ExerciseRecord } from "@/lib/types";
import { resolveVideoPoster } from "@/lib/video-embed";
import { toBuilderType, type CatalogExercise } from "@/lib/workout-builder";

/** Exercício do catálogo (/api/admin/exercises) no formato do editor de treinos. */
export function toCatalogExercise(exercise: ExerciseRecord): CatalogExercise {
  const videoUrl = resolveExerciseVideoUrl(exercise);
  return {
    id: exercise.id,
    name: exercise.name,
    type: toBuilderType(normalizeStoredExerciseType(exercise.type ?? exercise.metadata?.type)),
    muscles: getExerciseMuscleGroups(exercise),
    locations: getExerciseLocations(exercise),
    styles: getExerciseTrainingStyles(exercise),
    thumbUrl: parseProviderVideoRef(videoUrl)?.thumbUrl ?? resolveVideoPoster(videoUrl),
    videoUrl
  };
}
