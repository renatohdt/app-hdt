"use client";

import { AppSessionTracker } from "@/components/app-session-tracker";
import { TrainingScreen } from "@/components/training-screen";
import { CoachingEndedScreen } from "@/components/coaching-student";
import { TreinoLoadingScreen, AppWorkoutUnavailableScreen } from "@/components/app-workout-states";
import { useWorkoutAppState } from "@/components/use-workout-app-state";

export default function TreinoPage() {
  const { loading, error, noWorkout, currentUserId, generatingWorkout, data, coachingEnded, handleGenerateWorkoutNow, reloadWorkout, applyWorkoutUpdate } =
    useWorkoutAppState();

  if (loading) {
    return <TreinoLoadingScreen />;
  }

  // Consultoria acabou e a pessoa nunca criou treino no app: pergunta como seguir.
  if (!error && noWorkout && coachingEnded) {
    return <CoachingEndedScreen name={coachingEnded.name} />;
  }

  if (error || noWorkout || !data) {
    return (
      <>
        {currentUserId ? <AppSessionTracker userId={currentUserId} source="training" /> : null}
        <AppWorkoutUnavailableScreen
          error={error}
          generatingWorkout={generatingWorkout}
          onGenerateWorkoutNow={handleGenerateWorkoutNow}
          autoRedirect={noWorkout}
        />
      </>
    );
  }

  return (
    <>
      <AppSessionTracker userId={currentUserId} source="training" />
      <TrainingScreen data={data} reloadWorkout={reloadWorkout} applyWorkoutUpdate={applyWorkoutUpdate} />
    </>
  );
}
