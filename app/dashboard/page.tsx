"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { AppSessionTracker } from "@/components/app-session-tracker";
import { DashboardHomeScreen } from "@/components/dashboard-home-screen";
import { CoachingEndedScreen } from "@/components/coaching-student";
import { DashboardLoadingScreen, AppWorkoutUnavailableScreen } from "@/components/app-workout-states";
import { useWorkoutAppState } from "@/components/use-workout-app-state";

export default function DashboardPage() {
  return (
    <Suspense fallback={<DashboardLoadingScreen />}>
      <DashboardContent />
    </Suspense>
  );
}

function DashboardContent() {
  const searchParams = useSearchParams();
  const {
    loading,
    error,
    noWorkout,
    currentUserId,
    generatingWorkout,
    changingWeek,
    data,
    coachingEnded,
    handleGenerateWorkoutNow,
    changeProgramWeek,
    reloadWorkout
  } = useWorkoutAppState({
    searchUserId: searchParams.get("userId")
  });

  if (loading) {
    return <DashboardLoadingScreen />;
  }

  // Consultoria acabou e a pessoa nunca criou treino no app: pergunta como seguir.
  if (!error && noWorkout && coachingEnded) {
    return <CoachingEndedScreen name={coachingEnded.name} />;
  }

  if (error || noWorkout || !data) {
    return (
      <>
        {currentUserId ? <AppSessionTracker userId={currentUserId} source="dashboard" /> : null}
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
      <AppSessionTracker userId={currentUserId} source="dashboard" />
      <DashboardHomeScreen
        data={data}
        onChangeProgramWeek={changeProgramWeek}
        changingWeek={changingWeek}
        onReloadWorkout={reloadWorkout}
      />
    </>
  );
}
