"use client";

import clsx from "clsx";
import { Check, Dumbbell, Loader2, Play, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { EXERCISE_MUSCLE_OPTIONS } from "@/lib/exercise-library";
import { parseProviderVideoRef } from "@/lib/exercise-video";
import { toEmbedUrl } from "@/lib/video-embed";
import { BUILDER_PRESETS, isPrep, type BuilderPreset, type CatalogExercise } from "@/lib/workout-builder";

// Janela de seleção de exercícios do editor de treinos.
// mode="add": escolhe vários de uma vez, com prescrição e pares.
// mode="swap": escolhe um para trocar pelo atual.

const LOCATIONS = [
  { value: "", label: "Todos os locais" },
  { value: "gym", label: "Academia" },
  { value: "condo_gym", label: "Condomínio" },
  { value: "home", label: "Casa" }
];

const STYLES = [
  { value: "", label: "Todos os estilos" },
  { value: "musculacao", label: "Musculação" },
  { value: "funcional", label: "Funcional" },
  { value: "calistenia", label: "Calistenia" },
  { value: "hiit", label: "HIIT" }
];

const MUSCLE_LABELS = new Map<string, string>(EXERCISE_MUSCLE_OPTIONS.map((o) => [o.value, o.label]));

export function muscleLabel(value: string) {
  return MUSCLE_LABELS.get(value) ?? value;
}

function normalize(text: string) {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

// Filtro lateral. Mobilidade, aquecimento e cardio são tipos; o resto é o músculo principal.
const TYPE_FILTERS = [
  { value: "mobility", label: "Mobilidade" },
  { value: "warmup", label: "Aquecimento" },
  { value: "cardio", label: "Cardio" }
];

function matchesFilter(exercise: CatalogExercise, filter: string) {
  if (!filter) return true;
  if (TYPE_FILTERS.some((t) => t.value === filter)) return exercise.type === filter;
  return !isPrep(exercise) && exercise.muscles[0] === filter;
}

export function ExercisePicker({
  mode,
  title,
  catalog,
  initialFilter = "",
  alreadyInWorkout,
  onClose,
  onAdd,
  onSwap
}: {
  mode: "add" | "swap";
  title: string;
  catalog: CatalogExercise[];
  /** Na troca, abre já no músculo do exercício atual. */
  initialFilter?: string;
  alreadyInWorkout: Set<string>;
  onClose: () => void;
  onAdd?: (picked: CatalogExercise[], options: { preset: BuilderPreset; pairs: boolean }) => void;
  onSwap?: (next: CatalogExercise) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState(initialFilter);
  const [location, setLocation] = useState("");
  const [style, setStyle] = useState("");
  const [video, setVideo] = useState<CatalogExercise | null>(null);
  const [picked, setPicked] = useState<CatalogExercise[]>([]);
  const [presetId, setPresetId] = useState(BUILDER_PRESETS[0].id);
  const [pairs, setPairs] = useState(true);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
    // Só ao abrir: onClose muda a cada render do editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Local e estilo valem para tudo: grupos musculares, contagem e busca.
  const available = useMemo(
    () =>
      catalog.filter((e) => (!location || e.locations.includes(location)) && (!style || e.styles.includes(style))),
    [catalog, location, style]
  );

  const filters = useMemo(() => {
    const options = [{ value: "", label: "Todos" }, ...TYPE_FILTERS, ...EXERCISE_MUSCLE_OPTIONS];
    return options
      .map((o) => ({ value: o.value as string, label: o.label as string, count: available.filter((e) => matchesFilter(e, o.value)).length }))
      .filter((o) => o.count > 0 || o.value === "");
  }, [available]);

  // Buscando, ignora o filtro lateral (procura em todos os grupos).
  const results = useMemo(() => {
    const terms = normalize(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return available.filter((e) => matchesFilter(e, filter));
    return available.filter((e) => {
      const haystack = normalize(`${e.name} ${e.muscles.map(muscleLabel).join(" ")}`);
      return terms.every((t) => haystack.includes(t));
    });
  }, [filter, available, query]);

  // Quais escolhidos formam par, para mostrar na lista da direita.
  const pairOf = useMemo(() => {
    const map = new Map<string, number>();
    if (!pairs) return map;
    const pairable = picked.filter((e) => !isPrep(e));
    for (let i = 0; i + 1 < pairable.length; i += 2) {
      map.set(pairable[i].id, i / 2 + 1);
      map.set(pairable[i + 1].id, i / 2 + 1);
    }
    return map;
  }, [pairs, picked]);

  function toggle(exercise: CatalogExercise) {
    if (mode === "swap") {
      onSwap?.(exercise);
      return;
    }
    setPicked((prev) =>
      prev.some((e) => e.id === exercise.id) ? prev.filter((e) => e.id !== exercise.id) : [...prev, exercise]
    );
  }

  function confirm() {
    const preset = BUILDER_PRESETS.find((p) => p.id === presetId) ?? BUILDER_PRESETS[0];
    if (picked.length) onAdd?.(picked, { preset, pairs });
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-3 sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="flex h-full max-h-[820px] w-full max-w-[1120px] flex-col overflow-hidden rounded-[24px] border border-white/15 bg-[#121212]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-white/10 py-3 pl-5 pr-3">
          <div className="min-w-0">
            <h3 className="truncate text-lg font-semibold text-white">{title}</h3>
            <p className="text-xs text-white/60">
              {mode === "add" ? "Clique para adicionar, clique de novo para tirar" : "Séries, repetições e observação são mantidas"}
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="flex h-11 w-11 items-center justify-center rounded-xl text-white/70 hover:bg-white/[0.06] hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-2.5 border-b border-white/10 p-3">
          <div className="flex gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-white/50" />
              <input
                ref={searchRef}
                aria-label="Buscar exercício"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Buscar entre ${available.length} exercícios`}
                className="min-h-11 w-full rounded-xl border border-white/15 bg-black/40 pl-10 pr-3 text-sm text-white placeholder:text-white/50 focus:border-primary/60 focus:outline-none"
              />
            </div>
            <select
              aria-label="Local do treino"
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              className="min-h-11 shrink-0 rounded-xl border border-white/15 bg-[#0b0b0b] px-3 text-sm text-white"
            >
              {LOCATIONS.map((l) => (
                <option key={l.value} value={l.value}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>
          <div role="group" aria-label="Estilo de treino" className="flex gap-1.5 overflow-x-auto">
            {STYLES.map((s) => (
              <button
                key={s.value || "todos"}
                type="button"
                aria-pressed={style === s.value}
                onClick={() => setStyle(s.value)}
                className={clsx(
                  "min-h-9 shrink-0 rounded-full border px-3.5 text-[13px]",
                  style === s.value ? "border-primary bg-primary/15 font-semibold text-white" : "border-white/15 text-white/75 hover:text-white"
                )}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>

        <div className={clsx("grid min-h-0 flex-1 grid-cols-1", mode === "add" ? "md:grid-cols-[180px_minmax(0,1fr)_290px]" : "md:grid-cols-[180px_minmax(0,1fr)]")}>
          <div className="flex gap-1 overflow-x-auto border-white/10 p-2 md:flex-col md:overflow-y-auto md:border-r">
            {filters.map((f) => {
              const active = !query.trim() && filter === f.value;
              return (
                <button
                  key={f.value || "todos"}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setFilter(f.value);
                    setQuery("");
                  }}
                  className={clsx(
                    "flex min-h-10 shrink-0 items-center justify-between gap-3 rounded-lg px-3 text-left text-[13px]",
                    active ? "bg-primary/15 font-semibold text-white" : "text-white/75 hover:bg-white/[0.05]"
                  )}
                >
                  <span>{f.label}</span>
                  <span className="text-xs font-normal text-white/50">{f.count}</span>
                </button>
              );
            })}
          </div>

          <div className="min-h-0 overflow-y-auto p-2">
            {results.map((exercise) => {
              const position = picked.findIndex((e) => e.id === exercise.id);
              const selected = position >= 0;
              return (
                <div
                  key={exercise.id}
                  className={clsx(
                    "flex items-center rounded-xl border",
                    selected ? "border-primary/50 bg-primary/15" : "border-transparent hover:bg-white/[0.05]"
                  )}
                >
                  <button
                    type="button"
                    disabled={!exercise.videoUrl}
                    aria-label={exercise.videoUrl ? `Ver vídeo de ${exercise.name}` : `${exercise.name} sem vídeo`}
                    title={exercise.videoUrl ? "Ver vídeo" : undefined}
                    onClick={() => setVideo(exercise)}
                    className="group relative my-2 ml-2 flex h-12 w-[76px] shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/[0.06]"
                  >
                    {exercise.thumbUrl ? (
                      <img src={exercise.thumbUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
                    ) : (
                      <Dumbbell className="h-4 w-4 text-white/35" />
                    )}
                    {exercise.videoUrl ? (
                      <span className="absolute inset-0 flex items-center justify-center bg-black/25 group-hover:bg-black/50">
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white">
                          <Play className="h-3 w-3 fill-current" />
                        </span>
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "add" ? selected : undefined}
                    onClick={() => toggle(exercise)}
                    className="flex min-h-[64px] min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-semibold text-white">{exercise.name}</span>
                      <span className="block text-xs text-white/60">
                        {exercise.muscles.slice(0, 3).map(muscleLabel).join(" · ")}
                        {alreadyInWorkout.has(exercise.id) ? " · já no treino" : ""}
                      </span>
                    </span>
                    {mode === "add" ? (
                      <span
                        className={clsx(
                          "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-[13px] font-bold",
                          selected ? "border-primary bg-primary text-black" : "border-white/25 text-white"
                        )}
                      >
                        {selected ? position + 1 : <Plus className="h-4 w-4" />}
                      </span>
                    ) : null}
                  </button>
                </div>
              );
            })}
            {!results.length ? (
              <p className="p-4 text-sm text-white/65">Nenhum exercício encontrado. Tente outra palavra, outro estilo ou outro local.</p>
            ) : null}
          </div>

          {mode === "add" ? (
            <div className="flex max-h-[45vh] min-h-0 flex-col border-t border-white/10 bg-black/30 md:max-h-none md:border-l md:border-t-0">
              <p className="px-4 pb-2 pt-3 text-sm font-semibold text-white">
                {picked.length ? `Vão entrar no treino (${picked.length})` : "Escolha na ordem do treino"}
              </p>
              <ol className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-3">
                {picked.map((exercise, index) => (
                  <li key={exercise.id} className="flex items-center gap-2.5 rounded-xl bg-white/[0.05] py-1 pl-3">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-bold text-black">{index + 1}</span>
                    <span className="min-w-0 flex-1 text-[13px] leading-snug text-white">
                      {exercise.name}
                      {pairOf.has(exercise.id) ? <span className="block text-[11px] text-primary">Par {pairOf.get(exercise.id)}</span> : null}
                      {isPrep(exercise) ? <span className="block text-[11px] text-white/55">Entra como 1x 15</span> : null}
                    </span>
                    <button type="button" onClick={() => toggle(exercise)} aria-label={`Tirar ${exercise.name}`} className="flex h-10 w-10 shrink-0 items-center justify-center text-white/55 hover:text-white">
                      <X className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ol>
              <div className="space-y-2.5 border-t border-white/10 p-3">
                <p className="text-xs text-white/65">Prescrição para todos</p>
                <div className="flex flex-wrap gap-1.5">
                  {BUILDER_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      aria-pressed={presetId === preset.id}
                      onClick={() => setPresetId(preset.id)}
                      className={clsx(
                        "min-h-9 rounded-lg border px-2.5 text-xs",
                        presetId === preset.id ? "border-primary bg-primary/15 text-white" : "border-white/15 text-white/75 hover:text-white"
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <label className="flex min-h-10 items-center gap-2.5 text-[13px] text-white">
                  <input type="checkbox" checked={pairs} onChange={(e) => setPairs(e.target.checked)} className="h-5 w-5 accent-[#22c55e]" />
                  Combinar de 2 em 2
                </label>
                <button
                  type="button"
                  disabled={!picked.length}
                  onClick={confirm}
                  className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary text-sm font-bold text-black disabled:opacity-40"
                >
                  <Check className="h-4 w-4" />
                  {picked.length ? `Adicionar ${picked.length} ao treino` : "Adicionar ao treino"}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {video ? <ExerciseVideo exercise={video} onClose={() => setVideo(null)} /> : null}
    </div>
  );
}

/** Caixa simples com o vídeo, por cima da janela de seleção. */
function ExerciseVideo({ exercise, onClose }: { exercise: CatalogExercise; onClose: () => void }) {
  const provider = parseProviderVideoRef(exercise.videoUrl);
  const providerName = provider?.provider;
  const providerId = provider?.id;
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    closeRef.current?.focus();
    // "capture": o Esc fecha só o vídeo, sem fechar a janela de seleção junto.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // O link da YMove vence, então pede um novo a cada abertura.
  useEffect(() => {
    if (!providerName || !providerId) return;
    let active = true;
    (async () => {
      try {
        const params = new URLSearchParams({ provider: providerName, id: providerId });
        const response = await fetchWithAuth(`/api/exercise-video?${params.toString()}`);
        const payload = (await response.json().catch(() => null)) as { data?: { available?: boolean; videoUrl?: string } } | null;
        const next = payload?.data?.available ? payload.data.videoUrl : null;
        if (!active) return;
        if (next) setSrc(next);
        else setFailed(true);
      } catch {
        if (active) setFailed(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [providerId, providerName]);

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div role="dialog" aria-modal="true" aria-label={`Vídeo de ${exercise.name}`} className="w-full max-w-[640px] overflow-hidden rounded-2xl border border-white/15 bg-[#121212]">
        <div className="flex items-center justify-between gap-3 py-1.5 pl-4 pr-1.5">
          <p className="min-w-0 truncate text-sm font-semibold text-white">{exercise.name}</p>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Fechar vídeo" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-white/70 hover:bg-white/[0.06] hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="flex aspect-video items-center justify-center bg-black">
          {failed ? (
            <p className="px-4 text-center text-sm text-white/70">Não foi possível abrir o vídeo agora. Feche e tente de novo.</p>
          ) : provider ? (
            src ? (
              <video
                src={src}
                controls
                controlsList="nodownload"
                disablePictureInPicture
                onContextMenu={(e) => e.preventDefault()}
                autoPlay
                loop
                muted
                playsInline
                onError={() => setFailed(true)}
                className="h-full w-full object-contain"
              />
            ) : (
              <Loader2 aria-label="Carregando vídeo" className="h-8 w-8 animate-spin text-white/60" />
            )
          ) : exercise.videoUrl ? (
            <iframe
              src={toEmbedUrl(exercise.videoUrl)}
              title={`Vídeo de ${exercise.name}`}
              allow="accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture"
              allowFullScreen
              className="h-full w-full"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
