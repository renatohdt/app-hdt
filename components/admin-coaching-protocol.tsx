"use client";

import clsx from "clsx";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProtocolDetail } from "@/app/api/admin/coaching/protocols/route";
import { WorkoutBuilder } from "@/components/workout-builder";
import { parseJsonResponse } from "@/lib/api";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import {
  getExerciseLocations,
  getExerciseMuscleGroups,
  getExerciseTrainingStyles,
  normalizeStoredExerciseType
} from "@/lib/exercise-library";
import { parseProviderVideoRef, resolveExerciseVideoUrl } from "@/lib/exercise-video";
import type { ExerciseRecord } from "@/lib/types";
import { resolveVideoPoster } from "@/lib/video-embed";
import {
  emptyWorkout,
  fromStoredSessions,
  storedSessionsProblem,
  toBuilderType,
  toStoredSessions,
  type BuilderWorkout,
  type CatalogExercise
} from "@/lib/workout-builder";

// Página de montagem de um protocolo: carrega, mostra o editor e salva.
// Nada aqui aparece para o aluno (a liberação vem na próxima etapa).

const LEAVE_MESSAGE = "Você tem alterações que não foram salvas. Sair mesmo assim?";

type ApiResult<T> = { success: boolean; data?: T; error?: string };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchWithAuth(url, init);
  const result = await parseJsonResponse<ApiResult<T>>(response);
  if (!response.ok || result.data === undefined) throw new Error(result.error ?? "Algo deu errado. Tente de novo.");
  return result.data;
}

function send(method: "POST" | "PATCH", body: Record<string, unknown>): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

function toCatalog(exercise: ExerciseRecord): CatalogExercise {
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

export function AdminCoachingProtocol({ id }: { id: string }) {
  const [protocol, setProtocol] = useState<ProtocolDetail | null>(null);
  const [catalog, setCatalog] = useState<CatalogExercise[]>([]);
  const [workouts, setWorkouts] = useState<BuilderWorkout[]>([]);
  const [title, setTitle] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [savedSnapshot, setSavedSnapshot] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);
  const [templateName, setTemplateName] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [detail, exercises] = await Promise.all([
        request<ProtocolDetail>(`/api/admin/coaching/protocols?id=${encodeURIComponent(id)}`),
        request<ExerciseRecord[]>("/api/admin/exercises")
      ]);
      const nextCatalog = exercises.map(toCatalog);
      const stored = fromStoredSessions(detail.sessions, new Map(nextCatalog.map((e) => [e.id, e])));
      const nextWorkouts = stored.length ? stored : [emptyWorkout(0)];
      setCatalog(nextCatalog);
      setWorkouts(nextWorkouts);
      setTitle(detail.title);
      setStartsOn(detail.starts_on ?? "");
      setEndsOn(detail.ends_on ?? "");
      setSavedSnapshot(snapshotOf(detail.title, detail.starts_on ?? "", detail.ends_on ?? "", nextWorkouts));
      setProtocol(detail);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Não foi possível carregar.");
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const snapshot = useMemo(() => snapshotOf(title, startsOn, endsOn, workouts), [title, startsOn, endsOn, workouts]);
  const dirty = Boolean(protocol) && snapshot !== savedSnapshot;

  // Avisa antes de perder a montagem: fechar a aba ou clicar em outro link.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    const onClick = (event: MouseEvent) => {
      const link = (event.target as HTMLElement | null)?.closest?.("a[href]");
      if (!link || link.getAttribute("target") === "_blank" || event.ctrlKey || event.metaKey) return;
      if (!window.confirm(LEAVE_MESSAGE)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);

  async function save(): Promise<boolean> {
    const sessions = toStoredSessions(workouts);
    const problem = storedSessionsProblem(sessions);
    if (problem) {
      setMessage({ text: problem, error: true });
      return false;
    }
    setSaving(true);
    setMessage(null);
    try {
      await request("/api/admin/coaching/protocols", send("PATCH", { id, title, starts_on: startsOn, ends_on: endsOn, sessions }));
      setSavedSnapshot(snapshot);
      setMessage({ text: "Treino salvo." });
      return true;
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Não foi possível salvar.", error: true });
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveTemplate() {
    const name = templateName?.trim();
    if (!name) return;
    // O modelo é copiado do que está salvo, então salva antes.
    if (dirty && !(await save())) return;
    setSaving(true);
    try {
      await request("/api/admin/coaching/protocols", send("POST", { template_from: id, title: name }));
      setTemplateName(null);
      setMessage({ text: `Modelo "${name}" salvo. Ele aparece ao montar o treino de outro aluno.` });
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Não foi possível salvar o modelo.", error: true });
    } finally {
      setSaving(false);
    }
  }

  if (loadError) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-red-300">{loadError}</p>
        <button type="button" onClick={load} className="min-h-11 rounded-xl border border-white/15 px-4 text-sm text-white">
          Tentar de novo
        </button>
      </div>
    );
  }
  if (!protocol) return <p className="text-sm text-white/60">Carregando treino...</p>;

  const input = "min-h-11 rounded-xl border border-white/15 bg-black/40 px-3 text-sm text-white focus:border-primary/60 focus:outline-none";

  return (
    <section className="space-y-5">
      <Link href="/admin/consultoria" className="inline-flex min-h-11 items-center gap-2 text-sm text-white/70 hover:text-white">
        <ArrowLeft className="h-4 w-4" /> Consultoria
      </Link>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
          <label className="min-w-[220px] max-w-md flex-1 space-y-1 text-xs text-white/60">
            <span>{protocol.kind === "template" ? "Nome do modelo" : `Protocolo de ${protocol.student ?? "aluno"}`}</span>
            <input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={clsx(input, "w-full text-base font-semibold")} />
          </label>
          {protocol.kind === "coaching" ? (
            <>
              <label className="space-y-1 text-xs text-white/60">
                <span className="block">Início</span>
                <input
                  type="date"
                  value={startsOn}
                  onChange={(e) => setStartsOn(e.target.value)}
                  className={clsx(input, "[color-scheme:dark]")}
                />
              </label>
              <label className="space-y-1 text-xs text-white/60">
                <span className="block">Fim</span>
                <input type="date" value={endsOn} min={startsOn || undefined} onChange={(e) => setEndsOn(e.target.value)} className={clsx(input, "[color-scheme:dark]")} />
              </label>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={clsx("text-xs", dirty ? "text-amber-300" : "text-white/55")}>{dirty ? "Alterações não salvas" : "Tudo salvo"}</span>
          {protocol.kind === "coaching" ? (
            <button
              type="button"
              disabled={saving || !workouts.some((w) => w.exercises.length)}
              onClick={() => setTemplateName(templateName === null ? title : null)}
              className="min-h-11 rounded-xl border border-white/15 px-4 text-sm text-white disabled:opacity-40"
            >
              Salvar como modelo
            </button>
          ) : null}
          <button type="button" disabled={saving || !dirty} onClick={save} className="min-h-11 rounded-xl bg-primary px-5 text-sm font-bold text-black disabled:opacity-40">
            {saving ? "Salvando..." : "Salvar"}
          </button>
        </div>
      </div>

      {templateName !== null ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveTemplate();
          }}
          className="flex flex-wrap items-end gap-2 rounded-2xl border border-white/10 bg-white/[0.03] p-3"
        >
          <label className="min-w-[220px] flex-1 space-y-1 text-xs text-white/60">
            <span>Nome do modelo (ex.: Hipertrofia 4x iniciante)</span>
            <input autoFocus value={templateName} maxLength={120} onChange={(e) => setTemplateName(e.target.value)} className={clsx(input, "w-full")} />
          </label>
          <button type="submit" disabled={saving || !templateName.trim()} className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black disabled:opacity-40">
            Salvar modelo
          </button>
          <button type="button" onClick={() => setTemplateName(null)} className="min-h-11 rounded-xl px-3 text-sm text-white/70">
            Cancelar
          </button>
        </form>
      ) : null}

      {message ? (
        <p role="status" className={clsx("text-sm", message.error ? "text-red-300" : "text-primary")}>
          {message.text}
        </p>
      ) : null}

      <WorkoutBuilder value={workouts} onChange={setWorkouts} catalog={catalog} />
    </section>
  );
}

function snapshotOf(title: string, startsOn: string, endsOn: string, workouts: BuilderWorkout[]) {
  return JSON.stringify([title.trim(), startsOn, endsOn, toStoredSessions(workouts)]);
}
