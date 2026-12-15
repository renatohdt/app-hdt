// Avisos ("eventos") entre as partes do Treino Extra: a aba do extra, o botão "Extra"
// e o vigia global do treino em andamento. Ficam aqui para nenhuma delas depender da outra.

/** Disparado quando o Treino Extra é registrado (o botão "Extra" limpa o estado dele). */
export const EXTRA_WORKOUT_FINISHED_EVENT = "hdt-extra-workout-finished";
/** Disparado quando o Treino Extra muda (ex.: exercício substituído). detail = { workout }. */
export const EXTRA_WORKOUT_UPDATED_EVENT = "hdt-extra-workout-updated";
/** A aba do Treino Extra abriu/fechou (detail = { open }). A pílula "em andamento" some com a aba aberta. */
export const EXTRA_TAB_VISIBILITY_EVENT = "hdt-extra-tab-visibility";

export function isExtraTabOpen() {
  return typeof window !== "undefined" && Boolean((window as { __hdtExtraTabOpen?: boolean }).__hdtExtraTabOpen);
}

export function setExtraTabOpen(open: boolean) {
  (window as { __hdtExtraTabOpen?: boolean }).__hdtExtraTabOpen = open;
  window.dispatchEvent(new CustomEvent(EXTRA_TAB_VISIBILITY_EVENT, { detail: { open } }));
}
