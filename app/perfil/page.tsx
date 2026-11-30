"use client";

import clsx from "clsx";
import { BarChart3, Bell, ChevronRight, CreditCard, Crown, Dumbbell, Lock, MessageSquare, Shield, Sparkles, Target, UserRound, Weight, X } from "lucide-react";
import Link from "next/link";
import { Dispatch, InputHTMLAttributes, ReactNode, SetStateAction, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AppSessionTracker } from "@/components/app-session-tracker";
import { AppShell } from "@/components/app-shell";
import { avatarSrc } from "@/lib/avatar";
import dynamic from "next/dynamic";
import type { ComponentProps } from "react";
import { computeAgeFromBirthDate } from "@/lib/age";
import { UpsellModal } from "@/components/upsell-modal";
import { useSubscription } from "@/components/use-subscription";
import { getPlanLabel, SubscriptionCard, type FreePlanUsage } from "@/components/subscription-card";
import { ReferralCard } from "@/components/referral-card";
import { RateAppCard } from "@/components/rate-app-card";
import { CommunityCard } from "@/components/community-card";
import { DownloadAppCard } from "@/components/download-app-card";
import { invalidateWorkoutCache } from "@/components/use-workout-app-state";
import { readProfileCache, writeProfileCache } from "@/lib/profile-cache";
import { Button, Card } from "@/components/ui";
import { parseJsonResponse } from "@/lib/api";
import { isValidEmail } from "@/lib/auth-errors";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { useIsNativeApp } from "@/lib/is-native-app";
import { formatBodyTypeLabel } from "@/lib/body-type";
import { signOutAndRedirect } from "@/lib/client-signout";
import { RegenerateProgramFlow } from "@/components/regenerate-program-flow";
import { LevelReassessment } from "@/components/level-reassessment";
import { AchievementsModal } from "@/components/achievements-modal";
import { PHASE_COLORS } from "@/components/level-badge";
import { readCachedWorkoutData } from "@/components/use-workout-app-state";
import { getAllAchievementsUnified } from "@/lib/achievements";
import type { AppWorkoutData } from "@/lib/app-workout";
import type { UserPhase } from "@/lib/user-level";
import { isSupabaseConfigured, supabase } from "@/lib/supabase";

// Painel de medidas usa gráficos (Recharts): carrega em pedaço separado.
const BodyMeasurementsPanel = dynamic<ComponentProps<typeof import("@/components/body-measurements-panel").BodyMeasurementsPanel>>(
  () => import("@/components/body-measurements-panel").then((m) => ({ default: m.BodyMeasurementsPanel })),
  { ssr: false }
);

type ProfilePayload = {
  user: { id: string; name: string; email: string };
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
  excludedExercises?: Array<{ exerciseId: string; exerciseName: string }>;
  totalWorkoutsAllTime?: number;
  totalWeightIncreasesAllTime?: number;
  lastWorkoutGeneratedAt?: string | null;
  currentPhase?: string | null;
  phaseLabel?: string | null;
  xpPoints?: number | null;
  freeProgramsUsed?: number;
  freeProgramsLimit?: number;
};

type ProfileFormState = {
  name: string;
  email: string;
  profession: string;
  age: string;
  birthDate: string;
  weight: string;
  height: string;
  goal: string;
  gender: string;
  body_type: string;
  days: string;
  time: string;
  location: string;
  locations: string[];
  equipment: string[];
  focusRegion: string;
  trainingStyle: string;
  trainingStyles: string[];
};

type FeedbackState = {
  tone: "success" | "error" | "info";
  text: string;
};

const GOAL_OPTIONS = [
  { value: "lose_weight", label: "Emagrecimento" },
  { value: "gain_muscle", label: "Hipertrofia" },
  { value: "body_recomposition", label: "Definição" },
  { value: "improve_conditioning", label: "Condicionamento" }
];

const GENDER_OPTIONS = [
  { value: "male", label: "Masculino" },
  { value: "female", label: "Feminino" }
];

const BODY_TYPE_OPTIONS = [
  { value: "endomorph", label: "Endomorfo" },
  { value: "mesomorph", label: "Mesomorfo" },
  { value: "ectomorph", label: "Ectomorfo" }
];

const DAYS_OPTIONS = Array.from({ length: 7 }, (_, index) => {
  const value = String(index + 1);
  return {
    value,
    label: `${value} ${index === 0 ? "dia" : "dias"} por semana`
  };
});

const TIME_OPTIONS = [15, 30, 45, 60, 75, 90].map((value) => ({
  value: String(value),
  label: `${value} min`
}));

const FOCUS_REGION_OPTIONS = [
  { value: "balanced", label: "Todos / Equilibrado" },
  { value: "chest", label: "Peito" },
  { value: "back", label: "Dorsais" },
  { value: "legs", label: "Pernas" },
  { value: "legs_glutes", label: "Pernas e Glúteo" },
  { value: "arms", label: "Braços" }
];

const TRAINING_STYLE_OPTIONS = [
  { value: "personal", label: "Personal Escolhe" },
  { value: "musculacao", label: "Musculação" },
  { value: "funcional", label: "Funcional" },
  { value: "hiit", label: "HIIT" },
  { value: "calistenia", label: "Calistenia" }
];

const EQUIPMENT_OPTIONS = [
  { value: "halteres", label: "Halteres" },
  { value: "elasticos", label: "Elasticos" },
  { value: "fitball", label: "Fitball" },
  { value: "fita_suspensa", label: "Fita suspensa" },
  { value: "caneleira", label: "Caneleira" },
  { value: "kettlebell", label: "Kettlebell" },
  { value: "rolo_abdominal", label: "Rolo Abdominal" },
  { value: "barra_fixa", label: "Barra Fixa" },
  { value: "barra_anilhas", label: "Barra e Anilhas" },
  { value: "paralelas", label: "Paralelas" },
  { value: "disco_equilibrio", label: "Meia Bola" },
  { value: "nenhum", label: "Nenhum" }
];

const LOCATION_OPTIONS = [
  { value: "gym", label: "Na academia" },
  { value: "home", label: "Em casa" },
  { value: "condo_gym", label: "Na academia do condomínio" }
];

const EMPTY_FORM_STATE: ProfileFormState = {
  name: "",
  email: "",
  profession: "",
  age: "",
  birthDate: "",
  weight: "",
  height: "",
  goal: GOAL_OPTIONS[0]?.value ?? "",
  gender: GENDER_OPTIONS[0]?.value ?? "",
  body_type: BODY_TYPE_OPTIONS[0]?.value ?? "",
  days: "3",
  time: "45",
  location: "home",
  locations: ["home"],
  equipment: ["nenhum"],
  focusRegion: "balanced",
  trainingStyle: "personal",
  trainingStyles: []
};

type EditingSection = "personal" | "physical" | "training";

export default function PerfilPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [showWorkoutUpsell, setShowWorkoutUpsell] = useState(false);
  const { subscription, loading: subscriptionLoading } = useSubscription();
  const isNative = useIsNativeApp();
  const [isEditing, setIsEditing] = useState(false);
  // Espelho de isEditing para o carregamento em segundo plano não apagar o que
  // a pessoa já começou a digitar.
  const isEditingRef = useRef(false);
  useEffect(() => {
    isEditingRef.current = isEditing;
  }, [isEditing]);
  const [editingSection, setEditingSection] = useState<EditingSection | null>(null);
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [pushSubscription, setPushSubscription] = useState<PushSubscription | null>(null);

  // Detecta o estado real das notificações ao montar (web push OU push nativo).
  useEffect(() => {
    if (typeof window === "undefined") return;

    // App nativo: reflete a permissão do sistema (a menos que o usuário tenha desligado).
    if (isNative) {
      const fm = getFirebaseMessagingBridge();
      const optedOut = window.localStorage.getItem(NATIVE_PUSH_OPTOUT_KEY) === "1";
      if (!fm?.checkPermissions) {
        setNotificationsEnabled(false);
        return;
      }
      fm.checkPermissions()
        .then((perm) => setNotificationsEnabled(perm?.receive === "granted" && !optedOut))
        .catch(() => setNotificationsEnabled(false));
      return;
    }

    // Navegador: reflete a subscription do service worker (web push).
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    navigator.serviceWorker.ready.then((reg) => reg.pushManager.getSubscription()).then((sub) => {
      setPushSubscription(sub);
      setNotificationsEnabled(Boolean(sub));
    }).catch(() => {});
  }, [isNative]);
  const [isSaving, setIsSaving] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [showPremiumStyleModal, setShowPremiumStyleModal] = useState(false);
  // Depois de salvar Dados de Treino com mudanças: pergunta se quer um programa novo.
  const [showRegeneratePrompt, setShowRegeneratePrompt] = useState(false);
  // Questionário "Rever meu nível" (Dados de Treino).
  const [showLevelReassess, setShowLevelReassess] = useState(false);
  const [isManagingSubscription, setIsManagingSubscription] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);
  const [payload, setPayload] = useState<ProfilePayload | null>(null);
  const [form, setForm] = useState<ProfileFormState>(EMPTY_FORM_STATE);
  const [excludedExercises, setExcludedExercises] = useState<Array<{ exerciseId: string; exerciseName: string }>>([]);
  const [removingExerciseId, setRemovingExerciseId] = useState<string | null>(null);

  // Atalho vindo do "Treino concluído" (/perfil?editar=treino, convite de rever
  // nível): abre direto em Dados de Treino, onde fica o campo Nível.
  const openedFromLinkRef = useRef(false);
  useEffect(() => {
    if (!payload || openedFromLinkRef.current) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("editar") !== "treino") return;
    openedFromLinkRef.current = true;
    window.history.replaceState(null, "", "/perfil");
    openSection("training");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload]);

  // Conquistas: vêm do treino já salvo no aparelho (dashboard). Se não houver
  // cópia salva, o card de conquistas simplesmente não aparece.
  const [cachedWorkoutData, setCachedWorkoutData] = useState<AppWorkoutData | null>(null);
  const [showAchievements, setShowAchievements] = useState(false);
  // Premium: detalhes da assinatura (gerenciar/cancelar) ficam recolhidos.
  const [showSubscriptionDetails, setShowSubscriptionDetails] = useState(false);
  const profileUserId = payload?.user.id;
  useEffect(() => {
    if (!profileUserId) return;
    setCachedWorkoutData(readCachedWorkoutData(profileUserId));
  }, [profileUserId]);

  // Link do e-mail "Trocar meu cartão" (/perfil?cartao=1): no navegador, abre o
  // portal do Stripe sozinho para quem assina pelo Stripe.
  const openedCardLinkRef = useRef(false);
  useEffect(() => {
    if (!payload || subscriptionLoading || openedCardLinkRef.current) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("cartao") !== "1") return;
    openedCardLinkRef.current = true;
    window.history.replaceState(null, "", "/perfil");
    if (!isNative && subscription?.isPremium && subscription.source === "stripe") {
      void handleManageSubscription();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload, subscriptionLoading]);

  // ── Seletor unificado de estilo de treino ───────────────────────────────
  // 1 estilo (ou "Personal Escolhe") é grátis; 2+ estilos é Premium.
  const isPremiumUser = Boolean(subscription?.isPremium);
  const selectedStyles: string[] =
    form.trainingStyles.length >= 2
      ? form.trainingStyles
      : [form.trainingStyle && form.trainingStyle !== "personal" ? form.trainingStyle : "personal"];

  const applyStyleSelection = (next: string[]) => {
    const concrete = next.filter((style) => style !== "personal");
    if (concrete.length >= 2) {
      setForm((current) => ({ ...current, trainingStyle: concrete[0], trainingStyles: concrete }));
    } else if (concrete.length === 1) {
      setForm((current) => ({ ...current, trainingStyle: concrete[0], trainingStyles: [] }));
    } else {
      setForm((current) => ({ ...current, trainingStyle: "personal", trainingStyles: [] }));
    }
  };

  const toggleTrainingStyle = (value: string) => {
    if (value === "personal") {
      applyStyleSelection(["personal"]);
      return;
    }
    const concrete = selectedStyles.filter((style) => style !== "personal");
    if (concrete.includes(value)) {
      applyStyleSelection(concrete.filter((style) => style !== value));
      return;
    }
    // Tentar adicionar um 2º estilo sem ser Premium → abre upsell
    if (concrete.length >= 1 && !isPremiumUser) {
      setShowPremiumStyleModal(true);
      return;
    }
    applyStyleSelection([...concrete, value]);
  };

  useEffect(() => {
    let active = true;

    async function run() {
      if (isSigningOut) {
        return;
      }

      if (!isSupabaseConfigured() || !supabase) {
        if (active) {
          setError("Configuração do Supabase indisponível.");
          setLoading(false);
        }
        return;
      }

      let showedCached = false;

      try {
        // Sessão salva no aparelho (sem ida à rede). O servidor valida o token
        // em /api/profile e responde 401 se ele não valer mais.
        const {
          data: { session }
        } = await supabase.auth.getSession();
        const user = session?.user;

        if (!user?.id) {
          // Veio do e-mail "Trocar meu cartão" sem estar logado no navegador:
          // passa pelo login e volta para cá (o login aceita ?next=).
          if (new URLSearchParams(window.location.search).get("cartao") === "1") {
            router.replace(`/login?next=${encodeURIComponent("/perfil?cartao=1")}`);
            return;
          }
          router.replace("/");
          return;
        }

        // Mostra na hora a última versão salva e atualiza logo em seguida.
        const cached = readProfileCache<ProfilePayload>(user.id);
        if (cached && active) {
          setPayload(cached);
          setForm(buildFormState(cached));
          setExcludedExercises(cached.excludedExercises ?? []);
          setLoading(false);
          showedCached = true;
        }

        const response = await fetchWithAuth("/api/profile");
        if (response.status === 401) {
          router.replace("/");
          return;
        }

        if (!response.ok) {
          const result = await parseJsonResponse<{ success: false; error?: string }>(response);
          throw new Error(result.error ?? "Não foi possível carregar seu perfil.");
        }

        const result = await parseJsonResponse<{ success: true; data: ProfilePayload }>(response);

        writeProfileCache(user.id, result.data);

        if (active && !isEditingRef.current) {
          setPayload(result.data);
          setForm(buildFormState(result.data));
          setExcludedExercises(result.data.excludedExercises ?? []);
          setFeedback(null);
        }
      } catch (requestError) {
        // Já tem perfil na tela: falha do refresh em segundo plano é silenciosa.
        if (active && !showedCached) {
          setError(requestError instanceof Error ? requestError.message : "Não foi possível carregar seu perfil.");
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    void run();

    return () => {
      active = false;
    };
  }, [isSigningOut, router]);

  async function handleLogout() {
    if (isSigningOut) {
      return;
    }

    setIsSigningOut(true);
    setError(null);
    setFeedback(null);
    setIsEditing(false);

    await signOutAndRedirect({
      supabaseClient: supabase,
      redirectTo: "/login",
      onBeforeRedirect: () => {
        setPayload(null);
      },
      onError: (signOutError) => {
        console.error("PROFILE SIGN OUT ERROR:", signOutError);
      }
    });
  }

  function handleCancel() {
    if (!payload) {
      return;
    }

    setForm(buildFormState(payload));
    setFeedback(null);
    setIsEditing(false);
    setEditingSection(null);
  }

  async function handleSave() {
    if (!payload || isSaving) {
      return;
    }

    if (!form.name.trim()) {
      setFeedback({ tone: "error", text: "Informe seu nome para salvar o perfil." });
      return;
    }

    if (!isValidEmail(form.email)) {
      setFeedback({ tone: "error", text: "Informe um e-mail valido." });
      return;
    }

    // Mudou algo que muda o treino? Depois de salvar, perguntamos se quer um programa novo.
    const trainingChanged = editingSection === "training" && hasTrainingChanges(buildFormState(payload), form);

    setIsSaving(true);
    setFeedback(null);

    try {
      const response = await fetchWithAuth("/api/profile", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          name: form.name,
          email: form.email,
          profession: form.profession,
          age: form.age,
          birth_date: form.birthDate,
          weight: form.weight,
          height: form.height,
          goal: form.goal,
          gender: form.gender,
          body_type: form.body_type,
          days: form.days,
          time: form.time,
          location: form.location,
          // Conjunto de locais marcados (premium pode ter >1). Só MARCA — a geração
          // do treino de cada local acontece depois (botão "+ Local" na tela de treino).
          locations: form.locations,
          equipment: form.equipment,
          focusRegion: form.focusRegion,
          trainingStyle: form.trainingStyle,
          // Multi-estilo só vale com 2+ selecionados; senão, o estilo único governa.
          trainingStyles: form.trainingStyles.length >= 2 ? form.trainingStyles : []
        })
      });

      const result = await parseJsonResponse<{ success: boolean; data?: ProfilePayload; error?: string }>(response);

      if (!response.ok || !result.success || !result.data) {
        throw new Error(result.error ?? "Não foi possível salvar seu perfil.");
      }

      invalidateWorkoutCache();
      writeProfileCache(result.data.user.id, result.data);
      setPayload(result.data);
      setForm(buildFormState(result.data));
      setIsEditing(false);
      setEditingSection(null);
      setFeedback({ tone: "success", text: "Seus dados foram salvos com sucesso." });
      if (trainingChanged) setShowRegeneratePrompt(true);
    } catch (saveError) {
      setFeedback({
        tone: "error",
        text: saveError instanceof Error ? saveError.message : "Não foi possível salvar seu perfil."
      });
    } finally {
      setIsSaving(false);
    }
  }

  // Troca de senha dentro do perfil. O usuário já está logado, então usamos o
  // mesmo updateUser do Supabase que a tela de redefinição de senha usa.
  async function handleChangePassword() {
    if (isChangingPassword) {
      return;
    }

    if (newPassword.length < 6) {
      setFeedback({ tone: "error", text: "A nova senha deve ter pelo menos 6 caracteres." });
      return;
    }

    if (newPassword !== confirmNewPassword) {
      setFeedback({ tone: "error", text: "As senhas não coincidem." });
      return;
    }

    if (!isSupabaseConfigured() || !supabase) {
      setFeedback({ tone: "error", text: "Serviço de autenticação indisponível no momento." });
      return;
    }

    setIsChangingPassword(true);
    setFeedback(null);

    try {
      const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
      if (updateError) {
        throw updateError;
      }

      setNewPassword("");
      setConfirmNewPassword("");
      setFeedback({ tone: "success", text: "Senha atualizada com sucesso." });
    } catch {
      setFeedback({ tone: "error", text: "Não foi possível atualizar a senha. Tente novamente." });
    } finally {
      setIsChangingPassword(false);
    }
  }

  // App nativo (Android/iOS): liga/desliga o push NATIVO (FCM) via ponte do Capacitor.
  async function handleToggleNativeNotifications() {
    const fm = getFirebaseMessagingBridge();
    if (!fm?.getToken) {
      setFeedback({ tone: "error", text: "Notificações indisponíveis neste dispositivo." });
      return;
    }

    setNotificationsLoading(true);
    try {
      // Desligar: remove o token e marca a preferência (pra não re-registrar sozinho).
      if (notificationsEnabled) {
        let token: string | undefined;
        try {
          token = (await fm.getToken?.())?.token;
        } catch {
          token = undefined;
        }
        await fetchWithAuth("/api/push/register-native", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: token ?? null })
        });
        window.localStorage.setItem(NATIVE_PUSH_OPTOUT_KEY, "1");
        setNotificationsEnabled(false);
        setFeedback({ tone: "info", text: "Notificações desativadas." });
        return;
      }

      // Ligar: pede permissão do sistema; se negada, orienta a ativar nas Configurações.
      const permission = (await fm.requestPermissions?.())?.receive;
      if (permission !== "granted") {
        setFeedback({
          tone: "info",
          text: "Permissão negada. Ative as notificações nas Configurações do seu celular."
        });
        return;
      }

      const token = (await fm.getToken?.())?.token;
      if (!token) {
        setFeedback({ tone: "error", text: "Não foi possível ativar as notificações. Tente novamente." });
        return;
      }

      await fetchWithAuth("/api/push/register-native", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, platform: getNativePlatform() })
      });

      window.localStorage.removeItem(NATIVE_PUSH_OPTOUT_KEY);
      setNotificationsEnabled(true);
      setFeedback({ tone: "success", text: "Notificações ativadas com sucesso!" });
    } catch {
      setFeedback({ tone: "error", text: "Não foi possível configurar notificações. Tente novamente." });
    } finally {
      setNotificationsLoading(false);
    }
  }

  async function handleToggleNotifications() {
    if (notificationsLoading) return;

    // No app nativo, o botão controla o push nativo (FCM), não o web push.
    if (isNative) {
      await handleToggleNativeNotifications();
      return;
    }

    // No navegador: web push (service worker).
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    setNotificationsLoading(true);

    try {
      const reg = await navigator.serviceWorker.ready;

      if (notificationsEnabled && pushSubscription) {
        // Desativar
        await pushSubscription.unsubscribe();
        await fetchWithAuth("/api/push/unsubscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: pushSubscription.endpoint })
        });
        setPushSubscription(null);
        setNotificationsEnabled(false);
        return;
      }

      // Ativar — pede permissão se necessário
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setFeedback({ tone: "info", text: "Permissão de notificação negada. Habilite nas configurações do navegador." });
        return;
      }

      const vapidKeyStr = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY!;
      // Converte base64url → Uint8Array (obrigatório em Firefox e Safari)
      const vapidKey = urlBase64ToUint8Array(vapidKeyStr);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidKey
      });

      const subJson = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
      await fetchWithAuth("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(subJson)
      });

      setPushSubscription(sub);
      setNotificationsEnabled(true);
      setFeedback({ tone: "success", text: "Notificações ativadas com sucesso!" });
    } catch (err) {
      setFeedback({ tone: "error", text: "Não foi possível configurar notificações. Tente novamente." });
    } finally {
      setNotificationsLoading(false);
    }
  }

  async function handleManageSubscription() {
    if (isManagingSubscription) return;

    setIsManagingSubscription(true);
    setFeedback(null);

    try {
      const response = await fetchWithAuth("/api/stripe/portal", { method: "POST" });
      const result = await parseJsonResponse<{ success: boolean; data?: { url: string }; error?: string }>(response);

      if (!response.ok || !result.success || !result.data?.url) {
        throw new Error(result.error ?? "Não foi possível abrir o portal de assinatura.");
      }

      window.location.href = result.data.url;
    } catch (portalError) {
      setFeedback({
        tone: "error",
        text: portalError instanceof Error ? portalError.message : "Não foi possível abrir o portal de assinatura."
      });
      setIsManagingSubscription(false);
    }
  }

  async function handleReincludeExercise(exerciseId: string) {
    if (removingExerciseId) return;

    setRemovingExerciseId(exerciseId);

    try {
      const response = await fetchWithAuth(
        `/api/workout/excluded-exercises/${exerciseId}`,
        { method: "DELETE" }
      );

      if (!response.ok) throw new Error();

      setExcludedExercises((current) =>
        current.filter((item) => item.exerciseId !== exerciseId)
      );
    } catch {
      // sem feedback visível — o item simplesmente volta para a lista
    } finally {
      setRemovingExerciseId(null);
    }
  }

  function openSection(section: EditingSection) {
    if (!payload) {
      return;
    }

    setForm(buildFormState(payload));
    setFeedback(null);
    setEditingSection(section);
    setIsEditing(true);
  }

  // Plano Atual — origem certa (site, App Store, Google Play, cortesia) e
  // ações de cada uma. Ver components/subscription-card.tsx.
  // Free: card com medidores de uso (sem título de seção, borda dourada).
  const freePlanUsage: FreePlanUsage | null =
    payload && !isPremiumUser
      ? {
          programsUsed: payload.freeProgramsUsed ?? 1,
          programsLimit: payload.freeProgramsLimit ?? 2,
          replacementsUsed: cachedWorkoutData ? cachedWorkoutData.replacementCount : null,
          replacementsLimit: 2,
          weightIncreases: payload.totalWeightIncreasesAllTime ?? 0
        }
      : null;
  const planSection = freePlanUsage ? (
    <Card className="!border-premium/35 !bg-premium/[0.05] p-4">
      <SubscriptionCard
        subscription={subscription}
        usage={freePlanUsage}
        isNative={isNative}
        formatDate={formatSubscriptionDate}
        onManageStripe={() => void handleManageSubscription()}
        isManagingStripe={isManagingSubscription}
      />
    </Card>
  ) : (
    // Premium: no fim da página, uma linha discreta "Minha assinatura". Os
    // detalhes (gerenciar/cancelar) abrem ao tocar. O card fica sempre montado
    // (só escondido) para não perder o estado de cancelar/reativar.
    <div className="space-y-2">
      <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/36">Assinatura</p>
      <Card className="overflow-hidden p-0">
        <button
          type="button"
          onClick={() => setShowSubscriptionDetails((value) => !value)}
          aria-expanded={showSubscriptionDetails}
          className="flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]"
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-premium/15">
            <Crown className="h-5 w-5 text-premium" />
          </div>
          <p className="flex-1 text-sm font-medium text-white">Minha assinatura</p>
          {subscription?.isPremium ? (
            <p className="max-w-[55%] truncate text-[13px] text-white/50">{getPlanLabel(subscription)}</p>
          ) : null}
          <ChevronRight
            className={clsx("h-4 w-4 shrink-0 text-white/30 transition-transform", showSubscriptionDetails && "rotate-90")}
          />
        </button>
        <div className={clsx("border-t border-white/8 px-4 pb-4", !showSubscriptionDetails && "hidden")}>
          <SubscriptionCard
            subscription={subscription}
            isNative={isNative}
            formatDate={formatSubscriptionDate}
            onManageStripe={() => void handleManageSubscription()}
            isManagingStripe={isManagingSubscription}
          />
        </div>
      </Card>
    </div>
  );

  // Questionário "Rever meu nível" — usado na edição de Dados de Treino e
  // também na linha "Nível" da tela principal do Perfil.
  const levelReassessElement = showLevelReassess && payload ? (
      <LevelReassessment
        userId={payload.user.id}
        currentPhaseLabel={payload.phaseLabel ?? "Iniciante"}
        goal={payload.answers.goal ?? null}
        activeLocation={payload.answers.location ?? "home"}
        markedLocations={payload.answers.locations ?? null}
        lastWorkoutGeneratedAt={payload.lastWorkoutGeneratedAt}
        onClose={() => setShowLevelReassess(false)}
        onApplied={(phase, phaseLabel) => {
          const nextPayload = { ...payload, currentPhase: phase, phaseLabel };
          setPayload(nextPayload);
          writeProfileCache(payload.user.id, nextPayload);
          invalidateWorkoutCache();
        }}
        onGenerated={() => router.push("/treino")}
      />
  ) : null;

  // ── Loading / signing out ───────────────────────────────────────────────────

  if (loading || isSigningOut || subscriptionLoading) {
    return (
      <AppShell>
        <Card className="p-5 sm:p-6">
          <div className="flex min-h-[240px] items-center justify-center text-sm text-white/64">
            {isSigningOut ? "Saindo..." : "Carregando..."}
          </div>
        </Card>
      </AppShell>
    );
  }

  if (error || !payload) {
    return (
      <AppShell>
        <Card className="space-y-3 p-5 sm:p-6">
          <h1 className="text-2xl font-semibold text-white">Não foi possível abrir seu perfil</h1>
          <p className="text-sm text-white/64">{error ?? "Perfil indisponível."}</p>
        </Card>
      </AppShell>
    );
  }

  // ── Editing view ────────────────────────────────────────────────────────────

  if (isEditing && editingSection) {
    const sectionTitle: Record<EditingSection, string> = {
      personal: "Minha Conta",
      physical: "Dados Físicos",
      training: "Dados de Treino"
    };

    return (
      <AppShell showNav={false}>
        <AppSessionTracker userId={payload.user.id} source="profile" />

        <h1 className="text-xl font-semibold text-white">{sectionTitle[editingSection]}</h1>

        {feedback ? <FeedbackBanner feedback={feedback} /> : null}

        {editingSection === "personal" && (
          <>
          <Card className="space-y-5 p-5">
            <div className="space-y-2">
              <p className="text-xs text-white/50">Nome</p>
              <TextInput
                value={form.name}
                onChange={(value) => updateForm(setForm, "name", value)}
                placeholder="Seu nome"
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">E-mail</p>
              <TextInput
                type="email"
                value={form.email}
                onChange={(value) => updateForm(setForm, "email", value)}
                placeholder="voce@exemplo.com"
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Data de nascimento</p>
              <TextInput
                type="date"
                value={form.birthDate}
                onChange={(value) => updateForm(setForm, "birthDate", value)}
                max={new Date().toISOString().slice(0, 10)}
              />
              <p className="text-[0.7rem] text-white/40">
                Sua idade é calculada automaticamente. Sem a data, ela evolui a partir da data de cadastro.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <p className="text-xs text-white/50">Idade</p>
                <div className="flex min-h-12 w-full items-center rounded-2xl border border-white/10 bg-white/[0.02] px-4 text-sm text-white/70">
                  {(() => {
                    const derived = form.birthDate ? computeAgeFromBirthDate(form.birthDate) : payload.answers.age;
                    return derived ? `${derived} anos` : "—";
                  })()}
                </div>
              </div>
              <div className="space-y-2">
                <p className="text-xs text-white/50">Membro desde</p>
                <div className="flex min-h-12 w-full items-center rounded-2xl border border-white/10 bg-white/[0.02] px-4 text-sm text-white/70">
                  {payload.memberSince ? formatMemberSince(payload.memberSince) : "—"}
                </div>
              </div>
            </div>
          </Card>

          <Card className="space-y-5 p-5">
            <div className="flex items-center gap-2">
              <Lock className="h-4 w-4 text-primary" />
              <p className="text-sm font-semibold text-white">Alterar senha</p>
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Nova senha</p>
              <TextInput
                type="password"
                value={newPassword}
                onChange={setNewPassword}
                placeholder="Mínimo 6 caracteres"
                autoComplete="new-password"
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Confirmar nova senha</p>
              <TextInput
                type="password"
                value={confirmNewPassword}
                onChange={setConfirmNewPassword}
                placeholder="Repita a nova senha"
                autoComplete="new-password"
              />
            </div>
            <Button
              variant="secondary"
              onClick={() => void handleChangePassword()}
              disabled={isChangingPassword || !newPassword || !confirmNewPassword}
              className="min-h-11 text-sm"
            >
              {isChangingPassword ? "Atualizando..." : "Atualizar senha"}
            </Button>
          </Card>
          </>
        )}

        {editingSection === "physical" && (
          <>
          <Card className="space-y-5 p-5">
            <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/45">Dados base</p>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Altura (cm)</p>
              <TextInput
                type="number"
                inputMode="numeric"
                min={140}
                max={210}
                value={form.height}
                onChange={(value) => updateForm(setForm, "height", value)}
                placeholder="170"
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Biotipo</p>
              <SelectField
                value={form.body_type}
                options={BODY_TYPE_OPTIONS}
                onChange={(value) => updateForm(setForm, "body_type", value)}
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Gênero</p>
              <SelectField
                value={form.gender}
                options={GENDER_OPTIONS}
                onChange={(value) => updateForm(setForm, "gender", value)}
              />
              <p className="text-[10px] leading-tight text-white/35">
                Altura e gênero são usados para estimar seu % de gordura.
              </p>
            </div>
          </Card>

          <BodyMeasurementsPanel age={payload.answers.age ?? null} />
          </>
        )}

        {editingSection === "training" && (
          <Card className="space-y-5 p-5">
            {/* Nível de evolução: define exercícios e métodos do treino. */}
            <div className="space-y-2">
              <p className="text-xs text-white/50">Nível</p>
              <div className="flex items-center justify-between gap-3 rounded-[16px] border border-white/10 bg-white/[0.03] px-4 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-white">{payload.phaseLabel ?? "Iniciante"}</p>
                  <p className="text-xs leading-5 text-white/50">Define os exercícios e métodos do seu treino</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowLevelReassess(true)}
                  className="shrink-0 rounded-full border border-primary/40 px-3.5 py-2 text-xs font-semibold text-primary transition hover:bg-primary/10"
                >
                  Rever nível
                </button>
              </div>
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Objetivo</p>
              <SelectField
                value={form.goal}
                options={GOAL_OPTIONS}
                onChange={(value) => updateForm(setForm, "goal", value)}
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Dias disponíveis</p>
              <SelectField
                value={form.days}
                options={DAYS_OPTIONS}
                onChange={(value) => updateForm(setForm, "days", value)}
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Tempo por treino</p>
              <SelectField
                value={form.time}
                options={TIME_OPTIONS}
                onChange={(value) => updateForm(setForm, "time", value)}
              />
            </div>
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-white/50">Estilo de treino</p>
                <span className="text-[0.7rem] text-white/35">1 grátis · 2+ Premium</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {TRAINING_STYLE_OPTIONS.map((option) => {
                  const selected = selectedStyles.includes(option.value);
                  const lockedForFree = !isPremiumUser && option.value !== "personal" && !selected && selectedStyles.some((style) => style !== "personal");
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => toggleTrainingStyle(option.value)}
                      className={clsx(
                        "inline-flex min-h-10 items-center justify-center gap-1 rounded-full border px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] transition",
                        selected
                          ? "border-primary/40 bg-primary/12 text-white"
                          : "border-white/10 bg-white/[0.04] text-white/72 hover:bg-white/[0.08] hover:text-white"
                      )}
                    >
                      {option.label}
                      {lockedForFree ? <Crown aria-hidden className="h-3 w-3 text-premium" strokeWidth={2.5} /> : null}
                    </button>
                  );
                })}
              </div>
              <p className="text-[0.7rem] text-white/40">
                Escolha 1 estilo (ou &quot;Personal Escolhe&quot;, em que eu decido por você). Combinar 2 ou mais estilos é Premium — eu distribuo pelos treinos.
              </p>
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Intensificar</p>
              <SelectField
                value={form.focusRegion}
                options={FOCUS_REGION_OPTIONS}
                onChange={(value) => updateForm(setForm, "focusRegion", value)}
              />
            </div>
            <div className="space-y-2">
              <p className="text-xs text-white/50">Local de treino</p>
              {isPremiumUser ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    {LOCATION_OPTIONS.map((option) => {
                      const selected = form.locations.includes(option.value);
                      return (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => toggleLocation(setForm, option.value)}
                          className={clsx(
                            "inline-flex min-h-10 items-center justify-center rounded-full border px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] transition",
                            selected
                              ? "border-primary/40 bg-primary/12 text-white"
                              : "border-white/10 bg-white/[0.04] text-white/72 hover:bg-white/[0.08] hover:text-white"
                          )}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[0.7rem] text-white/40">
                    Marque os locais onde você treina. Ao gerar um novo programa (na tela de Treino), criamos um treino para cada local marcado.
                  </p>
                </>
              ) : (
                <>
                  <SelectField
                    value={form.location}
                    options={LOCATION_OPTIONS}
                    onChange={(value) => updateForm(setForm, "location", value)}
                  />
                  <p className="text-[0.7rem] text-white/40">
                    No Premium você pode ter treino em casa e no condomínio.
                  </p>
                </>
              )}
            </div>

            {(isPremiumUser ? form.locations.includes("home") : form.location === "home") ? (
            <div className="space-y-3">
              <p className="text-xs text-white/50">Equipamentos</p>
              <div className="flex flex-wrap gap-2">
                {EQUIPMENT_OPTIONS.map((option) => {
                  const selected = form.equipment.includes(option.value);
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => toggleEquipment(setForm, option.value)}
                      className={clsx(
                        "inline-flex min-h-10 items-center justify-center rounded-full border px-4 py-2 text-xs font-semibold uppercase tracking-[0.08em] transition",
                        selected
                          ? "border-primary/40 bg-primary/12 text-white"
                          : "border-white/10 bg-white/[0.04] text-white/72 hover:bg-white/[0.08] hover:text-white"
                      )}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            ) : null}

            <div className="space-y-3">
              <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/50">
                Exercícios excluídos
              </p>

              {excludedExercises.length > 0 ? (
                <div className="max-h-[15.5rem] space-y-2 overflow-y-auto pr-1">
                  {excludedExercises.map((item) => (
                    <div
                      key={item.exerciseId}
                      className="flex items-center gap-2.5 rounded-[22px] border border-primary/14 bg-primary/[0.08] p-3"
                    >
                      <div className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-primary/10">
                        <Dumbbell className="h-4 w-4 text-primary/70" />
                      </div>

                      <p className="min-w-0 flex-1 truncate text-sm font-medium text-white">
                        {item.exerciseName}
                      </p>

                      <button
                        type="button"
                        onClick={() => handleReincludeExercise(item.exerciseId)}
                        disabled={removingExerciseId === item.exerciseId}
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/12 bg-white/[0.06] text-white/40 transition hover:border-red-400/30 hover:text-red-400 disabled:opacity-40"
                        aria-label={`Reincluir ${item.exerciseName}`}
                      >
                        {removingExerciseId === item.exerciseId ? (
                          <span className="h-3 w-3 animate-spin rounded-full border border-white/30 border-t-white/80" />
                        ) : (
                          <X className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-[22px] border border-white/10 bg-white/[0.03] px-4 py-4 text-sm leading-6 text-white/54">
                  Nenhum exercício excluído ainda. Exercícios substituídos aparecerão aqui e não serão sugeridos nos próximos programas de treino.
                </div>
              )}
            </div>
          </Card>
        )}
      {/* Ações no rodapé (zona do polegar), sempre visíveis durante a edição */}
      <div data-hide-admob className="fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#050705]/90 px-4 pb-[calc(0.75rem+var(--app-safe-bottom))] pt-3 backdrop-blur-xl sm:px-6">
        <div className="mx-auto flex w-full max-w-[var(--app-shell-max)] gap-3">
          <Button
            variant="secondary"
            onClick={handleCancel}
            disabled={isSaving}
            className="min-h-12 flex-1 text-sm"
          >
            Cancelar
          </Button>
          <Button onClick={handleSave} disabled={isSaving} className="min-h-12 flex-[2] text-sm">
            {isSaving ? "Salvando..." : "Salvar alterações"}
          </Button>
        </div>
      </div>
      {showPremiumStyleModal ? (
        <UpsellModal reason="combine_styles_locked" onClose={() => setShowPremiumStyleModal(false)} />
      ) : null}
      {levelReassessElement}
      </AppShell>
    );
  }

  // ── Profile view ────────────────────────────────────────────────────────────

  const userInitial = (payload.user.name?.[0] ?? "U").toUpperCase();
  // Resumo do topo: objetivo · dias · tempo (sem o local, que pode ser mais de um no Premium).
  const profileSummary = [
    payload.answers.goal ? formatGoal(payload.answers.goal) : null,
    payload.answers.days ? `${payload.answers.days}x por semana` : null,
    payload.answers.time ? `${payload.answers.time} min` : null
  ]
    .filter(Boolean)
    .join(" · ");
  // Cores do nível (mesmas do selo do dashboard).
  const phaseColors =
    payload.currentPhase && payload.currentPhase in PHASE_COLORS
      ? PHASE_COLORS[payload.currentPhase as UserPhase]
      : null;
  const achievementsSummary = cachedWorkoutData
    ? (() => {
        const groups = getAllAchievementsUnified(
          cachedWorkoutData.totalWorkoutsAllTime,
          cachedWorkoutData.totalWeightIncreasesAllTime,
          cachedWorkoutData.consistencyStats,
          cachedWorkoutData.totalGoalsCompleted,
          cachedWorkoutData.referralAchievementUnlocked
        );
        return {
          unlocked: groups.reduce((sum, g) => sum + g.achievements.filter((a) => a.unlocked).length, 0),
          total: groups.reduce((sum, g) => sum + g.achievements.length, 0)
        };
      })()
    : null;

  return (
    <AppShell>
      <AppSessionTracker userId={payload.user.id} source="profile" />

      {/* Cabeçalho: identidade do usuário */}
      <h1 className="text-[1.4rem] font-semibold leading-tight text-white">Perfil</h1>
      <div className="flex flex-col items-center gap-2.5 text-center">
        <div className={clsx("flex h-[84px] w-[84px] items-center justify-center rounded-full border-[3px] bg-white/[0.06] text-3xl font-bold text-primary", phaseColors?.ring ?? "border-primary/40")}>
          {userInitial}
        </div>
        <div className="min-w-0 max-w-full">
          <p className="truncate text-xl font-bold text-white">{payload.user.name || "Sem nome"}</p>
          {profileSummary ? <p className="mt-1 text-[13px] text-white/60">{profileSummary}</p> : null}
        </div>
        <span className={clsx("inline-flex items-center gap-2 rounded-full px-3 py-1", phaseColors?.badge ?? "bg-primary/15")}>
          {phaseColors ? <span className={clsx("h-2 w-2 rounded-full", phaseColors.dot)} /> : null}
          <span className={clsx("text-xs font-semibold", phaseColors?.text ?? "text-primary")}>
            {payload.phaseLabel ?? getLevelBadge(payload.answers.goal)}
          </span>
          {typeof payload.xpPoints === "number" ? (
            <span className="text-xs text-white/50">· {payload.xpPoints.toLocaleString("pt-BR")} XP</span>
          ) : null}
        </span>
      </div>

      {/* Números que motivam: treinos, cargas aumentadas e conquistas */}
      <div className={clsx("grid gap-2.5", achievementsSummary ? "grid-cols-3" : "grid-cols-2")}>
        <Link href="/calendario" className="rounded-[16px] border border-white/8 bg-white/[0.03] px-2 py-3 text-center transition hover:border-primary/30">
          <p className="text-[1.35rem] font-bold leading-tight text-white">{payload.totalWorkoutsAllTime ?? 0}</p>
          <p className="mt-0.5 text-[11px] text-white/50">Treinos</p>
        </Link>
        <Link href="/calendario" className="rounded-[16px] border border-white/8 bg-white/[0.03] px-2 py-3 text-center transition hover:border-primary/30">
          <p className="text-[1.35rem] font-bold leading-tight text-amber-300">{payload.totalWeightIncreasesAllTime ?? 0}</p>
          <p className="mt-0.5 text-[11px] text-white/50">Cargas aumentadas</p>
        </Link>
        {achievementsSummary ? (
          <button
            type="button"
            onClick={() => setShowAchievements(true)}
            className="rounded-[16px] border border-white/8 bg-white/[0.03] px-2 py-3 text-center transition hover:border-primary/30"
          >
            <p className="text-[1.35rem] font-bold leading-tight text-white">
              {achievementsSummary.unlocked}
              <span className="text-sm font-semibold text-white/35">/{achievementsSummary.total}</span>
            </p>
            <p className="mt-0.5 text-[11px] text-white/50">Conquistas</p>
          </button>
        ) : null}
      </div>

      {feedback ? <FeedbackBanner feedback={feedback} /> : null}

      {/* Meus Dados */}
      <div className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/36">Meus Dados</p>
        <Card className="overflow-hidden p-0">
          <SettingsRow
            icon={<Weight className="h-5 w-5 text-primary" />}
            title="Corpo"
            value={`${payload.answers.weight ?? "—"} kg · ${payload.answers.height ?? "—"} cm`}
            onClick={() => openSection("physical")}
          />
          <SettingsRow
            icon={<Target className="h-5 w-5 text-primary" />}
            title="Treino"
            value={`${formatGoal(payload.answers.goal)} · ${payload.answers.days ?? "—"}x`}
            onClick={() => openSection("training")}
          />
          <SettingsRow
            icon={<BarChart3 className="h-5 w-5 text-primary" />}
            title="Nível"
            value={payload.phaseLabel ?? "Rever nível"}
            onClick={() => setShowLevelReassess(true)}
          />
          <SettingsRow
            icon={<UserRound className="h-5 w-5 text-primary" />}
            title="Conta"
            value="Nome e e-mail"
            onClick={() => openSection("personal")}
            isLast
          />
        </Card>
      </div>

      {/* Plano Atual: no free fica aqui (é onde está o upgrade); depois da
          compra desce para o fim da página, como "Minha assinatura". */}
      {!isPremiumUser ? planSection : null}

      {/* Indique e Ganhe — só para o Free (mesmo card do Dashboard) */}
      {!isPremiumUser ? <ReferralCard /> : null}

      {/* Baixe o app — só para quem usa pelo navegador */}
      {!isNative ? <DownloadAppCard /> : null}

      {/* App */}
      <div className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/36">App</p>
        <Card className="overflow-hidden p-0">
          <div className="flex items-center gap-3 border-b border-white/8 px-4 py-3.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-primary/15">
              <Bell className="h-5 w-5 text-primary" />
            </div>
            <span className="flex-1 text-sm font-medium text-white">Notificações</span>
            <button
              type="button"
              role="switch"
              aria-checked={notificationsEnabled}
              onClick={() => void handleToggleNotifications()}
              disabled={notificationsLoading}
              className={clsx(
                "relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-60",
                notificationsEnabled ? "bg-primary" : "bg-white/20"
              )}
            >
              <span
                className={clsx(
                  "absolute left-0 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform",
                  notificationsEnabled ? "translate-x-[22px]" : "translate-x-0.5"
                )}
              />
            </button>
          </div>

          <Link
            href="/privacidade"
            className="flex items-center gap-3 px-4 py-3.5 transition hover:bg-white/[0.03]"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-primary/15">
              <Shield className="h-5 w-5 text-primary" />
            </div>
            <span className="flex-1 text-sm font-medium text-white">Privacidade e dados</span>
            <ChevronRight className="h-4 w-4 text-white/30" />
          </Link>
        </Card>
      </div>


      {/* Ajuda e comunidade — lista agrupada (divide-y evita borda sobrando
          quando o "Avaliar o app" não aparece, ex.: navegador) */}
      <div className="space-y-2">
        <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-white/36">Ajuda e comunidade</p>
        <Card className="divide-y divide-white/8 overflow-hidden p-0">
          <Link href="/perfil/personal" className="flex items-center gap-3 py-1.5 pl-2 pr-4 transition hover:bg-white/[0.03]">
            <img src={avatarSrc("neutro")} alt="" className="h-auto w-[72px] shrink-0 self-center" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-white">Seu personal</p>
              <p className="text-xs text-white/50">Quem está por trás do seu treino</p>
            </div>
            <ChevronRight className="h-4 w-4 shrink-0 text-white/30" />
          </Link>
          <CommunityCard variant="row" />
          <a
            href="https://horadotreino.com.br/fale-conosco/"
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-h-[52px] items-center gap-3 px-4 py-3 transition hover:bg-white/[0.03]"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-primary/15">
              <MessageSquare className="h-5 w-5 text-primary" />
            </div>
            <span className="flex-1 text-sm font-medium text-white">Falar com a gente</span>
            <span className="text-[13px] text-white/50">Bugs e ideias</span>
            <ChevronRight className="h-4 w-4 shrink-0 text-white/30" />
          </a>
          <RateAppCard variant="row" />
        </Card>
      </div>

      {isPremiumUser ? planSection : null}

      {/* Sair da conta */}
      <div className="flex justify-center pt-1">
        <button
          type="button"
          onClick={handleLogout}
          disabled={isSigningOut || isSaving}
          className="min-h-11 px-4 text-sm font-medium text-red-400/90 transition hover:text-red-400 disabled:opacity-50"
        >
          {isSigningOut ? "Saindo..." : "Sair da conta"}
        </button>
      </div>

      {showWorkoutUpsell ? (
        <UpsellModal reason="generate_workout" onClose={() => setShowWorkoutUpsell(false)} />
      ) : null}

      {levelReassessElement}

      {showAchievements && cachedWorkoutData ? (
        <AchievementsModal data={cachedWorkoutData} onClose={() => setShowAchievements(false)} />
      ) : null}

      {showRegeneratePrompt ? (
        <RegenerateProgramFlow
          reason="profile_changed"
          source="profile_save"
          userId={payload.user.id}
          goal={payload.answers.goal ?? null}
          activeLocation={payload.answers.location ?? "home"}
          markedLocations={payload.answers.locations ?? null}
          lastWorkoutGeneratedAt={payload.lastWorkoutGeneratedAt}
          onClose={() => setShowRegeneratePrompt(false)}
          onGenerated={() => router.push("/treino")}
        />
      ) : null}

      {showPremiumStyleModal ? (
        <UpsellModal reason="combine_styles_locked" onClose={() => setShowPremiumStyleModal(false)} />
      ) : null}
    </AppShell>
  );
}

// ── UI components ─────────────────────────────────────────────────────────────

function FeedbackBanner({ feedback }: { feedback: FeedbackState }) {
  const toneClassName =
    feedback.tone === "success"
      ? "border-primary/30 bg-primary/12 text-primary"
      : feedback.tone === "info"
        ? "border-white/15 bg-white/[0.04] text-white/80"
        : "border-red-400/30 bg-red-500/10 text-red-200";

  return <div className={clsx("rounded-2xl border px-4 py-3 text-sm", toneClassName)}>{feedback.text}</div>;
}

function TextInput({
  value,
  onChange,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> & {
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <input
      {...props}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={clsx(
        "min-h-12 w-full rounded-2xl border border-white/10 bg-white/[0.03] px-4 text-sm text-white outline-none transition focus:border-primary",
        className
      )}
    />
  );
}

function SelectField({
  value,
  options,
  onChange
}: {
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <select
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="min-h-12 w-full rounded-2xl border border-white/10 bg-white/[0.03] px-4 text-sm text-white outline-none transition focus:border-primary"
    >
      {options.map((option) => (
        <option key={option.value} value={option.value} className="bg-[#101010] text-white">
          {option.label}
        </option>
      ))}
    </select>
  );
}

function SettingsRow({
  icon,
  title,
  value,
  onClick,
  isLast = false
}: {
  icon: ReactNode;
  title: string;
  value?: string;
  onClick: () => void;
  isLast?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        "flex min-h-[52px] w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03]",
        !isLast && "border-b border-white/8"
      )}
    >
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[14px] bg-primary/15">
        {icon}
      </div>
      <p className="flex-1 text-sm font-medium text-white">{title}</p>
      {value ? <p className="max-w-[55%] truncate text-[13px] text-white/50">{value}</p> : null}
      <ChevronRight className="h-4 w-4 shrink-0 text-white/30" />
    </button>
  );
}

// ── Utilities ─────────────────────────────────────────────────────────────────

// Campos de "Dados de Treino" que mudam o programa gerado.
const TRAINING_FIELDS = ["goal", "days", "time", "location", "locations", "equipment", "focusRegion", "trainingStyle", "trainingStyles"] as const;

function hasTrainingChanges(before: ProfileFormState, after: ProfileFormState) {
  const normalize = (value: string | string[]) => (Array.isArray(value) ? [...value].sort().join(",") : value);
  return TRAINING_FIELDS.some((field) => normalize(before[field]) !== normalize(after[field]));
}

function buildFormState(payload: ProfilePayload): ProfileFormState {
  return {
    name: payload.user.name ?? "",
    email: payload.user.email ?? "",
    profession: payload.answers.profession ?? "",
    age: payload.answers.age ? String(payload.answers.age) : "",
    birthDate: payload.answers.birth_date ?? "",
    weight: payload.answers.weight ? String(payload.answers.weight) : "",
    height: payload.answers.height ? String(payload.answers.height) : "",
    goal: payload.answers.goal ?? GOAL_OPTIONS[0].value,
    gender: payload.answers.gender ?? GENDER_OPTIONS[0].value,
    body_type:
      payload.answers.body_type ??
      normalizeBodyTypeValue(payload.answers.body_type_raw ?? payload.answers.wrist) ??
      BODY_TYPE_OPTIONS[0].value,
    days: payload.answers.days ? String(payload.answers.days) : "3",
    time: payload.answers.time ? String(payload.answers.time) : "45",
    location: payload.answers.location ?? "home",
    locations:
      Array.isArray(payload.answers.locations) && payload.answers.locations.length
        ? payload.answers.locations
        : [payload.answers.location ?? "home"],
    equipment: normalizeEquipment(payload.answers.equipment),
    focusRegion: payload.answers.focusRegion ?? "balanced",
    trainingStyle: payload.answers.trainingStyle ?? "personal",
    trainingStyles: Array.isArray(payload.answers.trainingStyles) ? payload.answers.trainingStyles : []
  };
}

function updateForm(setForm: Dispatch<SetStateAction<ProfileFormState>>, field: keyof ProfileFormState, value: string) {
  setForm((current) => ({ ...current, [field]: value }));
}

function toggleEquipment(setForm: Dispatch<SetStateAction<ProfileFormState>>, value: string) {
  setForm((current) => {
    const currentEquipment = current.equipment.length ? current.equipment : ["nenhum"];

    if (value === "nenhum") {
      return { ...current, equipment: ["nenhum"] };
    }

    const withoutNone = currentEquipment.filter((item) => item !== "nenhum");
    const exists = withoutNone.includes(value);
    const nextEquipment = exists ? withoutNone.filter((item) => item !== value) : [...withoutNone, value];

    return { ...current, equipment: nextEquipment.length ? nextEquipment : ["nenhum"] };
  });
}

function toggleLocation(setForm: Dispatch<SetStateAction<ProfileFormState>>, value: string) {
  setForm((current) => {
    const currentLocations = current.locations.length ? current.locations : [current.location || "home"];
    const exists = currentLocations.includes(value);
    // Não deixa desmarcar o último local — sempre ao menos um marcado.
    const nextLocations = exists
      ? currentLocations.filter((item) => item !== value)
      : [...currentLocations, value];
    const safeLocations = nextLocations.length ? nextLocations : [value];
    // Mantém o local ATIVO válido dentro do conjunto marcado.
    const nextActive = safeLocations.includes(current.location) ? current.location : safeLocations[0];
    return { ...current, locations: safeLocations, location: nextActive };
  });
}

function normalizeBodyTypeValue(value?: string) {
  const normalized = value?.trim().toLowerCase() ?? "";

  if (normalized === "endomorph" || normalized === "mesomorph" || normalized === "ectomorph") {
    return normalized;
  }
  if (normalized === "not_touch" || normalized === "dont_touch") return "endomorph";
  if (normalized === "just_touch") return "mesomorph";
  if (normalized === "overlap") return "ectomorph";

  return undefined;
}

function normalizeEquipment(equipment?: string[]) {
  const filtered = (Array.isArray(equipment) ? equipment : []).filter((item) =>
    EQUIPMENT_OPTIONS.some((option) => option.value === item)
  );

  if (!filtered.length) return ["nenhum"];
  if (filtered.includes("nenhum")) return ["nenhum"];
  return filtered;
}

function truncate(value?: string, max = 20) {
  if (!value) return "—";
  return value.length > max ? value.slice(0, max) + "..." : value;
}

function formatGoal(goal?: string) {
  return GOAL_OPTIONS.find((option) => option.value === goal)?.label ?? "Não informado";
}

function formatGender(gender?: string) {
  return GENDER_OPTIONS.find((option) => option.value === gender)?.label ?? "Não informado";
}

function formatBodyType(value?: string) {
  return value ? formatBodyTypeLabel(value) : "Não informado";
}

function formatDays(value?: number) {
  const days = Number(value);
  return Number.isFinite(days) && days > 0 ? `${days} ${days === 1 ? "dia" : "dias"} por semana` : "Não informado";
}

function formatTime(value?: number) {
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? `${minutes} min` : "Não informado";
}

function formatAge(value?: number) {
  const age = Number(value);
  return Number.isFinite(age) && age > 0 ? `${age} anos` : "Não informado";
}

function formatWeight(value?: number) {
  const weight = Number(value);
  return Number.isFinite(weight) && weight > 0 ? `${weight} kg` : "Não informado";
}

function formatHeight(value?: number) {
  const height = Number(value);
  return Number.isFinite(height) && height > 0 ? `${height} cm` : "Não informado";
}

function formatEquipment(value: string) {
  return EQUIPMENT_OPTIONS.find((option) => option.value === value)?.label ?? value;
}

function formatFocusRegion(value?: string) {
  const labels: Record<string, string> = {
    chest: "Peito",
    back: "Dorsais",
    legs: "Pernas",
    legs_glutes: "Pernas e Glúteo",
    arms: "Braços",
    balanced: "Equilibrado"
  };
  return value ? (labels[value] ?? value) : "—";
}

function getLevelBadge(goal?: string) {
  if (goal === "gain_muscle" || goal === "body_recomposition") return "Intermediário";
  if (goal === "improve_conditioning") return "Avançado";
  return "Iniciante";
}

function formatMemberSince(isoDate: string) {
  try {
    return new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(new Date(isoDate));
  } catch {
    return isoDate;
  }
}

function formatSubscriptionDate(isoDate: string) {
  try {
    return new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric" }).format(
      new Date(isoDate)
    );
  } catch {
    return isoDate;
  }
}

// Chave no localStorage que marca "o usuário desligou o push nativo".
// Precisa ser IGUAL à usada em components/native-push-provider.tsx, para o
// app não voltar a registrar sozinho depois que a pessoa desligou.
const NATIVE_PUSH_OPTOUT_KEY = "hdt:native-push-optout";

type FirebaseMessagingBridge = {
  requestPermissions?: () => Promise<{ receive?: string }>;
  checkPermissions?: () => Promise<{ receive?: string }>;
  getToken?: () => Promise<{ token?: string }>;
};

// Acessa o plugin de push nativo pela ponte global do Capacitor.
// Retorna null no navegador (onde usamos web push).
function getFirebaseMessagingBridge(): FirebaseMessagingBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: { FirebaseMessaging?: FirebaseMessagingBridge };
    };
  };
  if (!w.Capacitor?.isNativePlatform?.()) return null;
  return w.Capacitor.Plugins?.FirebaseMessaging ?? null;
}

function getNativePlatform(): "ios" | "android" {
  const w = window as unknown as { Capacitor?: { getPlatform?: () => string } };
  return w.Capacitor?.getPlatform?.() === "ios" ? "ios" : "android";
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const view = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    view[i] = rawData.charCodeAt(i);
  }
  return view;
}

function daysUntilNextFreeGeneration(lastGeneratedAt: string | null | undefined): number {
  if (!lastGeneratedAt) return 0;
  const last = new Date(lastGeneratedAt).getTime();
  const now = Date.now();
  const diffDays = Math.ceil((last + 30 * 24 * 60 * 60 * 1000 - now) / (24 * 60 * 60 * 1000));
  return diffDays > 0 ? diffDays : 0;
}

function normalizeDisplayName(firstName?: string | null, fullName?: string | null): string {
  if (firstName?.trim()) return firstName.trim();
  if (fullName?.trim()) return fullName.trim().split(" ")[0] ?? fullName.trim();
  return "Olá";
}