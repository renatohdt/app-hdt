import { buildAdminSubscribers, type AdminSubscriber, type StripeLike } from "@/lib/admin-subscribers";
import {
  CANCELLATION_REASON_LABELS,
  STORE_CANCEL_REASON_LABELS,
  SUBSCRIBER_PLAN_LABELS,
  SUBSCRIBER_SOURCE_LABELS,
  SUBSCRIBER_STATUS_LABELS,
} from "@/lib/admin-subscribers-labels";
import { recordAdminAuditLog } from "@/lib/admin-audit";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { requireAdminUser } from "@/lib/server-auth";
import { jsonError, jsonSuccess } from "@/lib/server-response";
import { logError, logInfo, logWarn } from "@/lib/server-logger";

export const dynamic = "force-dynamic";

// Página "Assinantes" do admin: lista todos os usuários pagantes (Stripe, PIX,
// App Store e Google Play) com status, datas, cancelamento, reembolso e total pago,
// mais um resumo (ativos, MRR, churn...). A lógica fica em lib/admin-subscribers.ts.
//
// GET /api/admin/subscribers            → JSON para a tela (CPF mascarado)
// GET /api/admin/subscribers?format=csv → planilha CSV com CPF completo (para Nota
//                                         Fiscal). Cada exportação fica registrada
//                                         no log de auditoria do admin.
export async function GET(request: Request) {
  try {
    const admin = await requireAdminUser(request, "ADMIN SUBSCRIBERS");
    if (admin.response) return admin.response;

    const supabase = createSupabaseAdminClient();
    if (!supabase) return jsonError("Banco de dados indisponível.", 500);

    // O lib/stripe lança erro se a chave não existir; carregamos aqui dentro para
    // a página continuar funcionando (sem total pago/reembolsos) nesse caso.
    let stripe: StripeLike | null = null;
    try {
      const mod = await import("@/lib/stripe");
      stripe = mod.stripe as unknown as StripeLike;
    } catch (error) {
      logWarn("ADMIN SUBSCRIBERS", "Stripe não configurado", { error: String(error) });
    }

    const isCsv = new URL(request.url).searchParams.get("format") === "csv";
    const result = await buildAdminSubscribers(supabase, stripe, { includeCpf: isCsv });

    if (!isCsv) return jsonSuccess(result, 200);

    if (admin.user?.id) {
      await recordAdminAuditLog({
        adminId: admin.user.id,
        adminEmail: admin.user.email ?? null,
        action: "view_extended_user_data",
        targetType: "subscribers_csv",
        metadata: { export: "subscribers_csv", rows: result.subscribers.length, includes_cpf: true },
      });
    }
    logInfo("ADMIN SUBSCRIBERS", "CSV exportado", { rows: result.subscribers.length });

    const filename = `assinantes-hora-do-treino-${new Date().toISOString().slice(0, 10)}.csv`;
    return new Response(toCsv(result.subscribers), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    logError("ADMIN SUBSCRIBERS", "Unhandled exception", {
      error: error instanceof Error ? error.message : "unknown",
    });
    return jsonError("Não foi possível carregar os assinantes.", 500);
  }
}

// ---------- CSV (formato que o Excel em português abre direto) ----------

function formatDate(iso: string | null) {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function formatMoney(value: number | null) {
  return value === null ? "" : value.toFixed(2).replace(".", ",");
}

function formatCpf(cpf?: string | null) {
  const d = (cpf ?? "").replace(/\D/g, "");
  return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : "";
}

// Aspas e proteção contra "fórmulas" maliciosas no Excel (célula começando com = + - @).
function cell(value: string) {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

function toCsv(rows: AdminSubscriber[]) {
  const header = [
    "Nome",
    "E-mail",
    "CPF",
    "Origem",
    "Plano",
    "Status",
    "Início",
    "Última cobrança",
    "Acesso até",
    "Próxima cobrança",
    "Cancelado em",
    "Motivo (questionário)",
    "Comentário",
    "Motivo (loja)",
    "Reembolsado em",
    "Valor reembolsado (R$)",
    "Total pago (R$)",
    "Valor mensal (R$)",
    "Prazo de 7 dias até",
    "Compra de teste",
    "Dados",
    "ID do usuário",
  ];

  const lines = rows.map((s) =>
    [
      s.name ?? "",
      s.email ?? "",
      formatCpf(s.cpf_full),
      SUBSCRIBER_SOURCE_LABELS[s.source],
      s.plan ? SUBSCRIBER_PLAN_LABELS[s.plan] : "",
      SUBSCRIBER_STATUS_LABELS[s.status],
      formatDate(s.started_at),
      formatDate(s.last_charge_at),
      formatDate(s.access_until),
      formatDate(s.next_charge_at),
      formatDate(s.cancelled_at),
      s.feedback_reason ? CANCELLATION_REASON_LABELS[s.feedback_reason] ?? s.feedback_reason : "",
      s.feedback_comment ?? "",
      s.cancel_reason ? STORE_CANCEL_REASON_LABELS[s.cancel_reason] ?? s.cancel_reason : "",
      formatDate(s.refunded_at),
      formatMoney(s.refunded_amount),
      formatMoney(s.total_paid),
      formatMoney(s.monthly_value),
      formatDate(s.refund_window_until),
      s.is_test ? "Sim" : "Não",
      s.data_quality === "partial" ? "Parcial (anterior ao histórico)" : "Completo",
      s.user_id,
    ]
      .map((v) => cell(String(v)))
      .join(";")
  );

  // ﻿ (BOM) faz o Excel reconhecer os acentos; ";" é o separador do Excel em pt-BR.
  return "﻿" + [header.map(cell).join(";"), ...lines].join("\r\n");
}
