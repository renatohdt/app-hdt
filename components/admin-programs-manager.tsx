"use client";

import clsx from "clsx";
import { useEffect, useMemo, useState } from "react";
import { Button, Card } from "@/components/ui";
import { WorkoutBuilder } from "@/components/workout-builder";
import { getRequestErrorMessage, parseJsonResponse } from "@/lib/api";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import type { ExerciseRecord } from "@/lib/types";
import { LEAVE_MESSAGE, useUnsavedChanges } from "@/lib/use-unsaved-changes";
import {
  cloneWorkout,
  emptyWorkout,
  fromStoredSessions,
  newUid,
  storedSessionsProblem,
  toStoredSessions,
  type BuilderWorkout,
  type CatalogExercise,
  type StoredSession
} from "@/lib/workout-builder";
import { toCatalogExercise } from "@/lib/workout-catalog";

// ── Tipos ────────────────────────────────────────────────────────────────────

type ApiEnvelope<T> = { success: boolean; data?: T; error?: string };

type ProgramRow = {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  goal: string;
  level: string;
  duration_weeks: number;
  sessions_per_week: number;
  fixed_profile: Record<string, unknown> | null;
  content: { weeks?: StoredWeek[] } | null;
  cover_image_url: string | null;
  price_cents: number;
  compare_at_cents: number | null;
  stripe_price_id: string | null;
  access_days: number;
  status: "draft" | "published";
};

/** Semana como fica salva no banco. */
type StoredWeek = { week?: number; label?: string; sessions?: StoredSession[] };

/** Semana aberta no editor. */
type WeekDraft = { uid: string; label: string; workouts: BuilderWorkout[] };

type FormState = {
  id: string | null;
  slug: string;
  title: string;
  description: string;
  goal: string;
  level: string;
  duration_weeks: number;
  sessions_per_week: number;
  price_reais: string;
  compare_at_reais: string;
  access_days: number;
  stripe_price_id: string;
  cover_image_url: string;
  status: "draft" | "published";
  // Perfil fixo herdado pelo comprador
  pf_goal: string;
  pf_days: number;
  pf_time: number;
  pf_equipment: string;
  pf_location: string;
  pf_focus: string;
  // Conteúdo
  weeks: WeekDraft[];
};

// ── Constantes ───────────────────────────────────────────────────────────────

const MAX_WEEKS = 52;

const GOAL_OPTIONS = [
  { value: "fat_loss", label: "Emagrecimento" },
  { value: "hypertrophy", label: "Hipertrofia" },
  { value: "definition", label: "Definição" },
  { value: "conditioning", label: "Condicionamento" },
];

const inputClass =
  "w-full rounded-2xl border border-white/10 bg-black/20 px-4 py-2.5 text-sm text-white placeholder:text-white/40 focus:border-primary/40 focus:outline-none";
const labelClass = "block text-[12px] font-medium uppercase tracking-wide text-white/55 mb-1.5";

function emptyForm(): FormState {
  return {
    id: null,
    slug: "",
    title: "",
    description: "",
    goal: "fat_loss",
    level: "beginner",
    duration_weeks: 12,
    sessions_per_week: 4,
    price_reais: "99,90",
    compare_at_reais: "149,90",
    access_days: 90,
    stripe_price_id: "",
    cover_image_url: "",
    status: "draft",
    pf_goal: "lose_weight",
    pf_days: 4,
    pf_time: 45,
    pf_equipment: "nenhum",
    pf_location: "casa",
    pf_focus: "balanced",
    weeks: [newWeek("Semana 1", [emptyWorkout(0)])],
  };
}

function newWeek(label: string, workouts: BuilderWorkout[]): WeekDraft {
  return { uid: newUid("s"), label, workouts };
}

/** "Semana 3" acompanha a posição; nome escolhido pelo Renato (ex.: "Adaptação") fica como está. */
function renumberWeeks(weeks: WeekDraft[]): WeekDraft[] {
  return weeks.map((week, index) =>
    /^semana \d+$/i.test(week.label.trim()) || !week.label.trim() ? { ...week, label: `Semana ${index + 1}` } : week
  );
}

/** O que é enviado ao salvar. Também serve para saber se há algo não salvo. */
function buildPayload(form: FormState) {
  return {
    slug: form.slug,
    title: form.title,
    description: form.description,
    goal: form.goal,
    level: form.level,
    duration_weeks: form.duration_weeks,
    sessions_per_week: form.sessions_per_week,
    price_cents: reaisToCents(form.price_reais),
    compare_at_cents: form.compare_at_reais.trim() ? reaisToCents(form.compare_at_reais) : null,
    access_days: form.access_days,
    stripe_price_id: form.stripe_price_id.trim() || null,
    cover_image_url: form.cover_image_url.trim() || null,
    status: form.status,
    fixed_profile: {
      goal: form.pf_goal,
      days: form.pf_days,
      time: form.pf_time,
      equipment: form.pf_equipment.split(",").map((s) => s.trim()).filter(Boolean),
      location: form.pf_location,
      focusRegion: form.pf_focus,
    },
    content: {
      weeks: renumberWeeks(form.weeks).map((week, index) => ({
        week: index + 1,
        label: week.label.trim(),
        sessions: toStoredSessions(week.workouts),
      })),
    },
  };
}

function reaisToCents(value: string): number {
  const normalized = value.replace(/\./g, "").replace(",", ".").trim();
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.round(parsed * 100);
}

function centsToReais(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "";
  return (cents / 100).toFixed(2).replace(".", ",");
}

// ── Componente ───────────────────────────────────────────────────────────────

export function AdminProgramsManager() {
  const [programs, setPrograms] = useState<ProgramRow[]>([]);
  const [catalog, setCatalog] = useState<CatalogExercise[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [tab, setTab] = useState<"treinos" | "dados">("treinos");
  const [activeWeekUid, setActiveWeekUid] = useState<string | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState("");
  // Semana excluída, para o botão Desfazer.
  const [removedWeek, setRemovedWeek] = useState<{ week: WeekDraft; index: number } | null>(null);

  const payload = useMemo(() => (form ? buildPayload(form) : null), [form]);
  const dirty = Boolean(payload) && JSON.stringify(payload) !== savedSnapshot;
  useUnsavedChanges(dirty);

  useEffect(() => {
    void loadAll();
  }, []);

  async function loadAll() {
    setLoading(true);
    setError(null);
    try {
      const [programsRes, exercisesRes] = await Promise.all([
        fetchWithAuth("/api/admin/programs"),
        fetchWithAuth("/api/admin/exercises"),
      ]);

      const programsJson = await parseJsonResponse<ApiEnvelope<ProgramRow[]>>(programsRes);
      if (!programsJson.success) throw new Error(programsJson.error ?? "Falha ao carregar programas.");
      setPrograms(programsJson.data ?? []);

      const exercisesJson = await parseJsonResponse<ApiEnvelope<ExerciseRecord[]>>(exercisesRes);
      if (!exercisesJson.success) throw new Error(exercisesJson.error ?? "Falha ao carregar os exercícios.");
      setCatalog((exercisesJson.data ?? []).map(toCatalogExercise));
    } catch (err) {
      setError(getRequestErrorMessage(err, "Não foi possível carregar os dados."));
    } finally {
      setLoading(false);
    }
  }

  function openForm(next: FormState, nextTab: "treinos" | "dados") {
    setStatus(null);
    setError(null);
    setRemovedWeek(null);
    setForm(next);
    setSavedSnapshot(JSON.stringify(buildPayload(next)));
    setActiveWeekUid(next.weeks[0]?.uid ?? null);
    setTab(nextTab);
  }

  function startNew() {
    openForm(emptyForm(), "dados");
  }

  function closeForm() {
    if (dirty && !window.confirm(LEAVE_MESSAGE)) return;
    setForm(null);
    setStatus(null);
    setError(null);
  }

  function startEdit(program: ProgramRow) {
    const pf = program.fixed_profile ?? {};
    const exercisesById = new Map(catalog.map((e) => [e.id, e]));
    const stored = Array.isArray(program.content?.weeks) ? program.content.weeks : [];
    const weeks = stored.map((w, i) => newWeek(w.label ?? `Semana ${i + 1}`, fromStoredSessions(w.sessions, exercisesById)));
    openForm({
      id: program.id,
      slug: program.slug,
      title: program.title,
      description: program.description ?? "",
      goal: program.goal,
      level: program.level,
      duration_weeks: program.duration_weeks,
      sessions_per_week: program.sessions_per_week,
      price_reais: centsToReais(program.price_cents),
      compare_at_reais: centsToReais(program.compare_at_cents),
      access_days: program.access_days,
      stripe_price_id: program.stripe_price_id ?? "",
      cover_image_url: program.cover_image_url ?? "",
      status: program.status,
      pf_goal: String(pf["goal"] ?? "lose_weight"),
      pf_days: Number(pf["days"] ?? 4),
      pf_time: Number(pf["time"] ?? 45),
      pf_equipment: Array.isArray(pf["equipment"]) ? (pf["equipment"] as string[]).join(", ") : String(pf["equipment"] ?? ""),
      pf_location: String(pf["location"] ?? "casa"),
      pf_focus: String(pf["focusRegion"] ?? "balanced"),
      weeks: weeks.length ? weeks : [newWeek("Semana 1", [emptyWorkout(0)])],
    }, "treinos");
  }

  function updateForm<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  // ── Semanas ────────────────────────────────────────────────────────────────

  const activeIndex = form ? Math.max(0, form.weeks.findIndex((w) => w.uid === activeWeekUid)) : 0;
  const activeWeek = form?.weeks[activeIndex] ?? null;

  function setWeeks(weeks: WeekDraft[], activeUid?: string) {
    setRemovedWeek(null);
    updateForm("weeks", renumberWeeks(weeks));
    if (activeUid) setActiveWeekUid(activeUid);
  }

  function patchActiveWeek(patch: Partial<WeekDraft>) {
    if (!activeWeek) return;
    setRemovedWeek(null);
    setForm((prev) =>
      prev ? { ...prev, weeks: prev.weeks.map((w) => (w.uid === activeWeek.uid ? { ...w, ...patch } : w)) } : prev
    );
  }

  function insertAfterActive(week: WeekDraft) {
    if (!form) return;
    setWeeks([...form.weeks.slice(0, activeIndex + 1), week, ...form.weeks.slice(activeIndex + 1)], week.uid);
  }

  /** Cria as semanas que faltam até a duração do programa, copiando a semana aberta. */
  function fillRemainingWeeks() {
    if (!form || !activeWeek) return;
    const total = Math.min(MAX_WEEKS, form.duration_weeks);
    const added = Array.from({ length: Math.max(0, total - form.weeks.length) }, () =>
      newWeek("", activeWeek.workouts.map(cloneWorkout))
    );
    setWeeks([...form.weeks, ...added]);
  }

  function removeActiveWeek() {
    if (!form || !activeWeek || form.weeks.length < 2) return;
    const weeks = form.weeks.filter((w) => w.uid !== activeWeek.uid);
    setWeeks(weeks, weeks[Math.min(activeIndex, weeks.length - 1)].uid);
    setRemovedWeek({ week: activeWeek, index: activeIndex });
  }

  function undoRemoveWeek() {
    if (!form || !removedWeek) return;
    const weeks = [...form.weeks];
    weeks.splice(removedWeek.index, 0, removedWeek.week);
    setWeeks(weeks, removedWeek.week.uid);
  }

  // ── Salvar ───────────────────────────────────────────────────────────────

  async function handleSave() {
    if (!form || !payload) return;
    setError(null);
    setStatus(null);

    for (const [index, week] of payload.content.weeks.entries()) {
      const problem = storedSessionsProblem(week.sessions);
      if (problem) {
        setTab("treinos");
        setActiveWeekUid(form.weeks[index].uid);
        setError(`${week.label}, ${problem}`);
        return;
      }
    }

    setSaving(true);
    try {
      const res = await fetchWithAuth("/api/admin/programs", {
        method: form.id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: form.id ?? undefined, ...payload }),
      });

      const json = await parseJsonResponse<ApiEnvelope<ProgramRow>>(res);
      if (!json.success || !json.data) throw new Error(json.error ?? "Não foi possível salvar.");

      const saved = json.data;
      setPrograms((prev) => (prev.some((p) => p.id === saved.id) ? prev.map((p) => (p.id === saved.id ? saved : p)) : [saved, ...prev]));
      // Mantém a tela onde estava: só guarda o id novo e marca como salvo.
      setForm((prev) => (prev ? { ...prev, id: saved.id } : prev));
      setSavedSnapshot(JSON.stringify(payload));
      setStatus("Programa salvo com sucesso.");
    } catch (err) {
      setError(getRequestErrorMessage(err, "Não foi possível salvar o programa."));
    } finally {
      setSaving(false);
    }
  }

  const missingWeeks = form ? Math.max(0, Math.min(MAX_WEEKS, form.duration_weeks) - form.weeks.length) : 0;

  // ── Render ───────────────────────────────────────────────────────────────

  if (loading) {
    return <Card className="p-6 text-white/70">Carregando programas...</Card>;
  }

  return (
    <div className="space-y-6">
      {error && <Card className="border-red-500/30 bg-red-500/10 p-4 text-sm text-red-200">{error}</Card>}
      {status && <Card className="border-primary/30 bg-primary/10 p-4 text-sm text-primary">{status}</Card>}

      {!form && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <p className="text-sm text-white/60">{programs.length} programa(s) cadastrado(s)</p>
            <Button onClick={startNew}>+ Novo programa</Button>
          </div>

          <div className="grid gap-3">
            {programs.map((program) => (
              <Card key={program.id} className="flex items-center justify-between gap-4 p-4">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-white">{program.title}</p>
                  <p className="truncate text-xs text-white/50">
                    {program.slug} · {program.duration_weeks} semanas · R$ {centsToReais(program.price_cents)} ·{" "}
                    <span className={program.status === "published" ? "text-primary" : "text-white/50"}>
                      {program.status === "published" ? "Publicado" : "Rascunho"}
                    </span>
                  </p>
                </div>
                <Button variant="secondary" onClick={() => startEdit(program)}>
                  Editar
                </Button>
              </Card>
            ))}
            {programs.length === 0 && (
              <Card className="p-6 text-sm text-white/55">Nenhum programa ainda. Clique em "Novo programa".</Card>
            )}
          </div>
        </div>
      )}

      {form && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button variant="ghost" onClick={closeForm}>
              ← Voltar para a lista
            </Button>
            <div className="flex items-center gap-3">
              <span className={clsx("text-xs", dirty ? "text-amber-300" : "text-white/55")}>
                {dirty ? "Alterações não salvas" : form.id ? "Tudo salvo" : "Ainda não salvo"}
              </span>
              <Button onClick={handleSave} disabled={saving || (!dirty && Boolean(form.id))}>
                {saving ? "Salvando..." : "Salvar"}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div role="group" aria-label="Parte do programa" className="flex gap-1 rounded-2xl border border-white/10 bg-black/20 p-1">
              {([
                ["treinos", "Treinos"],
                ["dados", "Dados e venda"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={tab === value}
                  onClick={() => setTab(value)}
                  className={clsx("min-h-11 rounded-xl px-5 text-sm font-semibold", tab === value ? "bg-primary/15 text-white" : "text-white/60 hover:text-white")}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="text-base font-semibold text-white">{form.title.trim() || "Novo programa"}</p>
          </div>

          {tab === "dados" ? (
          <>
          {/* Dados do programa */}
          <Card className="space-y-4 p-6">
            <h3 className="text-lg font-semibold text-white">Dados do programa</h3>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Título</label>
                <input className={inputClass} value={form.title} onChange={(e) => updateForm("title", e.target.value)} />
              </div>
              <div>
                <label className={labelClass}>Slug (identificador)</label>
                <input className={inputClass} value={form.slug} onChange={(e) => updateForm("slug", e.target.value)} placeholder="emagrecimento-12-semanas" />
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>Descrição</label>
                <textarea className={inputClass} rows={2} value={form.description} onChange={(e) => updateForm("description", e.target.value)} />
              </div>
              <div>
                <label className={labelClass}>Objetivo</label>
                <select className={inputClass} value={form.goal} onChange={(e) => updateForm("goal", e.target.value)}>
                  {GOAL_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Nível</label>
                <select className={inputClass} value={form.level} onChange={(e) => updateForm("level", e.target.value)}>
                  <option value="beginner">Iniciante</option>
                  <option value="intermediate">Intermediário</option>
                  <option value="advanced">Avançado</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Duração (semanas)</label>
                <input type="number" className={inputClass} value={form.duration_weeks} onChange={(e) => updateForm("duration_weeks", Number(e.target.value))} />
              </div>
              <div>
                <label className={labelClass}>Treinos por semana</label>
                <input type="number" className={inputClass} value={form.sessions_per_week} onChange={(e) => updateForm("sessions_per_week", Number(e.target.value))} />
              </div>
              <div>
                <label className={labelClass}>Preço (R$)</label>
                <input className={inputClass} value={form.price_reais} onChange={(e) => updateForm("price_reais", e.target.value)} placeholder="99,90" />
              </div>
              <div>
                <label className={labelClass}>Preço "de" (R$, opcional)</label>
                <input className={inputClass} value={form.compare_at_reais} onChange={(e) => updateForm("compare_at_reais", e.target.value)} placeholder="149,90" />
              </div>
              <div>
                <label className={labelClass}>Dias de acesso</label>
                <input type="number" className={inputClass} value={form.access_days} onChange={(e) => updateForm("access_days", Number(e.target.value))} />
              </div>
              <div>
                <label className={labelClass}>Status</label>
                <select className={inputClass} value={form.status} onChange={(e) => updateForm("status", e.target.value as "draft" | "published")}>
                  <option value="draft">Rascunho</option>
                  <option value="published">Publicado</option>
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>Imagem de capa (URL)</label>
                <input
                  className={inputClass}
                  value={form.cover_image_url}
                  onChange={(e) => updateForm("cover_image_url", e.target.value)}
                  placeholder="https://..."
                />
                {form.cover_image_url ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={form.cover_image_url} alt="Capa" className="mt-2 h-32 w-full rounded-xl object-cover" />
                ) : null}
              </div>
              <div className="sm:col-span-2">
                <label className={labelClass}>Stripe Price ID (opcional)</label>
                <input className={inputClass} value={form.stripe_price_id} onChange={(e) => updateForm("stripe_price_id", e.target.value)} placeholder="price_..." />
              </div>
            </div>
          </Card>

          {/* Perfil fixo */}
          <Card className="space-y-4 p-6">
            <h3 className="text-lg font-semibold text-white">Perfil fixo do comprador</h3>
            <p className="text-xs text-white/50">Aplicado automaticamente a quem compra (sem questionário longo).</p>
            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label className={labelClass}>Objetivo (perfil)</label>
                <select className={inputClass} value={form.pf_goal} onChange={(e) => updateForm("pf_goal", e.target.value)}>
                  <option value="lose_weight">Emagrecer</option>
                  <option value="gain_muscle">Ganhar músculo</option>
                  <option value="body_recomposition">Recomposição</option>
                  <option value="improve_conditioning">Condicionamento</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Dias/semana</label>
                <input type="number" className={inputClass} value={form.pf_days} onChange={(e) => updateForm("pf_days", Number(e.target.value))} />
              </div>
              <div>
                <label className={labelClass}>Tempo (min)</label>
                <input type="number" className={inputClass} value={form.pf_time} onChange={(e) => updateForm("pf_time", Number(e.target.value))} />
              </div>
              <div>
                <label className={labelClass}>Local</label>
                <select className={inputClass} value={form.pf_location} onChange={(e) => updateForm("pf_location", e.target.value)}>
                  <option value="casa">Casa</option>
                  <option value="academia">Academia</option>
                </select>
              </div>
              <div>
                <label className={labelClass}>Foco</label>
                <input className={inputClass} value={form.pf_focus} onChange={(e) => updateForm("pf_focus", e.target.value)} placeholder="balanced" />
              </div>
              <div>
                <label className={labelClass}>Equipamentos (separe por vírgula)</label>
                <input className={inputClass} value={form.pf_equipment} onChange={(e) => updateForm("pf_equipment", e.target.value)} placeholder="nenhum" />
              </div>
            </div>
          </Card>

          </>
          ) : activeWeek ? (
            <div className="space-y-4">
              <div className="flex gap-1.5 overflow-x-auto pb-1" role="group" aria-label="Semanas">
                {form.weeks.map((week) => (
                  <button
                    key={week.uid}
                    type="button"
                    aria-pressed={week.uid === activeWeek.uid}
                    onClick={() => setActiveWeekUid(week.uid)}
                    className={clsx(
                      "min-h-11 shrink-0 rounded-full border px-4 text-[13px]",
                      week.uid === activeWeek.uid ? "border-primary bg-primary/15 font-semibold text-white" : "border-white/15 text-white/75 hover:text-white"
                    )}
                  >
                    {week.label.trim() || "Sem nome"}
                    {week.workouts.some((w) => w.exercises.length) ? "" : " (vazia)"}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={form.weeks.length >= MAX_WEEKS}
                  onClick={() => {
                    const week = newWeek("", [emptyWorkout(0)]);
                    setWeeks([...form.weeks, week], week.uid);
                  }}
                  className="min-h-11 shrink-0 rounded-full border border-dashed border-white/25 px-4 text-[13px] text-white/75 hover:text-white disabled:opacity-40"
                >
                  + Semana vazia
                </button>
              </div>

              <div className="flex flex-wrap items-end gap-2">
                <label className="w-full max-w-[240px] space-y-1 text-xs text-white/60">
                  <span>Nome da semana</span>
                  <input
                    className="min-h-11 w-full rounded-xl border border-white/15 bg-black/40 px-3 text-sm text-white focus:border-primary/60 focus:outline-none"
                    maxLength={60}
                    value={activeWeek.label}
                    onChange={(e) => patchActiveWeek({ label: e.target.value })}
                  />
                </label>
                <button
                  type="button"
                  disabled={form.weeks.length >= MAX_WEEKS}
                  onClick={() => insertAfterActive(newWeek("", activeWeek.workouts.map(cloneWorkout)))}
                  className="min-h-11 rounded-xl border border-white/15 px-4 text-sm text-white hover:border-primary/50 disabled:opacity-40"
                >
                  Duplicar semana
                </button>
                {missingWeeks > 0 ? (
                  <button type="button" onClick={fillRemainingWeeks} className="min-h-11 rounded-xl border border-primary/50 px-4 text-sm font-semibold text-primary hover:bg-primary/10">
                    Repetir esta semana até a {Math.min(MAX_WEEKS, form.duration_weeks)}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={form.weeks.length < 2}
                  onClick={removeActiveWeek}
                  className="min-h-11 rounded-xl px-4 text-sm text-red-300 hover:bg-white/[0.05] disabled:opacity-40"
                >
                  Excluir semana
                </button>
              </div>

              <p role="status" className="flex flex-wrap items-center gap-x-3 text-xs text-white/60">
                {form.weeks.length} de {form.duration_weeks} semanas criadas. O aluno só vê as semanas que estão aqui.
                {removedWeek ? (
                  <button type="button" onClick={undoRemoveWeek} className="min-h-9 font-semibold text-primary">
                    Desfazer exclusão de {removedWeek.week.label}
                  </button>
                ) : null}
              </p>

              <WorkoutBuilder
                key={activeWeek.uid}
                value={activeWeek.workouts}
                onChange={(workouts) => patchActiveWeek({ workouts })}
                catalog={catalog}
              />
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
