"use client";

import clsx from "clsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ProtocolSummary } from "@/app/api/admin/coaching/protocols/route";
import type { AdminCoachingApplication } from "@/app/api/admin/coaching/route";
import { AdminCoachingStudent } from "@/components/admin-coaching-student";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { parseJsonResponse } from "@/lib/api";
import {
  COACHING_QUESTIONS,
  COACHING_STATUS_LABELS,
  COACHING_STATUSES,
  COACHING_TEMPERATURE_LABELS,
  buildWhatsappLink,
  coachingAnswerLabel,
  type CoachingStatus,
  type CoachingTemperature
} from "@/lib/coaching";

// CRM da consultoria: leads em colunas por etapa, nota automática
// (Quente/Morno/Frio), selo Premium, treinos no app, WhatsApp com mensagem
// pronta, anotações e abrir/fechar inscrições.

type Payload = { open: boolean; applications: AdminCoachingApplication[] };

const TEMP_STYLE: Record<CoachingTemperature, string> = {
  quente: "border-emerald-400/40 bg-emerald-400/15 text-emerald-300",
  morno: "border-amber-400/40 bg-amber-400/15 text-amber-300",
  frio: "border-sky-400/30 bg-sky-400/10 text-sky-300"
};

const PREMIUM_SOURCE_LABELS: Record<string, string> = {
  stripe: "cartão",
  pix: "PIX",
  app_store: "iOS",
  play_store: "Android",
  referral: "indicação",
  program: "programa"
};

function firstName(name: string) {
  return name.trim().split(/\s+/)[0] ?? name;
}

function formatDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}

function formatPhone(digits: string) {
  return digits.length === 11
    ? `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`
    : `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
}

function contactMessage(lead: AdminCoachingApplication) {
  return `Oi ${firstName(lead.name)}, aqui é o Renato Santiago, do Hora do Treino! Recebi sua aplicação para a consultoria e li suas respostas. Podemos conversar sobre o seu objetivo?`;
}

function premiumMessage(lead: AdminCoachingApplication) {
  return `Oi ${firstName(lead.name)}, aqui é o Renato! Li suas respostas com atenção. Neste momento, acho que o melhor caminho pra você é começar pelo Premium do Hora do Treino: o treino é montado com o meu método e evolui com você. Quer que eu te mande como funciona?`;
}

export function AdminCoachingCrm() {
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tempFilter, setTempFilter] = useState<CoachingTemperature | "todos">("todos");
  const [savingOpen, setSavingOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchWithAuth("/api/admin/coaching");
      const result = await parseJsonResponse<{ success: boolean; data?: Payload; error?: string }>(response);
      if (!response.ok || !result.data) throw new Error(result.error ?? "Erro ao carregar.");
      setData(result.data);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao carregar.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function patch(body: Record<string, unknown>) {
    const response = await fetchWithAuth("/api/admin/coaching", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const result = await parseJsonResponse<{ success: boolean; data?: Record<string, unknown>; error?: string }>(response);
    if (!response.ok || !result.success) throw new Error(result.error ?? "Não foi possível salvar.");
    return result.data ?? {};
  }

  async function updateLead(id: string, body: Record<string, unknown>) {
    const saved = await patch({ id, ...body });
    setData((prev) =>
      prev ? { ...prev, applications: prev.applications.map((a) => (a.id === id ? { ...a, ...saved } as AdminCoachingApplication : a)) } : prev
    );
  }

  async function toggleOpen() {
    if (!data || savingOpen) return;
    setSavingOpen(true);
    try {
      await patch({ applications_open: !data.open });
      setData({ ...data, open: !data.open });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSavingOpen(false);
    }
  }

  const filtered = useMemo(
    () => (data?.applications ?? []).filter((a) => tempFilter === "todos" || a.temperature === tempFilter),
    [data, tempFilter]
  );

  const stats = useMemo(() => {
    const apps = data?.applications ?? [];
    const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    return {
      newThisWeek: apps.filter((a) => new Date(a.created_at).getTime() >= weekAgo).length,
      hotUntouched: apps.filter((a) => a.status === "nova" && a.temperature === "quente").length,
      students: apps.filter((a) => a.status === "aluno").length
    };
  }, [data]);

  const selected = data?.applications.find((a) => a.id === selectedId) ?? null;

  if (loading && !data) return <p className="text-sm text-white/60">Carregando leads...</p>;
  if (error && !data) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-red-300">{error}</p>
        <button type="button" onClick={load} className="rounded-xl border border-white/15 px-4 py-2 text-sm text-white">
          Tentar de novo
        </button>
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(["todos", "quente", "morno", "frio"] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTempFilter(t)}
              className={clsx(
                "min-h-10 rounded-full border px-4 text-[13px] font-medium",
                tempFilter === t ? "border-primary bg-primary/15 text-white" : "border-white/12 text-white/65 hover:text-white"
              )}
            >
              {t === "todos" ? "Todos" : COACHING_TEMPERATURE_LABELS[t]}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <span className={clsx("rounded-full px-3 py-1.5 text-xs font-semibold", data.open ? "bg-primary/15 text-primary" : "bg-white/10 text-white/60")}>
            {data.open ? "● Inscrições abertas" : "● Inscrições fechadas (lista de espera)"}
          </span>
          <button
            type="button"
            onClick={toggleOpen}
            disabled={savingOpen}
            className="min-h-10 rounded-xl border border-white/15 px-4 text-[13px] text-white hover:bg-white/[0.04] disabled:opacity-50"
          >
            {data.open ? "Fechar inscrições" : "Abrir inscrições"}
          </button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Aplicações nos últimos 7 dias" value={stats.newThisWeek} />
        <Stat label="Leads quentes sem contato" value={stats.hotUntouched} tone="text-emerald-300" />
        <Stat label="Alunos" value={stats.students} />
      </div>

      {error ? <p className="text-sm text-red-300">{error}</p> : null}

      <div className="overflow-x-auto pb-2">
        <div className="grid min-w-[1100px] grid-cols-5 gap-3">
          {COACHING_STATUSES.map((status) => {
            const items = filtered.filter((a) => a.status === status);
            return (
              <div key={status} className="flex min-h-[320px] flex-col gap-2.5 rounded-2xl border border-white/8 bg-black/20 p-3">
                <p className="text-[13px] font-semibold text-white">
                  {COACHING_STATUS_LABELS[status]} <span className="font-normal text-white/45">{items.length}</span>
                </p>
                {items.map((lead) => (
                  <button
                    key={lead.id}
                    type="button"
                    onClick={() => setSelectedId(lead.id)}
                    className={clsx(
                      "flex flex-col gap-1.5 rounded-xl border bg-white/[0.03] p-3 text-left transition hover:border-primary/40",
                      selectedId === lead.id ? "border-primary/60" : "border-white/8"
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-semibold text-white">{lead.name}</span>
                      <span className={clsx("shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase", TEMP_STYLE[lead.temperature])}>
                        {COACHING_TEMPERATURE_LABELS[lead.temperature]}
                      </span>
                    </div>
                    <span className="text-xs text-white/60">
                      {coachingAnswerLabel("monthly_budget", lead.answers.monthly_budget as string)} ·{" "}
                      {coachingAnswerLabel("start_when", lead.answers.start_when as string)}
                    </span>
                    <div className="flex flex-wrap gap-1.5 text-[10.5px]">
                      <span className="rounded-full bg-white/8 px-2 py-0.5 text-white/60">{lead.source === "app" ? "App" : "Site"}</span>
                      {lead.premium?.active ? (
                        <span className="rounded-full bg-amber-400/15 px-2 py-0.5 font-semibold text-amber-300">
                          Premium{lead.premium.source ? ` · ${PREMIUM_SOURCE_LABELS[lead.premium.source] ?? lead.premium.source}` : ""}
                        </span>
                      ) : null}
                      {lead.total_workouts !== null ? (
                        <span className="rounded-full bg-white/8 px-2 py-0.5 text-white/60">{lead.total_workouts} treinos</span>
                      ) : null}
                      {lead.answers.waitlist ? <span className="rounded-full bg-white/8 px-2 py-0.5 text-white/60">Lista de espera</span> : null}
                    </div>
                    <span className="text-[11px] text-white/40">{formatDate(lead.created_at)}</span>
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>

      {selected ? <LeadDetail key={selected.id} lead={selected} onClose={() => setSelectedId(null)} onUpdate={updateLead} /> : null}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className="rounded-2xl border border-white/8 bg-white/[0.03] p-4">
      <p className="text-xs text-white/55">{label}</p>
      <p className={clsx("mt-1 text-2xl font-bold text-white", tone)}>{value}</p>
    </div>
  );
}

function LeadDetail({
  lead,
  onClose,
  onUpdate
}: {
  lead: AdminCoachingApplication;
  onClose: () => void;
  onUpdate: (id: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [notes, setNotes] = useState(lead.admin_notes ?? "");
  const [lostReason, setLostReason] = useState(lead.lost_reason ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function save(body: Record<string, unknown>) {
    setSaving(true);
    setMessage(null);
    try {
      await onUpdate(lead.id, body);
      setMessage("Salvo.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }

  const answerRows = [
    ...(lead.source === "site"
      ? [
          { label: "Objetivo", value: coachingAnswerLabel("site_goal", lead.answers.site_goal as string) },
          { label: "Local", value: coachingAnswerLabel("site_location", lead.answers.site_location as string) },
          { label: "Dias por semana", value: coachingAnswerLabel("site_days", lead.answers.site_days as string) }
        ]
      : []),
    ...COACHING_QUESTIONS.map((q) => ({
      label: q.title,
      value: coachingAnswerLabel(q.id, lead.answers[q.id] as string | string[] | undefined)
    }))
  ];

  return (
    <div className="rounded-[24px] border border-primary/25 bg-white/[0.03] p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-xl font-semibold text-white">{lead.name}</h3>
          <p className="mt-1 text-sm text-white/60">
            {formatPhone(lead.whatsapp)}
            {lead.email ? ` · ${lead.email}` : ""}
            {lead.best_contact_time ? ` · prefere ${lead.best_contact_time}` : ""}
          </p>
          <p className="mt-1 text-xs text-white/45">
            Nota {lead.score}/100 · aplicou em {formatDate(lead.created_at)}
            {lead.contacted_at ? ` · contatado em ${formatDate(lead.contacted_at)}` : ""}
            {lead.last_workout_at ? ` · último treino ${formatDate(lead.last_workout_at)}` : ""}
          </p>
        </div>
        <button type="button" onClick={onClose} className="min-h-10 rounded-xl border border-white/12 px-3 text-sm text-white/70">
          Fechar
        </button>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <a
          href={buildWhatsappLink(lead.whatsapp, contactMessage(lead))}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            if (lead.status === "nova") save({ status: "em_conversa" });
            else save({ mark_contacted: true });
          }}
          className="inline-flex min-h-11 items-center rounded-xl bg-[#25D366] px-4 text-sm font-bold text-[#05200f]"
        >
          Chamar no WhatsApp
        </a>
        <a
          href={buildWhatsappLink(lead.whatsapp, premiumMessage(lead))}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center rounded-xl border border-amber-400/40 px-4 text-sm font-semibold text-amber-300"
        >
          Oferecer Premium
        </a>
      </div>

      <LeadProtocols applicationId={lead.id} onBecameStudent={() => void onUpdate(lead.id, { status: "aluno" }).catch(() => undefined)} />

      <div className="mt-5 grid gap-6 lg:grid-cols-2">
        <dl className="space-y-3">
          {answerRows.map((row) => (
            <div key={row.label}>
              <dt className="text-xs text-white/50">{row.label}</dt>
              <dd className="text-sm text-white">{row.value}</dd>
            </div>
          ))}
        </dl>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="lead-status" className="text-xs text-white/50">
              Etapa
            </label>
            <select
              id="lead-status"
              value={lead.status}
              disabled={saving}
              onChange={(e) => save({ status: e.target.value as CoachingStatus })}
              className="min-h-11 w-full rounded-xl border border-white/12 bg-black/40 px-3 text-sm text-white"
            >
              {COACHING_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {COACHING_STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </div>

          {lead.status === "perdida" ? (
            <div className="space-y-1.5">
              <label htmlFor="lead-lost" className="text-xs text-white/50">
                Motivo da perda
              </label>
              <input
                id="lead-lost"
                value={lostReason}
                onChange={(e) => setLostReason(e.target.value)}
                onBlur={() => lostReason !== (lead.lost_reason ?? "") && save({ lost_reason: lostReason })}
                placeholder="Ex.: preço, sumiu, sem tempo"
                className="min-h-11 w-full rounded-xl border border-white/12 bg-black/40 px-3 text-sm text-white"
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label htmlFor="lead-notes" className="text-xs text-white/50">
              Anotações (só você vê)
            </label>
            <textarea
              id="lead-notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={6}
              className="w-full rounded-xl border border-white/12 bg-black/40 p-3 text-sm text-white"
            />
            <button
              type="button"
              disabled={saving || notes === (lead.admin_notes ?? "")}
              onClick={() => save({ admin_notes: notes })}
              className="min-h-10 rounded-xl bg-primary px-4 text-sm font-semibold text-black disabled:opacity-40"
            >
              Salvar anotações
            </button>
          </div>
          {message ? <p className="text-xs text-white/60">{message}</p> : null}
        </div>
      </div>
    </div>
  );
}

/** Treinos já montados para o lead e o botão para montar um novo. */
function LeadProtocols({ applicationId, onBecameStudent }: { applicationId: string; onBecameStudent: () => void }) {
  const router = useRouter();
  const [data, setData] = useState<{ protocols: ProtocolSummary[]; sources: ProtocolSummary[] } | null>(null);
  const [sourceId, setSourceId] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const response = await fetchWithAuth(`/api/admin/coaching/protocols?application_id=${applicationId}`);
        const result = await parseJsonResponse<{ data?: typeof data; error?: string }>(response);
        if (!response.ok || !result.data) throw new Error(result.error ?? "Não foi possível carregar os treinos.");
        if (active) setData(result.data);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "Não foi possível carregar os treinos.");
      }
    })();
    return () => {
      active = false;
    };
  }, [applicationId]);

  async function create() {
    setCreating(true);
    setError(null);
    try {
      const response = await fetchWithAuth("/api/admin/coaching/protocols", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ application_id: applicationId, source_id: sourceId || undefined })
      });
      const result = await parseJsonResponse<{ data?: { id: string }; error?: string }>(response);
      if (!response.ok || !result.data) throw new Error(result.error ?? "Não foi possível criar o treino.");
      router.push(`/admin/consultoria/protocolo/${result.data.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível criar o treino.");
      setCreating(false);
    }
  }

  const templates = data?.sources.filter((s) => s.kind === "template") ?? [];
  const students = data?.sources.filter((s) => s.kind === "coaching") ?? [];

  return (
    <div className="mt-5 space-y-3">
    <div className="space-y-3 rounded-2xl border border-white/10 bg-black/20 p-4">
      <h4 className="text-sm font-semibold text-white">Treinos</h4>
      {data?.protocols.map((p) => (
        <Link
          key={p.id}
          href={`/admin/consultoria/protocolo/${p.id}`}
          className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-white hover:border-primary/40"
        >
          <span className="min-w-0 truncate font-semibold">{p.title}</span>
          <span className="shrink-0 text-xs text-white/55">
            {p.workouts === 1 ? "1 treino" : `${p.workouts} treinos`} · salvo em {formatDate(p.updated_at)}
          </span>
        </Link>
      ))}
      <div className="flex flex-wrap gap-2">
        {data?.sources.length ? (
          <select
            aria-label="Começar de"
            value={sourceId}
            onChange={(e) => setSourceId(e.target.value)}
            className="min-h-11 min-w-[200px] flex-1 rounded-xl border border-white/15 bg-[#0b0b0b] px-3 text-sm text-white sm:max-w-sm"
          >
            <option value="">Começar do zero</option>
            {templates.length ? (
              <optgroup label="Modelos">
                {templates.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {students.length ? (
              <optgroup label="Copiar de um aluno">
                {students.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.student ? `${s.student} · ${s.title}` : s.title}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </select>
        ) : null}
        <button type="button" disabled={creating || !data} onClick={create} className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black disabled:opacity-40">
          {creating ? "Criando..." : data?.protocols.length ? "Montar outro treino" : "Montar treino"}
        </button>
      </div>
      {error ? <p className="text-xs text-red-300">{error}</p> : null}
    </div>
    {data ? <AdminCoachingStudent applicationId={applicationId} protocols={data.protocols} onBecameStudent={onBecameStudent} /> : null}
    </div>
  );
}
