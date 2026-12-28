"use client";

import clsx from "clsx";
import { ArrowDown, ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUp, Check, ChevronDown, Copy, GripVertical, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ExercisePicker, muscleLabel } from "@/components/exercise-picker";
import {
  BUILDER_PRESETS,
  BUILDER_TECHNIQUES,
  MAX_WORKOUTS,
  addExercises,
  applyPreset,
  clampRest,
  clampSets,
  combineError,
  combineExercises,
  combinedBlockLabel,
  dropExercise,
  duplicateWorkout,
  effectiveRest,
  emptyWorkout,
  estimateMinutes,
  isPrep,
  moveExercise,
  moveWorkout,
  muscleVolume,
  patchExercise,
  removeExercises,
  removeWorkout,
  separateExercises,
  swapExercise,
  type BuilderExercise,
  type BuilderWorkout,
  type CatalogExercise
} from "@/lib/workout-builder";

// Editor de treinos em colunas (Treino A, B, C...). Só edita: quem carrega e
// salva é a página que usa o componente.

type PickerState = { mode: "add"; workoutUid: string } | { mode: "swap"; exercise: BuilderExercise; workoutUid: string } | null;

const fieldClass =
  "min-h-10 w-full rounded-lg border border-white/15 bg-black/50 px-2.5 text-sm text-white placeholder:text-white/45 focus:border-primary/60 focus:outline-none";
const iconButton =
  "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-white/60 hover:bg-white/[0.07] hover:text-white disabled:opacity-25 disabled:hover:bg-transparent";

export function WorkoutBuilder({
  value,
  onChange,
  catalog
}: {
  value: BuilderWorkout[];
  onChange: (next: BuilderWorkout[]) => void;
  catalog: CatalogExercise[];
}) {
  const [picker, setPicker] = useState<PickerState>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [openUid, setOpenUid] = useState<string | null>(null);
  const [volumeOpen, setVolumeOpen] = useState<Set<string>>(new Set());
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; undo?: BuilderWorkout[] } | null>(null);
  const [dragUid, setDragUid] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<string | null>(null);

  const pickerWorkout = picker ? value.find((w) => w.uid === picker.workoutUid) : undefined;
  const alreadyInWorkout = useMemo(() => new Set(pickerWorkout?.exercises.map((e) => e.exercise_id) ?? []), [pickerWorkout]);

  function change(next: BuilderWorkout[]) {
    setNotice(null);
    onChange(next);
  }

  function changeWithUndo(next: BuilderWorkout[], text: string) {
    setNotice({ text, undo: value });
    onChange(next);
  }

  function clearSelection() {
    setSelected([]);
    setPresetsOpen(false);
  }

  function toggleSelected(uid: string) {
    setSelected((prev) => (prev.includes(uid) ? prev.filter((u) => u !== uid) : [...prev, uid]));
  }

  function combine() {
    const problem = combineError(value, selected);
    if (problem) {
      setNotice({ text: problem });
      return;
    }
    change(combineExercises(value, selected));
    clearSelection();
  }

  function deleteExercises(uids: string[]) {
    changeWithUndo(removeExercises(value, uids), uids.length === 1 ? "Exercício excluído." : `${uids.length} exercícios excluídos.`);
    setSelected((prev) => prev.filter((u) => !uids.includes(u)));
    setPresetsOpen(false);
  }

  function drop(workoutUid: string, beforeUid: string | null) {
    if (dragUid) change(dropExercise(value, dragUid, { workoutUid, beforeUid }));
    setDragUid(null);
    setDropAt(null);
  }

  return (
    <div className="space-y-3 pb-24">
      <div className="flex items-start gap-3 overflow-x-auto pb-3">
        {value.map((workout, index) => {
          const volume = muscleVolume(workout.exercises);
          const maxVolume = volume[0]?.sets ?? 1;
          const showVolume = volumeOpen.has(workout.uid);
          return (
            <section
              key={workout.uid}
              aria-label={`Treino ${workout.key}`}
              className="w-[310px] shrink-0 overflow-hidden rounded-2xl border border-white/10 bg-[#0f0f0f]"
              onDragOver={(e) => {
                if (!dragUid) return;
                e.preventDefault();
                setDropAt(workout.uid);
              }}
              onDrop={(e) => {
                e.preventDefault();
                drop(workout.uid, null);
              }}
            >
              <header className="space-y-1 border-b border-white/10 p-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-base font-bold text-white">Treino {workout.key}</h3>
                    <p className="text-xs text-white/60">
                      {workout.exercises.length ? `${workout.exercises.length} exercícios · ~${estimateMinutes(workout.exercises)} min` : "Vazio"}
                    </p>
                  </div>
                  <div className="-mr-1.5 flex">
                    <button type="button" className={iconButton} disabled={index === 0} title="Mover para a esquerda" aria-label={`Mover Treino ${workout.key} para a esquerda`} onClick={() => change(moveWorkout(value, workout.uid, -1))}>
                      <ArrowLeft className="h-4 w-4" />
                    </button>
                    <button type="button" className={iconButton} disabled={index === value.length - 1} title="Mover para a direita" aria-label={`Mover Treino ${workout.key} para a direita`} onClick={() => change(moveWorkout(value, workout.uid, 1))}>
                      <ArrowRight className="h-4 w-4" />
                    </button>
                    <button type="button" className={iconButton} disabled={value.length >= MAX_WORKOUTS} title="Duplicar treino" aria-label={`Duplicar Treino ${workout.key}`} onClick={() => change(duplicateWorkout(value, workout.uid))}>
                      <Copy className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      className={iconButton}
                      title="Excluir treino"
                      aria-label={`Excluir Treino ${workout.key}`}
                      onClick={() => {
                        const uids = workout.exercises.map((e) => e.uid);
                        setSelected((prev) => prev.filter((u) => !uids.includes(u)));
                        changeWithUndo(removeWorkout(value, workout.uid), `Treino ${workout.key} excluído. As letras foram ajustadas.`);
                      }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
                <input
                  aria-label={`Nome do Treino ${workout.key}`}
                  value={workout.name}
                  maxLength={60}
                  placeholder="Nome (ex.: Peito e bíceps)"
                  onChange={(e) => change(value.map((w) => (w.uid === workout.uid ? { ...w, name: e.target.value } : w)))}
                  className={fieldClass}
                />
              </header>

              <div>
                {workout.exercises.map((exercise, i) => {
                  const previous = workout.exercises[i - 1];
                  const groupStart = Boolean(exercise.group) && previous?.group !== exercise.group;
                  const isSelected = selected.includes(exercise.uid);
                  const isOpen = openUid === exercise.uid;
                  const rest = effectiveRest(workout.exercises, i);
                  return (
                    <div
                      key={exercise.uid}
                      onDragOver={(e) => {
                        if (!dragUid) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setDropAt(exercise.uid);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        drop(workout.uid, exercise.uid);
                      }}
                      className={clsx(
                        "px-1.5 py-1",
                        isSelected ? "bg-primary/20" : exercise.group ? "bg-primary/[0.07]" : "",
                        i > 0 && (!exercise.group || groupStart) && "border-t border-white/[0.08]",
                        dropAt === exercise.uid && "shadow-[inset_0_2px_0_#22c55e]",
                        dragUid === exercise.uid && "opacity-40"
                      )}
                    >
                      {groupStart ? (
                        <p className="px-2 pt-1 text-[11px] font-bold text-primary">
                          {combinedBlockLabel(workout.exercises.filter((e) => e.group === exercise.group))}
                        </p>
                      ) : null}
                      <div className="flex items-center">
                        <span
                          draggable
                          title="Arraste para mudar de lugar"
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", exercise.uid);
                            setDragUid(exercise.uid);
                          }}
                          onDragEnd={() => {
                            setDragUid(null);
                            setDropAt(null);
                          }}
                          className="flex h-11 w-5 shrink-0 cursor-grab items-center justify-center text-white/35 hover:text-white/80"
                        >
                          <GripVertical className="h-4 w-4" />
                        </span>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={isSelected}
                          aria-label={`Selecionar ${exercise.name}`}
                          onClick={() => toggleSelected(exercise.uid)}
                          className="flex h-11 w-9 shrink-0 items-center justify-center"
                        >
                          <span
                            className={clsx(
                              "flex h-6 w-6 items-center justify-center rounded-md border text-xs font-bold",
                              isSelected ? "border-primary bg-primary text-black" : "border-white/30 text-white"
                            )}
                          >
                            {isSelected ? <Check className="h-4 w-4" /> : i + 1}
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          onClick={() => setOpenUid(isOpen ? null : exercise.uid)}
                          className="flex min-h-11 min-w-0 flex-1 items-center gap-1 py-1 pl-1 text-left"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block text-[13.5px] font-semibold leading-snug text-white">{exercise.name || "Sem nome"}</span>
                            <span
                              className={clsx(
                                "block text-xs",
                                exercise.type === "mobility" ? "text-sky-300" : exercise.type === "warmup" ? "text-amber-300" : "text-white/65"
                              )}
                            >
                              {exercise.type === "mobility" ? "Mobilidade · " : exercise.type === "warmup" ? "Aquecimento · " : ""}
                              {exercise.sets}x {exercise.reps || "?"}
                              {rest ? ` · ${rest}s` : exercise.group ? " · sem descanso" : ""}
                              {exercise.technique && !exercise.group ? ` · ${techniqueLabel(exercise.technique)}` : ""}
                              {exercise.notes ? " · com observação" : ""}
                            </span>
                          </span>
                          <ChevronDown className={clsx("h-4 w-4 shrink-0 text-white/50 transition-transform", isOpen && "rotate-180")} />
                        </button>
                      </div>

                      {isOpen ? (
                        <ExerciseEditor
                          exercise={exercise}
                          onPatch={(patch) => change(patchExercise(value, exercise.uid, patch))}
                          onSwap={() => setPicker({ mode: "swap", exercise, workoutUid: workout.uid })}
                          onMove={(direction) => change(moveExercise(value, exercise.uid, direction))}
                          onRemove={() => deleteExercises([exercise.uid])}
                        />
                      ) : null}
                    </div>
                  );
                })}

                <div className={clsx("space-y-1 border-t border-white/[0.08] p-3", dropAt === workout.uid && "shadow-[inset_0_2px_0_#22c55e]")}>
                  <button
                    type="button"
                    onClick={() => setPicker({ mode: "add", workoutUid: workout.uid })}
                    className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary/15 text-sm font-semibold text-primary hover:bg-primary/25"
                  >
                    <Plus className="h-4 w-4" /> Adicionar exercícios
                  </button>
                  {volume.length ? (
                    <button
                      type="button"
                      aria-expanded={showVolume}
                      onClick={() =>
                        setVolumeOpen((prev) => {
                          const next = new Set(prev);
                          if (!next.delete(workout.uid)) next.add(workout.uid);
                          return next;
                        })
                      }
                      className="flex min-h-10 w-full items-center justify-center gap-1.5 text-xs text-white/65 hover:text-white"
                    >
                      Séries por grupo muscular
                      <ChevronDown className={clsx("h-3.5 w-3.5 transition-transform", showVolume && "rotate-180")} />
                    </button>
                  ) : null}
                  {showVolume ? (
                    <ul className="space-y-1.5">
                      {volume.map((row) => (
                        <li key={row.muscle} className="grid grid-cols-[110px_1fr_28px] items-center gap-2 text-xs text-white">
                          <span className="truncate">{muscleLabel(row.muscle)}</span>
                          <span className="h-1.5 overflow-hidden rounded-full bg-white/10">
                            <span className="block h-full rounded-full bg-primary" style={{ width: `${(row.sets / maxVolume) * 100}%` }} />
                          </span>
                          <span className="text-right font-bold">{row.sets.toLocaleString("pt-BR")}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <textarea
                    aria-label={`Recado do Treino ${workout.key} para o aluno`}
                    value={workout.tip}
                    maxLength={500}
                    rows={2}
                    placeholder="Recado do Renato neste treino (opcional)"
                    onChange={(e) => change(value.map((w) => (w.uid === workout.uid ? { ...w, tip: e.target.value } : w)))}
                    className={clsx(fieldClass, "py-2 text-[13px]")}
                  />
                </div>
              </div>
            </section>
          );
        })}

        {value.length < MAX_WORKOUTS ? (
          <button
            type="button"
            onClick={() => change([...value, emptyWorkout(value.length)])}
            className="flex min-h-[120px] w-[180px] shrink-0 items-center justify-center gap-2 rounded-2xl border border-dashed border-white/25 text-sm text-white/80 hover:border-primary/50 hover:text-white"
          >
            <Plus className="h-4 w-4" /> Criar treino
          </button>
        ) : null}
      </div>

      {/* Portal: a barra e a janela ficam sempre por cima do menu do admin. */}
      {selected.length || notice ? createPortal(
        <div className="fixed inset-x-3 bottom-5 z-50 mx-auto flex w-fit max-w-full flex-col items-center gap-2">
          {notice ? (
            <div role="status" className="flex items-center gap-2 rounded-xl border border-white/15 bg-[#1b1b1b] py-1.5 pl-4 pr-1.5 text-[13px] text-white">
              {notice.text}
              {notice.undo ? (
                <button
                  type="button"
                  onClick={() => {
                    if (notice.undo) onChange(notice.undo);
                    setNotice(null);
                  }}
                  className="min-h-9 rounded-lg px-3 font-semibold text-primary hover:bg-white/[0.06]"
                >
                  Desfazer
                </button>
              ) : null}
              <button type="button" onClick={() => setNotice(null)} className="min-h-9 rounded-lg px-3 text-white/65 hover:text-white">
                Fechar
              </button>
            </div>
          ) : null}
          {selected.length && presetsOpen ? (
            <div className="flex flex-wrap justify-center gap-1.5 rounded-xl border border-white/15 bg-[#1b1b1b] p-2">
              {BUILDER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    change(applyPreset(value, selected, preset));
                    clearSelection();
                  }}
                  className="min-h-10 rounded-lg border border-white/15 px-3 text-xs text-white hover:border-primary/60"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}
          {selected.length ? (
            <div className="flex flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-white/15 bg-[#1b1b1b] p-2 text-[13px] text-white">
              <span className="px-2 font-bold">{selected.length === 1 ? "1 selecionado" : `${selected.length} selecionados`}</span>
              <button type="button" onClick={combine} className="min-h-11 rounded-xl bg-primary px-4 font-bold text-black">
                Combinar
              </button>
              <button
                type="button"
                onClick={() => {
                  change(separateExercises(value, selected));
                  clearSelection();
                }}
                className="min-h-11 rounded-xl bg-white/10 px-3 hover:bg-white/15"
              >
                Separar
              </button>
              <button type="button" aria-expanded={presetsOpen} onClick={() => setPresetsOpen((o) => !o)} className="min-h-11 rounded-xl bg-white/10 px-3 hover:bg-white/15">
                Mudar prescrição
              </button>
              <button type="button" onClick={() => deleteExercises(selected)} className="min-h-11 rounded-xl bg-white/10 px-3 text-red-300 hover:bg-white/15">
                Excluir
              </button>
              <button type="button" onClick={clearSelection} className="min-h-11 rounded-xl px-3 text-white/70 hover:text-white">
                Limpar
              </button>
            </div>
          ) : null}
        </div>,
        document.body
      ) : null}

      {picker && pickerWorkout ? createPortal(
        <ExercisePicker
          mode={picker.mode}
          title={picker.mode === "add" ? `Adicionar ao Treino ${pickerWorkout.key}` : `Trocar ${picker.exercise.name}`}
          catalog={catalog}
          initialFilter={picker.mode === "swap" ? (isPrep(picker.exercise) ? picker.exercise.type : picker.exercise.muscles[0] ?? "") : ""}
          alreadyInWorkout={alreadyInWorkout}
          onClose={() => setPicker(null)}
          onAdd={(picked, options) => {
            change(addExercises(value, picker.workoutUid, picked, options));
            setPicker(null);
          }}
          onSwap={(next) => {
            if (picker.mode === "swap") change(swapExercise(value, picker.exercise.uid, next));
            setPicker(null);
          }}
        />,
        document.body
      ) : null}
    </div>
  );
}

function techniqueLabel(value: string) {
  return BUILDER_TECHNIQUES.find((t) => t.value === value)?.label ?? value;
}

function ExerciseEditor({
  exercise,
  onPatch,
  onSwap,
  onMove,
  onRemove
}: {
  exercise: BuilderExercise;
  onPatch: (patch: Partial<Pick<BuilderExercise, "name" | "sets" | "reps" | "rest_sec" | "technique" | "notes">>) => void;
  onSwap: () => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}) {
  const labelClass = "space-y-1 text-[11.5px] text-white/65";
  return (
    <div className="space-y-2 px-1.5 pb-2 pt-1">
      <button type="button" onClick={onSwap} className="flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-white/15 text-[13px] text-white hover:border-primary/50">
        <ArrowLeftRight className="h-4 w-4" /> Trocar exercício
      </button>
      <label className={clsx(labelClass, "block")}>
        <span>Nome que o aluno vê</span>
        <input value={exercise.name} maxLength={120} onChange={(e) => onPatch({ name: e.target.value })} className={fieldClass} />
      </label>
      <div className="grid grid-cols-3 gap-2">
        <label className={labelClass}>
          <span>Séries</span>
          <NumberField value={exercise.sets} clamp={clampSets} onCommit={(sets) => onPatch({ sets })} />
        </label>
        <label className={labelClass}>
          <span>Reps ou tempo</span>
          <input value={exercise.reps} maxLength={40} onChange={(e) => onPatch({ reps: e.target.value })} className={clsx(fieldClass, "text-center")} />
        </label>
        <label className={labelClass}>
          <span>Descanso (s)</span>
          <NumberField value={exercise.rest_sec} clamp={clampRest} onCommit={(rest_sec) => onPatch({ rest_sec })} />
        </label>
      </div>
      {exercise.group ? <p className="text-[11.5px] text-white/55">No combinado, o descanso só acontece depois do último exercício.</p> : null}
      {!exercise.group && !isPrep(exercise) ? (
        <label className={clsx(labelClass, "block")}>
          <span>Técnica</span>
          <select value={exercise.technique ?? ""} onChange={(e) => onPatch({ technique: e.target.value || null })} className={clsx(fieldClass, "bg-[#0b0b0b]")}>
            <option value="">Nenhuma</option>
            {BUILDER_TECHNIQUES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
            {exercise.technique && !BUILDER_TECHNIQUES.some((t) => t.value === exercise.technique) ? <option value={exercise.technique}>{exercise.technique}</option> : null}
          </select>
        </label>
      ) : null}
      <label className={clsx(labelClass, "block")}>
        <span>Observação para o aluno</span>
        <textarea value={exercise.notes} maxLength={500} rows={2} onChange={(e) => onPatch({ notes: e.target.value })} className={clsx(fieldClass, "py-2")} />
      </label>
      <div className="flex gap-1.5">
        <button type="button" onClick={() => onMove(-1)} className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/15 text-xs text-white">
          <ArrowUp className="h-3.5 w-3.5" /> Subir
        </button>
        <button type="button" onClick={() => onMove(1)} className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-white/15 text-xs text-white">
          <ArrowDown className="h-3.5 w-3.5" /> Descer
        </button>
        <button type="button" onClick={onRemove} className="flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-red-400/35 text-xs text-red-300">
          <Trash2 className="h-3.5 w-3.5" /> Excluir
        </button>
      </div>
    </div>
  );
}

/** Número que aceita ficar vazio enquanto digita; valida ao sair do campo. */
function NumberField({ value, clamp, onCommit }: { value: number; clamp: (raw: unknown) => number; onCommit: (value: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      inputMode="numeric"
      value={draft ?? String(value)}
      onChange={(e) => {
        const raw = e.target.value.replace(/\D/g, "").slice(0, 3);
        setDraft(raw);
        if (raw && clamp(raw) === Number(raw)) onCommit(Number(raw));
      }}
      onBlur={() => {
        if (draft) onCommit(clamp(draft));
        setDraft(null);
      }}
      className={clsx(fieldClass, "text-center")}
    />
  );
}
