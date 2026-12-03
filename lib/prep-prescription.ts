/**
 * Lê a prescrição de mobilidade/aquecimento ("40 segundos", "1 min", "10 cada lado")
 * e diz se é por TEMPO (com quantos segundos) ou por REPETIÇÃO.
 *
 * Regra de segurança: se o texto não for claramente tempo, tratamos como repetição.
 * Assim o aluno nunca vê um cronômetro errado — no pior caso vê só o texto e o check.
 */

export type PrepPrescription =
  | { kind: "time"; seconds: number; label: string }
  | { kind: "reps"; label: string };

const MIN_SECONDS = 5;
const MAX_SECONDS = 10 * 60;

export function parsePrepPrescription(raw?: string | null): PrepPrescription {
  const label = (raw ?? "").trim();
  const text = label.toLowerCase();

  if (!text || text === "-") {
    return { kind: "reps", label: label || "-" };
  }

  // Números do texto (aceita "30-40", "1,5"). Em faixa, usamos o maior.
  const numbers = (text.match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => Number(n.replace(",", ".")));
  const biggest = numbers.length ? Math.max(...numbers) : null;

  const isMinutes = /\d\s*(min|minuto|minutos)\b/.test(text) || /\bmin(uto)?s?\b/.test(text);
  const isSeconds = /\d\s*(s|seg|segs|segundo|segundos|")(?![a-z])/.test(text) || /\bseg(undo)?s?\b/.test(text);

  // "cada lado"/"reps"/"repetições" junto com tempo é raro; se aparecer "rep", é repetição.
  const mentionsReps = /\brep/.test(text);

  if (biggest !== null && !mentionsReps && (isMinutes || isSeconds)) {
    const seconds = Math.round(isMinutes && !isSeconds ? biggest * 60 : biggest);
    if (seconds >= MIN_SECONDS && seconds <= MAX_SECONDS) {
      return { kind: "time", seconds, label };
    }
  }

  return { kind: "reps", label };
}

/** "40 segundos" → "40 seg"; "90 segundos" → "1:30". Texto curto para a linha da série. */
export function formatPrepSeconds(seconds: number) {
  if (seconds < 60) return `${seconds} seg`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}:${String(rest).padStart(2, "0")} min` : `${minutes} min`;
}
