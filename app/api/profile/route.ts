import { computeAgeFromBirthDate, computeEffectiveAge, parseBirthDate } from "@/lib/age";
import { isValidEmail } from "@/lib/auth-errors";
import { normalizeBodyTypeFields } from "@/lib/body-type";
import { stripLegacyQuizFields } from "@/lib/quiz-answers";
import { requireAuthenticatedUser } from "@/lib/server-auth";
import { logError, logInfo, logWarn } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { createSupabaseUserClient } from "@/lib/supabase-user";
import type { BodyType, FocusRegion, Gender, Goal, HomeEquipment, Location, QuizAnswers, TrainingStyle } from "@/lib/types";
import { getUserAnswersByUserId, saveUserAnswers } from "@/lib/user-answers";
import { getUserLevelSummary } from "@/lib/user-level-store";
import { PHASE_LABELS } from "@/lib/user-level";
import { getAllTimeWorkoutCount } from "@/lib/workout-session-store";
import { countWeightIncreases } from "@/lib/exercise-weight-store";
import { FREE_MAX_CYCLE_RENEWALS, getCycleRenewalsUsed } from "@/lib/cycle-renewal";

export const dynamic = "force-dynamic";

const GOAL_OPTIONS: Goal[] = ["lose_weight", "gain_muscle", "body_recomposition", "improve_conditioning"];
const GENDER_OPTIONS: Gender[] = ["male", "female"];
const BODY_TYPE_OPTIONS: BodyType[] = ["endomorph", "mesomorph", "ectomorph"];
const FOCUS_REGION_OPTIONS: FocusRegion[] = ["chest", "back", "legs", "legs_glutes", "arms", "balanced"];
const TRAINING_STYLE_OPTIONS: TrainingStyle[] = ["musculacao", "funcional", "hiit", "calistenia", "personal"];
const LOCATION_OPTIONS: Location[] = ["home", "condo_gym", "gym"];
const EQUIPMENT_OPTIONS: HomeEquipment[] = [
  "halteres",
  "elasticos",
  "fitball",
  "fita_suspensa",
  "caneleira",
  "kettlebell",
  "rolo_abdominal",
  "barra_fixa",
  "barra_anilhas",
  "paralelas",
  "disco_equilibrio",
  "nenhum"
];
const TIME_OPTIONS = [15, 30, 45, 60, 75, 90];

type ProfilePayload = {
  user: {
    id: string;
    name: string;
    email: string;
  };
  answers: {
    goal?: string;
    gender?: string;
    wrist?: string;
    body_type_raw?: string;
    body_type?: string;
    age?: number;
    birth_date?: string;
    weight?: number;
    height?: number;
    profession?: string;
    focusRegion?: string;
    trainingStyle?: string;
    trainingStyles?: string[];
    location?: string;
    locations?: string[];
    days?: number;
    time?: number;
    equipment?: string[];
  };
  memberSince?: string | null;
  excludedExercises: Array<{ exerciseId: string; exerciseName: string }>;
  totalWorkoutsAllTime?: number;
  lastWorkoutGeneratedAt?: string | null;
};

type ProfileUpdateBody = {
  name?: unknown;
  email?: unknown;
  profession?: unknown;
  age?: unknown;
  birth_date?: unknown;
  weight?: unknown;
  height?: unknown;
  goal?: unknown;
  gender?: unknown;
  body_type?: unknown;
  days?: unknown;
  time?: unknown;
  equipment?: unknown;
  focusRegion?: unknown;
  trainingStyle?: unknown;
  trainingStyles?: unknown;
  location?: unknown;
  locations?: unknown;
};

class ProfileValidationError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ProfileValidationError";
    this.status = status;
  }
}

export async function GET(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
    }

    const supabase = createSupabaseUserClient(request);
    if (!supabase) {
      return jsonError("Não foi possível carregar seu perfil.", 500);
    }

    const userId = auth.user.id;

    // Tudo em UMA etapa paralela (antes: usuário → depois o resto, e ainda uma
    // ida ao servidor de Auth só para pegar e-mail e data de cadastro).
    // E-mail vem do token já validado; "membro desde" vem de users.created_at.
    const [{ data: userRow, error: userError }, savedAnswers, { data: excludedExercises }, totalWorkoutsAllTime, levelSummary, totalWeightIncreasesAllTime] =
      await Promise.all([
        supabase.from("users").select("id, name, created_at").eq("id", userId).maybeSingle(),
        getUserAnswersByUserId(supabase, userId),
        supabase
          .from("user_excluded_exercises")
          .select("exercise_id, exercise_name")
          .eq("user_id", userId)
          .order("created_at", { ascending: false }),
        getAllTimeWorkoutCount(supabase, userId),
        getUserLevelSummary(supabase, userId, null).catch(() => null),
        // Números do topo do Perfil ("Cargas aumentadas"). Falha não derruba o perfil.
        countWeightIncreases(supabase, userId).catch(() => 0),
      ]);

    if (userError || !userRow) {
      logWarn("PROFILE", "Profile load denied", { user_id: userId, reason: "missing_user_row" });
      return jsonError("Não foi possível carregar seu perfil.", 404);
    }

    // lastRegeneratedAt é salvo nos answers somente quando o usuário
    // regenera pelo perfil — treino inicial do quiz não conta.
    const lastRegeneratedAt = (savedAnswers as Record<string, unknown> | null)?.lastRegeneratedAt;

    return jsonSuccess({
      ...buildProfilePayload(
        {
          id: userRow.id,
          name: userRow.name,
          email: auth.user.email ?? ""
        },
        savedAnswers,
        (excludedExercises ?? []).map((row) => ({
          exerciseId: row.exercise_id,
          exerciseName: row.exercise_name
        })),
        (userRow as { created_at?: string | null }).created_at ?? null
      ),
      totalWorkoutsAllTime,
      totalWeightIncreasesAllTime,
      lastWorkoutGeneratedAt: typeof lastRegeneratedAt === "string" ? lastRegeneratedAt : null,
      // Nível XP do usuário — substitui o badge derivado do objetivo
      currentPhase: levelSummary?.currentPhase ?? null,
      phaseLabel: levelSummary ? PHASE_LABELS[levelSummary.currentPhase] : null,
      xpPoints: levelSummary?.xpPoints ?? null,
      // Card do plano grátis no Perfil: programas com evolução usados (1 no
      // cadastro + renovações), limitado ao máximo do free.
      freeProgramsUsed: Math.min(FREE_MAX_CYCLE_RENEWALS + 1, 1 + getCycleRenewalsUsed(savedAnswers)),
      freeProgramsLimit: FREE_MAX_CYCLE_RENEWALS + 1,
    });
  } catch {
    return jsonError("Não foi possível carregar seu perfil.", 500);
  }
}

export async function PATCH(request: Request) {
  try {
    const auth = await requireAuthenticatedUser(request);
    if (auth.response || !auth.user) {
      return auth.response ?? jsonError("Sua sessão expirou. Faça login novamente.", 401);
    }

    const supabase = createSupabaseUserClient(request);
    if (!supabase) {
      return jsonError("Não foi possível salvar seus dados no momento.", 500);
    }

    const body = (await request.json().catch(() => null)) as ProfileUpdateBody | null;
    if (!body) {
      throw new ProfileValidationError("Não foi possível salvar seus dados no momento.");
    }

    const userId = auth.user.id;
    const { data: userRow, error: userError } = await supabase.from("users").select("id, name").eq("id", userId).maybeSingle();

    if (userError || !userRow) {
      logWarn("PROFILE", "Profile save denied", { user_id: userId, reason: "missing_user_row" });
      return jsonError("Não foi possível salvar seus dados no momento.", 404);
    }

    const currentAnswers = await getUserAnswersByUserId(supabase, userId);
    if (!currentAnswers) {
      logWarn("PROFILE", "Profile save denied", { user_id: userId, reason: "missing_answers" });
      return jsonError("Não foi possível carregar seus dados no momento.", 404);
    }

    const { data: currentAuthUser } = await supabase.auth.getUser();
    const currentEmail = currentAuthUser.user?.email ?? auth.user.email ?? "";
    const normalizedCurrentAnswers = normalizeExistingAnswers(currentAnswers);
    const nextEmail = parseEmail(body.email, currentEmail);
    const nextName = parseRequiredText(body.name, "Informe seu nome.");
    const nextGoal = parseEnumValue(body.goal, GOAL_OPTIONS, "Selecione um objetivo válido.");
    const nextGender = parseEnumValue(body.gender, GENDER_OPTIONS, "Selecione um gênero válido.");
    const nextBodyType = parseEnumValue(body.body_type, BODY_TYPE_OPTIONS, "Selecione um biotipo válido.");
    // Data de nascimento (opcional). Quando informada, a idade é derivada dela.
    // Sem data de nascimento, mantemos a idade base já salva (ela "envelhece"
    // sozinha na exibição, a partir da data de cadastro).
    const nextBirthDate = parseBirthDate(body.birth_date);
    const hasBirthDateInput = typeof body.birth_date === "string" && body.birth_date.trim() !== "";
    if (hasBirthDateInput && !nextBirthDate) {
      throw new ProfileValidationError("Informe uma data de nascimento válida.");
    }
    const baselineAge = typeof normalizedCurrentAnswers.age === "number" ? normalizedCurrentAnswers.age : undefined;
    const nextAge = nextBirthDate ? computeAgeFromBirthDate(nextBirthDate) ?? baselineAge : baselineAge;
    const nextWeight = parseNumber(body.weight, 30, 200, "Informe um peso válido.");
    const nextHeight = parseNumber(body.height, 140, 210, "Informe uma altura válida.");
    const nextDays = parseNumber(body.days, 1, 7, "Informe uma frequência válida.");
    const nextTime = parseTime(body.time);
    const nextProfession = parseText(body.profession);
    const nextEquipment = parseEquipment(body.equipment);
    const nextFocusRegion = parseOptionalEnumValue(body.focusRegion, FOCUS_REGION_OPTIONS) ?? "balanced";
    const nextTrainingStyle = parseOptionalEnumValue(body.trainingStyle, TRAINING_STYLE_OPTIONS) ?? "personal";
    const nextLocation = parseOptionalEnumValue(body.location, LOCATION_OPTIONS) ?? "home";
    // Conjunto de locais marcados (premium pode ter >1). Só valores válidos, sem
    // duplicar, e sempre inclui o local ativo. Vazio → [local ativo].
    const parsedLocations = Array.isArray(body.locations)
      ? Array.from(
          new Set(
            body.locations.filter(
              (loc): loc is Location => typeof loc === "string" && LOCATION_OPTIONS.includes(loc as Location)
            )
          )
        )
      : [];
    const nextLocations = parsedLocations.length
      ? Array.from(new Set<Location>([...parsedLocations, nextLocation as Location]))
      : [nextLocation as Location];
    // Conjunto multi-estilo (premium): só estilos concretos e válidos, sem duplicar.
    const nextTrainingStyles = Array.isArray(body.trainingStyles)
      ? Array.from(
          new Set(
            body.trainingStyles.filter(
              (style): style is TrainingStyle =>
                typeof style === "string" && style !== "personal" && TRAINING_STYLE_OPTIONS.includes(style as TrainingStyle)
            )
          )
        )
      : [];
    const bodyTypeFields = normalizeBodyTypeFields({ body_type: nextBodyType });

    if (nextEmail !== currentEmail) {
      const adminSupabase = createSupabaseAdminClient();
      if (!adminSupabase) {
        return jsonError("Não foi possível salvar seus dados no momento.", 500);
      }

      const { error: emailUpdateError } = await adminSupabase.auth.admin.updateUserById(userId, {
        email: nextEmail,
        email_confirm: true
      });

      if (emailUpdateError) {
        logWarn("PROFILE", "Email update failed", { user_id: userId });
        throw new ProfileValidationError(normalizeEmailUpdateError(emailUpdateError.message));
      }
    }

    const nextAnswers = normalizeBodyTypeFields({
      ...normalizedCurrentAnswers,
      goal: nextGoal,
      gender: nextGender,
      age: nextAge,
      birth_date: nextBirthDate ?? undefined,
      weight: nextWeight,
      height: nextHeight,
      profession: nextProfession,
      days: nextDays,
      time: nextTime,
      equipment: nextEquipment,
      focusRegion: nextFocusRegion,
      trainingStyle: nextTrainingStyle,
      trainingStyles: nextTrainingStyles,
      location: nextLocation,
      locations: nextLocations,
      wrist: bodyTypeFields.wrist,
      body_type_raw: bodyTypeFields.body_type_raw,
      body_type: bodyTypeFields.body_type
    }) as QuizAnswers;

    logInfo("PROFILE", "Body type normalized", {
      user_id: userId,
      body_type_raw: nextAnswers.body_type_raw,
      body_type: nextAnswers.body_type
    });

    const { data: updatedUser, error: updateUserError } = await supabase
      .from("users")
      .update({ name: nextName })
      .eq("id", userId)
      .select("id, name")
      .single();

    if (updateUserError || !updatedUser) {
      logError("PROFILE", "User row update failed", { user_id: userId });
      return jsonError("Não foi possível salvar seus dados no momento.", 500);
    }

    const answersResult = await saveUserAnswers(supabase, userId, nextAnswers);
    if (answersResult.error) {
      logError("PROFILE", "User answers update failed", { user_id: userId });
      return jsonError("Não foi possível salvar seus dados no momento.", 500);
    }

    logInfo("PROFILE", "Profile updated", { user_id: userId });

    return jsonSuccess(
      buildProfilePayload(
        {
          id: updatedUser.id,
          name: updatedUser.name,
          email: nextEmail
        },
        nextAnswers,
        [],
        currentAuthUser.user?.created_at ?? null
      )
    );
  } catch (error) {
    if (error instanceof ProfileValidationError) {
      return jsonError(error.message, error.status);
    }

    return jsonError("Não foi possível salvar seus dados no momento.", 500);
  }
}

function buildProfilePayload(
  user: { id: string; name: string; email: string },
  answers: Partial<QuizAnswers> | null,
  excludedExercises: Array<{ exerciseId: string; exerciseName: string }> = [],
  memberSince: string | null = null
): ProfilePayload {
  const normalizedAnswers = normalizeExistingAnswers(answers);

  // Idade exibida: derivada da data de nascimento, ou a idade base "envelhecida"
  // pela data de cadastro quando não há data de nascimento.
  const effectiveAge = computeEffectiveAge({
    birthDate: normalizedAnswers.birth_date,
    storedAge: typeof normalizedAnswers.age === "number" ? normalizedAnswers.age : null,
    createdAt: memberSince
  });

  return {
    user,
    memberSince,
    answers: {
      goal: normalizedAnswers.goal,
      gender: normalizedAnswers.gender,
      wrist: normalizedAnswers.wrist,
      body_type_raw: normalizedAnswers.body_type_raw,
      body_type: normalizedAnswers.body_type,
      age: effectiveAge ?? normalizedAnswers.age,
      birth_date: normalizedAnswers.birth_date,
      weight: normalizedAnswers.weight,
      height: normalizedAnswers.height,
      profession: normalizedAnswers.profession,
      focusRegion: normalizedAnswers.focusRegion ?? "balanced",
      trainingStyle: normalizedAnswers.trainingStyle ?? "personal",
      trainingStyles: Array.isArray(normalizedAnswers.trainingStyles) ? normalizedAnswers.trainingStyles : [],
      location: normalizedAnswers.location ?? "home",
      locations: Array.isArray((normalizedAnswers as { locations?: unknown }).locations)
        ? ((normalizedAnswers as { locations?: string[] }).locations as string[])
        : [normalizedAnswers.location ?? "home"],
      days: normalizedAnswers.days,
      time: normalizedAnswers.time,
      equipment: Array.isArray(normalizedAnswers.equipment) ? normalizedAnswers.equipment : []
    },
    excludedExercises
  };
}

function normalizeExistingAnswers(answers: Partial<QuizAnswers> | null | undefined) {
  const sanitizedAnswers = stripLegacyQuizFields(answers as Record<string, unknown> | null | undefined);
  if (!sanitizedAnswers) {
    return {} as Partial<QuizAnswers>;
  }

  const hasBodyTypeValue = Boolean(sanitizedAnswers.body_type || sanitizedAnswers.body_type_raw || sanitizedAnswers.wrist);
  return hasBodyTypeValue ? normalizeBodyTypeFields(sanitizedAnswers) : sanitizedAnswers;
}

function parseRequiredText(value: unknown, fallbackMessage: string) {
  const text = parseText(value);

  if (!text) {
    throw new ProfileValidationError(fallbackMessage);
  }

  return text;
}

function parseText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function parseEmail(value: unknown, currentEmail: string) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : currentEmail.trim().toLowerCase();

  if (!normalized || !isValidEmail(normalized)) {
    throw new ProfileValidationError("Informe um e-mail válido.");
  }

  return normalized;
}

function parseNumber(value: unknown, min: number, max: number, message: string) {
  const parsed = typeof value === "number" ? value : Number(value);

  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new ProfileValidationError(message);
  }

  return Math.round(parsed);
}

function parseTime(value: unknown) {
  const parsed = parseNumber(value, 15, 90, "Informe um tempo válido.");

  if (!TIME_OPTIONS.includes(parsed)) {
    throw new ProfileValidationError("Selecione um tempo de treino válido.");
  }

  return parsed;
}

function parseEnumValue<T extends string>(value: unknown, options: readonly T[], message: string) {
  const normalized = typeof value === "string" ? value.trim() : "";

  if (!options.includes(normalized as T)) {
    throw new ProfileValidationError(message);
  }

  return normalized as T;
}

function parseOptionalEnumValue<T extends string>(value: unknown, options: readonly T[]) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return options.includes(normalized as T) ? (normalized as T) : null;
}

function parseEquipment(value: unknown) {
  if (!Array.isArray(value)) {
    throw new ProfileValidationError("Selecione seus equipamentos.");
  }

  const normalized = Array.from(
    new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item): item is HomeEquipment => EQUIPMENT_OPTIONS.includes(item as HomeEquipment))
    )
  );

  if (!normalized.length) {
    return ["nenhum"] as HomeEquipment[];
  }

  if (normalized.includes("nenhum")) {
    return ["nenhum"] as HomeEquipment[];
  }

  return normalized as HomeEquipment[];
}

function normalizeEmailUpdateError(message?: string) {
  const normalized = message?.toLowerCase() ?? "";

  if (normalized.includes("already") || normalized.includes("registered")) {
    return "Este e-mail já está em uso.";
  }

  if (normalized.includes("invalid")) {
    return "Não foi possível atualizar o e-mail informado.";
  }

  return "Não foi possível atualizar seu e-mail no momento.";
}
