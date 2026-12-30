// Passagem da aplicação da consultoria (/consultoria) para a criação de conta
// (/criar-conta), para quem ainda não usa o app.
//   ?consultoria=1  logo depois de aplicar: nome e e-mail vêm preenchidos
//   ?aplicacao=<id> link que o Renato manda no WhatsApp
// Nome e e-mail nunca vão no endereço da página: ficam só nesta aba.

const STORAGE_KEY = "hdt_coaching_signup";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CoachingSignup = { applicationId: string | null; name: string; email: string };

export function saveCoachingSignup(signup: CoachingSignup) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(signup));
  } catch {
    // navegador bloqueou: a pessoa só digita nome e e-mail de novo
  }
}

export function clearCoachingSignup() {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignora
  }
}

/** null = cadastro comum, sem relação com a consultoria. */
export function readCoachingSignup(search: string): CoachingSignup | null {
  const params = new URLSearchParams(search);
  const invited = params.get("aplicacao");
  if (invited && UUID.test(invited)) return { applicationId: invited, name: "", email: "" };
  if (params.get("consultoria") !== "1") return null;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "null") as Partial<CoachingSignup> | null;
    return {
      applicationId: typeof stored?.applicationId === "string" ? stored.applicationId : null,
      name: typeof stored?.name === "string" ? stored.name : "",
      email: typeof stored?.email === "string" ? stored.email : ""
    };
  } catch {
    return { applicationId: null, name: "", email: "" };
  }
}
