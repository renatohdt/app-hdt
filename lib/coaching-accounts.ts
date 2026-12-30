import type { createSupabaseAdminClient } from "@/lib/supabase-admin";

// Conta do app a partir do e-mail do lead. O e-mail fica em auth.users, então a
// busca passa pela função do banco coaching_accounts_by_email (só servidor).

type Supabase = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;

/** e-mail (minúsculo) → id da conta. Quem não tem conta fica de fora. */
export async function findAccountIdsByEmail(supabase: Supabase, emails: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = Array.from(new Set(emails.map((e) => e?.trim().toLowerCase()).filter((e): e is string => Boolean(e))));
  if (!wanted.length) return new Map();
  const { data, error } = await supabase.rpc("coaching_accounts_by_email", { p_emails: wanted });
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as { user_id: string; email: string }[]).map((row) => [row.email.toLowerCase(), row.user_id]));
}
