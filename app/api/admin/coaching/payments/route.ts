import {
  COACHING_PAYMENT_COLUMNS,
  createCoachingCharge,
  refreshCoachingPayment,
  stopCoachingInstallments,
  voidCoachingCharge,
  type CoachingPaymentRow
} from "@/lib/coaching-payments";
import { requireAdminUser } from "@/lib/server-auth";
import { recordAdminAuditLog } from "@/lib/admin-audit";
import { logError } from "@/lib/server-logger";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

// Cobrança da consultoria (só admin).
// GET   ?application_id=...            última cobrança deste lead (fora as canceladas)
// POST  { application_id, plan }       cria o link de pagamento
// PATCH { id, action }                 refresh = confere no Stripe
//                                      void    = cancela o link não pago
//                                      stop    = para as próximas cobranças do 3x

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AdminCoachingPayment = Pick<
  CoachingPaymentRow,
  | "id"
  | "client_id"
  | "plan"
  | "charge_cents"
  | "installments_total"
  | "installments_paid"
  | "status"
  | "payment_url"
  | "paid_at"
  | "refunded_at"
  | "created_at"
>;

type Supabase = NonNullable<ReturnType<typeof createSupabaseAdminClient>>;

async function latest(supabase: Supabase, applicationId: string): Promise<CoachingPaymentRow | null> {
  const { data, error } = await supabase
    .from("coaching_payments")
    .select(COACHING_PAYMENT_COLUMNS)
    .eq("application_id", applicationId)
    .neq("status", "void")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as CoachingPaymentRow | null;
}

function toClient(row: CoachingPaymentRow | null): AdminCoachingPayment | null {
  if (!row) return null;
  const { id, client_id, plan, charge_cents, installments_total, installments_paid, status, payment_url, paid_at, refunded_at, created_at } = row;
  return { id, client_id, plan, charge_cents, installments_total, installments_paid, status, payment_url, paid_at, refunded_at, created_at };
}

function fail(action: string, message: string, error: unknown) {
  logError("ADMIN COACHING", action, { error: error instanceof Error ? error.message : String(error) });
  return jsonError(message, 500);
}

export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);
    const applicationId = new URL(request.url).searchParams.get("application_id") ?? "";
    if (!UUID.test(applicationId)) return jsonError("Lead não informado.", 400);
    return jsonSuccess({ payment: toClient(await latest(supabase, applicationId)) });
  } catch (error) {
    return fail("Erro ao ler pagamento", "Não foi possível carregar o pagamento.", error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const applicationId = typeof body.application_id === "string" ? body.application_id : "";
    if (!UUID.test(applicationId)) return jsonError("Lead não informado.", 400);
    if (body.plan !== "upfront" && body.plan !== "installments") return jsonError("Escolha à vista ou 3x.", 400);

    const { data: lead, error: leadError } = await supabase
      .from("coaching_applications")
      .select("id, status")
      .eq("id", applicationId)
      .maybeSingle();
    if (leadError) throw new Error(leadError.message);
    if (!lead) return jsonError("Lead não encontrado.", 404);

    // Pagou agora há pouco e o aviso do Stripe ainda não chegou? Confere antes de cobrar de novo.
    let current = await latest(supabase, applicationId);
    if (current?.status === "pending") {
      await refreshCoachingPayment(supabase, current);
      current = await latest(supabase, applicationId);
    }
    if (current?.paid_at && !current.client_id && current.status !== "refunded" && current.status !== "canceled") {
      return jsonError("Esta pessoa já pagou. Libere o treino antes de criar outra cobrança.", 409);
    }
    if (current?.status === "active" || current?.status === "past_due") {
      return jsonError("Ainda há cobranças do 3x em andamento para esta pessoa.", 409);
    }

    const paymentId = await createCoachingCharge(supabase, applicationId, body.plan);
    if (lead.status === "nova" || lead.status === "em_conversa" || lead.status === "perdida") {
      await supabase
        .from("coaching_applications")
        .update({ status: "aprovada", lost_reason: null, updated_at: new Date().toISOString() })
        .eq("id", applicationId);
    }
    await recordAdminAuditLog({
      adminId: admin.user?.id ?? "unknown-admin",
      adminEmail: admin.user?.email ?? null,
      action: "program_created",
      targetType: "coaching_payment",
      targetId: paymentId,
      metadata: { application_id: applicationId, plan: body.plan }
    });
    return jsonSuccess({ payment: toClient(await latest(supabase, applicationId)) }, 201);
  } catch (error) {
    return fail("Erro ao criar cobrança", "O Stripe não criou o link agora. Tente de novo.", error);
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN COACHING");
    if (admin.response) return admin.response;
    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const id = typeof body.id === "string" ? body.id : "";
    if (!UUID.test(id)) return jsonError("Cobrança não informada.", 400);
    const { data, error } = await supabase.from("coaching_payments").select(COACHING_PAYMENT_COLUMNS).eq("id", id).maybeSingle();
    if (error) throw new Error(error.message);
    const payment = data as CoachingPaymentRow | null;
    if (!payment) return jsonError("Cobrança não encontrada.", 404);

    if (body.action === "refresh") {
      await refreshCoachingPayment(supabase, payment);
    } else if (body.action === "void") {
      if (payment.status !== "pending") return jsonError("Esta cobrança já foi paga.", 409);
      await voidCoachingCharge(supabase, payment);
    } else if (body.action === "stop") {
      if (payment.status !== "active" && payment.status !== "past_due") return jsonError("Não há cobranças para parar.", 409);
      await stopCoachingInstallments(supabase, payment);
    } else {
      return jsonError("Ação inválida.", 400);
    }

    if (body.action !== "refresh") {
      await recordAdminAuditLog({
        adminId: admin.user?.id ?? "unknown-admin",
        adminEmail: admin.user?.email ?? null,
        action: "program_updated",
        targetType: "coaching_payment",
        targetId: id,
        metadata: { action: body.action }
      });
    }
    return jsonSuccess({ payment: payment.application_id ? toClient(await latest(supabase, payment.application_id)) : null });
  } catch (error) {
    return fail("Erro ao atualizar cobrança", "Não foi possível falar com o Stripe agora. Tente de novo.", error);
  }
}
