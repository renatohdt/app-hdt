"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";

import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { getRequestErrorMessage, parseJsonResponse } from "@/lib/api";
import type {
  AdminSubscriber,
  AdminSubscribersSummary,
  SubscriberSource,
  SubscriberStatus,
} from "@/lib/admin-subscribers";
import {
  CANCELLATION_REASON_LABELS,
  STORE_CANCEL_REASON_LABELS,
  SUBSCRIBER_PLAN_LABELS,
  SUBSCRIBER_SOURCE_LABELS,
  SUBSCRIBER_STATUS_LABELS,
} from "@/lib/admin-subscribers-labels";

// =============================================
// Página "Assinantes" do admin — lista de usuários pagantes
// (site cartão/PIX, Android e iOS), com indicadores no topo, busca, filtros,
// detalhes por assinante e exportação CSV (com CPF completo, gerado no servidor).
// =============================================

type Payload = { subscribers: AdminSubscriber[]; summary: AdminSubscribersSummary };

type SortKey = "status" | "started_at" | "access_until" | "cancelled_at" | "total_paid";

const STATUS_STYLE: Record<SubscriberStatus, string> = {
  active: "border-emerald-400/30 bg-emerald-400/10 text-emerald-300",
  cancelled: "border-amber-400/30 bg-amber-400/10 text-amber-300",
  billing_issue: "border-orange-400/40 bg-orange-500/15 text-orange-300",
  expired: "border-white/15 bg-white/[0.04] text-white/50",
  refunded: "border-red-400/30 bg-red-400/10 text-red-300",
};

const STATUS_DOT: Record<SubscriberStatus, string> = {
  active: "bg-emerald-400",
  cancelled: "bg-amber-400",
  billing_issue: "bg-orange-400",
  expired: "bg-white/40",
  refunded: "bg-red-400",
};

const SOURCE_STYLE: Record<SubscriberSource, string> = {
  stripe: "border-indigo-400/30 bg-indigo-400/10 text-indigo-200",
  pix: "border-teal-400/30 bg-teal-400/10 text-teal-200",
  app_store: "border-sky-400/30 bg-sky-400/10 text-sky-200",
  play_store: "border-lime-400/30 bg-lime-400/10 text-lime-200",
};

const STATUS_ORDER: Record<SubscriberStatus, number> = {
  billing_issue: 0,
  cancelled: 1,
  active: 2,
  refunded: 3,
  expired: 4,
};

const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

function money(value: number | null | undefined) {
  return value === null || value === undefined ? "—" : brl.format(value);
}

function date(value: string | null | undefined) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    timeZone: "America/Sao_Paulo",
  });
}

function daysFromNow(value: string | null | undefined) {
  if (!value) return null;
  return Math.ceil((new Date(value).getTime() - Date.now()) / 86_400_000);
}

function relative(value: string | null | undefined) {
  const days = daysFromNow(value);
  if (days === null) return "";
  if (days === 0) return "hoje";
  if (days > 0) return `em ${days} ${days === 1 ? "dia" : "dias"}`;
  return `há ${-days} ${days === -1 ? "dia" : "dias"}`;
}

// Dentro dos 7 dias do direito de arrependimento (só compras pelo site).
function inRefundWindow(s: AdminSubscriber) {
  if (s.source !== "stripe" && s.source !== "pix") return false;
  if (s.status === "refunded" || s.status === "expired") return false;
  const days = daysFromNow(s.refund_window_until);
  return days !== null && days >= 0;
}

function stripeUrl(s: AdminSubscriber) {
  if (s.stripe_subscription_id && !s.stripe_subscription_id.startsWith("sub_test")) {
    return `https://dashboard.stripe.com/subscriptions/${s.stripe_subscription_id}`;
  }
  if (s.stripe_customer_id) return `https://dashboard.stripe.com/customers/${s.stripe_customer_id}`;
  return null;
}

// ---------- Pequenos componentes visuais ----------

function Kpi({
  label,
  value,
  hint,
  tone = "default",
}: {
  label: string;
  value: string | number;
  hint?: React.ReactNode;
  tone?: "default" | "brand" | "warn" | "danger";
}) {
  const toneClass =
    tone === "brand"
      ? "border-primary/25 bg-primary/[0.07]"
      : tone === "warn"
        ? "border-amber-400/25 bg-amber-400/[0.06]"
        : tone === "danger"
          ? "border-red-400/25 bg-red-400/[0.06]"
          : "border-white/10 bg-black/20";
  return (
    <div className={`rounded-[22px] border p-4 sm:p-5 ${toneClass}`}>
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-white/45">{label}</p>
      <p className="mt-2 text-2xl font-semibold tabular-nums text-white sm:text-[1.75rem]">{value}</p>
      {hint ? <div className="mt-1.5 text-xs text-white/55">{hint}</div> : null}
    </div>
  );
}

function StatusBadge({ status }: { status: SubscriberStatus }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium ${STATUS_STYLE[status]}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT[status]}`} aria-hidden />
      {SUBSCRIBER_STATUS_LABELS[status]}
    </span>
  );
}

function SourceBadge({ source }: { source: SubscriberSource }) {
  return (
    <span
      className={`inline-flex whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium ${SOURCE_STYLE[source]}`}
    >
      {SUBSCRIBER_SOURCE_LABELS[source]}
    </span>
  );
}

function Select<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string }[];
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
        className="h-10 rounded-xl border border-white/10 bg-[#0f1411] px-3 text-sm text-white outline-none transition focus:border-primary/50"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
  align = "left",
}: {
  label: string;
  column: SortKey;
  sort: { key: SortKey; dir: "asc" | "desc" };
  onSort: (key: SortKey) => void;
  align?: "left" | "right";
}) {
  const active = sort.key === column;
  return (
    <th className={`px-4 py-3 font-semibold ${align === "right" ? "text-right" : "text-left"}`}>
      <button
        type="button"
        onClick={() => onSort(column)}
        className={`inline-flex items-center gap-1 transition hover:text-white ${active ? "text-white" : ""}`}
      >
        {label}
        <span className="text-[9px]">{active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}</span>
      </button>
    </th>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">{label}</p>
      <div className="mt-1 text-sm text-white/85">{children}</div>
    </div>
  );
}

// ---------- Componente principal ----------

export function AdminSubscribersList() {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"" | "with_access" | SubscriberStatus>("with_access");
  const [source, setSource] = useState<"" | SubscriberSource>("");
  const [plan, setPlan] = useState<"" | "monthly" | "annual">("");
  const [showTests, setShowTests] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "status", dir: "asc" });
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchWithAuth("/api/admin/subscribers");
      const result = await parseJsonResponse<{ success: boolean; data?: Payload; error?: string }>(response);
      if (!response.ok || !result.success || !result.data) {
        throw new Error(result.error ?? "Não foi possível carregar os assinantes.");
      }
      setPayload(result.data);
    } catch (err) {
      setError(getRequestErrorMessage(err, "Não foi possível carregar os assinantes."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function exportCsv() {
    setExporting(true);
    try {
      const response = await fetchWithAuth("/api/admin/subscribers?format=csv");
      if (!response.ok) throw new Error("Falha ao exportar.");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `assinantes-hora-do-treino-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(getRequestErrorMessage(err, "Não foi possível exportar o CSV."));
    } finally {
      setExporting(false);
    }
  }

  function toggleSort(key: SortKey) {
    setSort((current) =>
      current.key === key ? { key, dir: current.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "status" ? "asc" : "desc" }
    );
  }

  const rows = useMemo(() => {
    const list = payload?.subscribers ?? [];
    const term = search.trim().toLocaleLowerCase("pt-BR");
    const filtered = list.filter((s) => {
      if (!showTests && s.is_test) return false;
      if (status === "with_access" && !(s.status === "active" || s.status === "cancelled" || s.status === "billing_issue"))
        return false;
      if (status && status !== "with_access" && s.status !== status) return false;
      if (source && s.source !== source) return false;
      if (plan && s.plan !== plan) return false;
      if (term) {
        const haystack = `${s.name ?? ""} ${s.email ?? ""}`.toLocaleLowerCase("pt-BR");
        if (!haystack.includes(term)) return false;
      }
      return true;
    });

    const dir = sort.dir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      if (sort.key === "status") {
        return (STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) * dir || (b.started_at ?? "").localeCompare(a.started_at ?? "");
      }
      if (sort.key === "total_paid") return ((a.total_paid ?? -1) - (b.total_paid ?? -1)) * dir;
      const av = a[sort.key] ?? "";
      const bv = b[sort.key] ?? "";
      if (!av && bv) return 1; // vazios sempre no fim
      if (av && !bv) return -1;
      return av.localeCompare(bv) * dir;
    });
  }, [payload, search, status, source, plan, showTests, sort]);

  const summary = payload?.summary;
  const refundWindowCount = useMemo(
    () => (payload?.subscribers ?? []).filter((s) => !s.is_test && inRefundWindow(s)).length,
    [payload]
  );
  const partialCount = useMemo(
    () => (payload?.subscribers ?? []).filter((s) => s.data_quality === "partial" && !s.is_test).length,
    [payload]
  );

  if (loading && !payload) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-[112px] animate-pulse rounded-[22px] border border-white/10 bg-white/[0.03]" />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-[24px] border border-white/10 bg-white/[0.03]" />
      </div>
    );
  }

  if (error && !payload) {
    return (
      <div className="rounded-[24px] border border-red-400/25 bg-red-400/[0.06] p-6 text-sm text-red-200">
        <p>{error}</p>
        <button
          type="button"
          onClick={() => void load()}
          className="mt-4 rounded-xl border border-white/15 px-4 py-2 text-white/80 transition hover:bg-white/5"
        >
          Tentar de novo
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Avisos (ex.: Stripe fora do ar, histórico das lojas indisponível) */}
      {summary?.warnings.length ? (
        <div className="space-y-1 rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] px-4 py-3 text-sm text-amber-200">
          {summary.warnings.map((w) => (
            <p key={w}>⚠️ {w}</p>
          ))}
        </div>
      ) : null}
      {error ? (
        <div className="rounded-2xl border border-red-400/25 bg-red-400/[0.06] px-4 py-3 text-sm text-red-200">{error}</div>
      ) : null}

      {/* ---------- Indicadores ---------- */}
      {summary ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Kpi
            tone="brand"
            label="Pagantes ativos"
            value={summary.active_paying}
            hint={
              <span className="flex flex-wrap gap-x-3 gap-y-1">
                <span>Site {summary.by_source.stripe + summary.by_source.pix}</span>
                <span>Android {summary.by_source.play_store}</span>
                <span>iOS {summary.by_source.app_store}</span>
              </span>
            }
          />
          <Kpi
            label="MRR (bruto)"
            value={money(summary.mrr)}
            hint={`ARR ${money(summary.mrr * 12)} · antes das taxas`}
          />
          <Kpi
            label="Novos no mês"
            value={summary.new_this_month}
            hint={`${summary.courtesy_active} com Premium cortesia (não contam)`}
          />
          <Kpi
            tone={summary.cancelled_this_month ? "warn" : "default"}
            label="Cancelamentos no mês"
            value={summary.cancelled_this_month}
            hint={summary.churn_rate === null ? "Churn: —" : `Churn ${summary.churn_rate.toLocaleString("pt-BR")}%`}
          />
        </div>
      ) : null}

      {/* Alertas que pedem ação */}
      {summary && (summary.billing_issues || refundWindowCount || summary.refunds_this_month || partialCount) ? (
        <div className="flex flex-wrap gap-2 text-xs">
          {summary.billing_issues ? (
            <button
              type="button"
              onClick={() => setStatus("billing_issue")}
              className="rounded-full border border-orange-400/40 bg-orange-500/15 px-3 py-1.5 text-orange-200 transition hover:bg-orange-500/25"
            >
              {summary.billing_issues} com falha na cobrança
            </button>
          ) : null}
          {refundWindowCount ? (
            <span className="rounded-full border border-sky-400/30 bg-sky-400/10 px-3 py-1.5 text-sky-200">
              {refundWindowCount} dentro dos 7 dias de arrependimento
            </span>
          ) : null}
          {summary.refunds_this_month ? (
            <button
              type="button"
              onClick={() => setStatus("refunded")}
              className="rounded-full border border-red-400/30 bg-red-400/10 px-3 py-1.5 text-red-200 transition hover:bg-red-400/20"
            >
              {summary.refunds_this_month} reembolso(s) no mês
            </button>
          ) : null}
          {partialCount ? (
            <span
              className="rounded-full border border-white/15 bg-white/[0.04] px-3 py-1.5 text-white/55"
              title="Assinaturas de loja feitas antes do histórico novo: sem data de início e plano até a importação."
            >
              {partialCount} de loja com dados parciais
            </span>
          ) : null}
        </div>
      ) : null}

      {/* ---------- Barra de filtros ---------- */}
      <div className="flex flex-col gap-3 rounded-[24px] border border-white/10 bg-black/20 p-4 lg:flex-row lg:items-end">
        <label className="flex flex-1 flex-col gap-1">
          <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/40">Buscar</span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Nome ou e-mail"
            className="h-10 rounded-xl border border-white/10 bg-[#0f1411] px-3 text-sm text-white outline-none placeholder:text-white/30 focus:border-primary/50"
          />
        </label>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:flex">
          <Select
            label="Status"
            value={status}
            onChange={setStatus}
            options={[
              { value: "with_access", label: "Com acesso" },
              { value: "", label: "Todos" },
              { value: "active", label: "Ativo" },
              { value: "cancelled", label: "Cancelado (com acesso)" },
              { value: "billing_issue", label: "Falha na cobrança" },
              { value: "expired", label: "Expirado" },
              { value: "refunded", label: "Reembolsado" },
            ]}
          />
          <Select
            label="Origem"
            value={source}
            onChange={setSource}
            options={[
              { value: "", label: "Todas" },
              { value: "stripe", label: "Site (cartão)" },
              { value: "pix", label: "Site (PIX)" },
              { value: "play_store", label: "Android" },
              { value: "app_store", label: "iOS" },
            ]}
          />
          <Select
            label="Plano"
            value={plan}
            onChange={setPlan}
            options={[
              { value: "", label: "Todos" },
              { value: "monthly", label: "Mensal" },
              { value: "annual", label: "Anual" },
            ]}
          />
        </div>
        <div className="flex items-center gap-2 lg:pb-0.5">
          <label className="flex h-10 cursor-pointer items-center gap-2 rounded-xl border border-white/10 px-3 text-xs text-white/60">
            <input
              type="checkbox"
              checked={showTests}
              onChange={(e) => setShowTests(e.target.checked)}
              className="accent-[#5de563]"
            />
            Testes
          </label>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="h-10 rounded-xl border border-white/10 px-3 text-xs text-white/70 transition hover:bg-white/5 disabled:opacity-50"
            title="Recarregar dados"
          >
            {loading ? "…" : "↻"}
          </button>
          <button
            type="button"
            onClick={() => void exportCsv()}
            disabled={exporting}
            className="h-10 whitespace-nowrap rounded-xl bg-primary px-4 text-xs font-semibold text-black transition hover:brightness-110 disabled:opacity-60"
          >
            {exporting ? "Exportando…" : "Exportar CSV"}
          </button>
        </div>
      </div>

      {/* ---------- Tabela ---------- */}
      <div className="overflow-hidden rounded-[24px] border border-white/10 bg-black/20">
        <div className="flex items-center justify-between border-b border-white/8 px-4 py-3 text-xs text-white/45">
          <span>
            {rows.length} {rows.length === 1 ? "assinatura" : "assinaturas"}
          </span>
          {summary ? <span>Atualizado {new Date(summary.generated_at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}</span> : null}
        </div>

        {rows.length === 0 ? (
          <p className="px-4 py-12 text-center text-sm text-white/45">Nenhum assinante encontrado com esses filtros.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <thead className="text-[11px] uppercase tracking-[0.12em] text-white/40">
                <tr className="border-b border-white/8">
                  <th className="px-4 py-3 text-left font-semibold">Assinante</th>
                  <th className="px-4 py-3 text-left font-semibold">Origem · Plano</th>
                  <SortHeader label="Status" column="status" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Início" column="started_at" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Acesso até" column="access_until" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Cancelamento" column="cancelled_at" sort={sort} onSort={toggleSort} />
                  <SortHeader label="Total pago" column="total_paid" sort={sort} onSort={toggleSort} align="right" />
                  <th className="w-10 px-2 py-3" aria-label="Detalhes" />
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => {
                  const isOpen = expanded === s.key;
                  const reason = s.feedback_reason
                    ? CANCELLATION_REASON_LABELS[s.feedback_reason] ?? s.feedback_reason
                    : s.cancel_reason
                      ? STORE_CANCEL_REASON_LABELS[s.cancel_reason] ?? s.cancel_reason
                      : null;
                  const stripeLink = stripeUrl(s);
                  return (
                    <Fragment key={s.key}>
                      <tr
                        onClick={() => setExpanded(isOpen ? null : s.key)}
                        className={`cursor-pointer border-b border-white/[0.06] transition hover:bg-white/[0.03] ${isOpen ? "bg-white/[0.03]" : ""}`}
                      >
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-white">{s.name || "Sem nome"}</span>
                            {s.is_test ? (
                              <span className="rounded border border-white/15 px-1.5 py-px text-[10px] uppercase tracking-wider text-white/45">
                                teste
                              </span>
                            ) : null}
                          </div>
                          <div className="text-xs text-white/45">{s.email ?? "—"}</div>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex flex-col items-start gap-1">
                            <SourceBadge source={s.source} />
                            <span className="text-xs text-white/55">
                              {s.plan ? SUBSCRIBER_PLAN_LABELS[s.plan] : "Plano não informado"}
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex flex-col items-start gap-1">
                            <StatusBadge status={s.status} />
                            {inRefundWindow(s) ? (
                              <span className="text-[11px] text-sky-300">7 dias: até {date(s.refund_window_until)}</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 text-white/75">
                          {s.started_at ? date(s.started_at) : <span className="text-white/35">Desconhecido</span>}
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="text-white/75">{date(s.access_until)}</div>
                          <div className="text-[11px] text-white/40">
                            {s.next_charge_at ? `renova ${relative(s.next_charge_at)}` : relative(s.access_until)}
                          </div>
                        </td>
                        <td className="px-4 py-3.5">
                          {s.cancelled_at ? (
                            <>
                              <div className="text-white/75">{date(s.cancelled_at)}</div>
                              {reason ? <div className="max-w-[180px] truncate text-[11px] text-amber-200/80">{reason}</div> : null}
                            </>
                          ) : (
                            <span className="text-white/30">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5 text-right tabular-nums text-white/85">
                          {money(s.total_paid)}
                          {s.refunded_amount ? (
                            <div className="text-[11px] text-red-300">−{money(s.refunded_amount)}</div>
                          ) : null}
                        </td>
                        <td className="px-2 py-3.5 text-center text-white/35">{isOpen ? "▴" : "▾"}</td>
                      </tr>

                      {isOpen ? (
                        <tr className="border-b border-white/[0.06] bg-white/[0.02]">
                          <td colSpan={8} className="px-4 py-5">
                            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
                              <Detail label="Última cobrança">{date(s.last_charge_at)}</Detail>
                              <Detail label="Próxima cobrança">
                                {s.next_charge_at ? `${date(s.next_charge_at)} (${relative(s.next_charge_at)})` : "Não renova"}
                              </Detail>
                              <Detail label="Valor mensal equivalente">{money(s.monthly_value)}</Detail>
                              <Detail label="CPF">{s.cpf_masked ?? "—"}</Detail>

                              <Detail label="Motivo (questionário)">
                                {s.feedback_reason ? CANCELLATION_REASON_LABELS[s.feedback_reason] ?? s.feedback_reason : "—"}
                                {s.feedback_comment ? (
                                  <p className="mt-1 whitespace-pre-wrap text-xs italic text-white/55">“{s.feedback_comment}”</p>
                                ) : null}
                              </Detail>
                              <Detail label="Motivo (loja/Stripe)">
                                {s.cancel_reason ? STORE_CANCEL_REASON_LABELS[s.cancel_reason] ?? s.cancel_reason : "—"}
                              </Detail>
                              <Detail label="Reembolso">
                                {s.refunded_at ? `${money(s.refunded_amount)} em ${date(s.refunded_at)}` : "—"}
                              </Detail>
                              <Detail label="Reembolso — quem faz">
                                {s.source === "stripe" || s.source === "pix"
                                  ? "Você, pelo painel do Stripe"
                                  : s.source === "app_store"
                                    ? "Apple (o usuário pede em reportaproblem.apple.com)"
                                    : "Google Play (pelo Play Console ou o usuário pede ao Google)"}
                              </Detail>
                            </div>

                            {s.data_quality === "partial" ? (
                              <p className="mt-4 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-white/55">
                                Assinatura de loja feita antes do histórico: data de início, plano e total pago aparecem após a
                                importação do RevenueCat ou na próxima renovação.
                              </p>
                            ) : null}

                            <div className="mt-4 flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
                              <Link
                                href={`/admin/users/${s.user_id}`}
                                className="rounded-xl border border-white/10 px-3 py-2 text-xs text-white/75 transition hover:border-primary/30 hover:bg-primary/10 hover:text-white"
                              >
                                Ver ficha do usuário
                              </Link>
                              {stripeLink ? (
                                <a
                                  href={stripeLink}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="rounded-xl border border-white/10 px-3 py-2 text-xs text-white/75 transition hover:border-indigo-400/40 hover:bg-indigo-400/10 hover:text-white"
                                >
                                  Abrir no Stripe ↗
                                </a>
                              ) : null}
                              {s.email ? (
                                <a
                                  href={`mailto:${s.email}`}
                                  className="rounded-xl border border-white/10 px-3 py-2 text-xs text-white/75 transition hover:bg-white/5 hover:text-white"
                                >
                                  Enviar e-mail
                                </a>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <p className="text-xs leading-relaxed text-white/35">
        Valores brutos, antes das taxas do Stripe (~5%) e das lojas (15–30%). O PIX anual entra no MRR como valor mensal
        equivalente. Compras de teste e Premium por cortesia ficam fora dos indicadores.
      </p>
    </div>
  );
}
