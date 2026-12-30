"use client";

import clsx from "clsx";
import { X } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProtocolSummary } from "@/app/api/admin/coaching/protocols/route";
import type { AdminCoachingApplication } from "@/app/api/admin/coaching/route";
import { AdminCoachingPaymentBlock } from "@/components/admin-coaching-payment";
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
import {
  studentSituation,
  studentsNeedingAttention,
  type CoachingStudentRow,
  type StudentAlert,
  type StudentSituation
} from "@/lib/coaching-students";

// Consultoria no admin, em duas abas:
//   Alunos = "Precisa de você" + lista com plano, treino e frequência
//   Leads  = aplicações, com filtro por etapa
// A ficha abre ao lado da lista (no celular, por cima).

type Payload = { open: boolean; today: string; applications: AdminCoachingApplication[]; students: CoachingStudentRow[] };
type Tab = "alunos" | "leads";
type LeadFilter = "todos" | "nova" | "em_conversa" | "aprovada" | "perdida";

const TEMP_TEXT: Record<CoachingTemperature, string> = {
  quente: "text-emerald-300",
  morno: "text-amber-300",
  frio: "text-sky-300"
};

const SITUATION_TEXT: Record<StudentSituation["tone"], string> = {
  ok: "text-emerald-300",
  warn: "text-amber-300",
  bad: "text-red-300",
  muted: "text-white/65"
};

const LEAD_FILTERS: { value: LeadFilter; label: string }[] = [
  { value: "todos", label: "Todos" },
  { value: "nova", label: "Novos" },
  { value: "em_conversa", label: "Em conversa" },
  { value: "aprovada", label: "Falta pagar" },
  { value: "perdida", label: "Perdidos" }
];

const STAGE_SHORT: Record<CoachingStatus, string> = {
  nova: "Novo",
  em_conversa: "Em conversa",
  aprovada: "Falta pagar",
  aluno: "Aluno",
  perdida: "Perdido"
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

/** "2027-03-12" → "12/03/27". Sem fuso: é só a data. */
function formatDay(day: string | null) {
  if (!day) return "—";
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year.slice(2)}`;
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

function accountMessage(lead: AdminCoachingApplication) {
  return `Oi ${firstName(lead.name)}, aqui é o Renato! Para eu liberar seu treino, crie sua conta no app por este link: ${window.location.origin}/criar-conta?aplicacao=${lead.id}`;
}

/** Botão certo para cada pendência: resolver na ficha ou chamar no WhatsApp. */
function alertAction(student: CoachingStudentRow, alert: StudentAlert): { label: string; whatsapp?: string } {
  const name = firstName(student.name);
  switch (alert.kind) {
    case "no_workout":
      return { label: "Montar treino" };
    case "workout_expired":
    case "workout_ending":
      return { label: "Trocar treino" };
    case "renewed":
      return { label: "Atualizar plano" };
    case "charging_after_end":
    case "refunded":
    case "payment_stopped":
      return { label: "Ver pagamento" };
    case "payment_failed":
      return {
        label: "Avisar no WhatsApp",
        whatsapp: `Oi ${name}, aqui é o Renato! A cobrança da consultoria deste mês não passou no seu cartão. Pode conferir o limite ou se o cartão ainda vale? Se precisar trocar o cartão, me avisa por aqui.`
      };
    case "plan_expired":
      return {
        label: "Falar de renovação",
        whatsapp: `Oi ${name}, aqui é o Renato! Seu plano da consultoria terminou. Vamos continuar juntos?`
      };
    case "plan_ending":
      return {
        label: "Falar de renovação",
        whatsapp: `Oi ${name}, aqui é o Renato! Seu plano da consultoria está terminando. Quer renovar para não perder a vaga?`
      };
    case "idle":
      return {
        label: "Chamar no WhatsApp",
        whatsapp: `Oi ${name}, aqui é o Renato! Vi que faz uns dias que você não treina. Está tudo bem? Quer que eu ajuste alguma coisa no treino?`
      };
  }
}

const chipClass = (active: boolean) =>
  clsx(
    "min-h-10 shrink-0 rounded-full border px-4 text-[13.5px]",
    active ? "border-primary bg-primary/15 font-semibold text-white" : "border-white/20 text-white/80 hover:text-white"
  );
const th = "px-4 py-2.5 text-left text-[12.5px] font-semibold text-white/65";
const td = "px-4 py-3 text-sm text-white";
const outlineButton =
  "flex min-h-11 items-center justify-center rounded-xl border border-white/20 px-3 text-sm font-semibold text-white hover:bg-white/[0.05]";

export function AdminCoachingCrm() {
  const [data, setData] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showEnded, setShowEnded] = useState(false);
  const [leadFilter, setLeadFilter] = useState<LeadFilter>("todos");
  const [savingOpen, setSavingOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetchWithAuth("/api/admin/coaching");
      const result = await parseJsonResponse<{ success: boolean; data?: Payload; error?: string }>(response);
      if (!response.ok || !result.data) throw new Error(result.error ?? "Erro ao carregar.");
      setData(result.data);
      return result.data;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erro ao carregar.");
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  // Ao voltar da montagem do treino (?ficha=...), reabre a mesma ficha.
  useEffect(() => {
    let active = true;
    void load().then((payload) => {
      if (!active || !payload) return;
      const requested = new URLSearchParams(window.location.search).get("ficha");
      const isStudent = payload.students.some((s) => s.application_id === requested);
      if (requested && (isStudent || payload.applications.some((a) => a.id === requested))) {
        setSelectedId(requested);
        setTab(isStudent ? "alunos" : "leads");
        if (payload.students.find((s) => s.application_id === requested)?.phase === "ended") setShowEnded(true);
      } else {
        setTab(payload.students.some((s) => s.phase !== "ended") ? "alunos" : "leads");
      }
    });
    return () => {
      active = false;
    };
  }, [load]);

  function select(id: string | null) {
    setSelectedId(id);
    window.history.replaceState(window.history.state, "", id ? `?ficha=${id}` : window.location.pathname);
  }

  function changeTab(next: Tab) {
    setTab(next);
    select(null);
  }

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

  /** Recarrega sem piscar a tela; se o lead virou aluno, acompanha para a outra aba. */
  async function refresh() {
    const payload = await load();
    if (payload && selectedId) {
      const student = payload.students.find((s) => s.application_id === selectedId);
      setTab(student ? "alunos" : "leads");
      if (student?.phase === "ended") setShowEnded(true);
    }
  }

  async function updateLead(id: string, body: Record<string, unknown>) {
    const saved = await patch({ id, ...body });
    setData((prev) =>
      prev ? { ...prev, applications: prev.applications.map((a) => (a.id === id ? ({ ...a, ...saved } as AdminCoachingApplication) : a)) } : prev
    );
    // Entrar ou sair da etapa "Alunos" muda as listas.
    if (body.status !== undefined) await refresh();
  }

  async function toggleOpen() {
    if (!data || savingOpen) return;
    setSavingOpen(true);
    try {
      await patch({ applications_open: !data.open });
      setData((prev) => (prev ? { ...prev, open: !data.open } : prev));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Não foi possível salvar.");
    } finally {
      setSavingOpen(false);
    }
  }

  const students = useMemo(() => data?.students ?? [], [data]);
  const leads = useMemo(() => {
    const studentIds = new Set(students.map((s) => s.application_id));
    // Novos primeiro e, em cada etapa, a maior nota.
    const order: CoachingStatus[] = ["nova", "em_conversa", "aprovada", "aluno", "perdida"];
    return (data?.applications ?? [])
      .filter((a) => !studentIds.has(a.id))
      .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.score - a.score);
  }, [data, students]);

  if (loading && !data) return <p className="text-sm text-white/65">Carregando consultoria...</p>;
  if (!data || !tab) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-red-300">{error ?? "Não foi possível carregar."}</p>
        <button type="button" onClick={() => void load().then((p) => p && setTab("alunos"))} className={outlineButton}>
          Tentar de novo
        </button>
      </div>
    );
  }

  const current = students.filter((s) => s.phase !== "ended");
  const ended = students.filter((s) => s.phase === "ended");
  const openLeads = leads.filter((l) => l.status !== "perdida");
  const selected = data.applications.find((a) => a.id === selectedId) ?? null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-x-7 gap-y-3">
          <h1 className="text-[28px] font-bold leading-tight text-white">Consultoria</h1>
          <div role="group" aria-label="Alunos ou leads" className="flex gap-1 rounded-2xl bg-white/[0.06] p-1">
            {(
              [
                ["alunos", "Alunos", current.length],
                ["leads", "Leads", openLeads.length]
              ] as const
            ).map(([value, label, count]) => (
              <button
                key={value}
                type="button"
                aria-pressed={tab === value}
                onClick={() => changeTab(value)}
                className={clsx(
                  "flex min-h-11 items-center gap-2 rounded-xl px-5 text-[15px] font-bold",
                  tab === value ? "bg-primary text-black" : "text-white/80 hover:text-white"
                )}
              >
                {label} <span className="font-semibold">{count}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className={clsx("text-sm font-semibold", data.open ? "text-primary" : "text-white/65")}>
            {data.open ? "Inscrições abertas" : "Inscrições fechadas"}
          </span>
          <button type="button" onClick={toggleOpen} disabled={savingOpen} className={clsx(outlineButton, "px-4 disabled:opacity-50")}>
            {data.open ? "Fechar" : "Abrir"}
          </button>
        </div>
      </div>

      {error ? <p className="text-sm text-red-300">{error}</p> : null}

      <div className={clsx("grid items-start gap-5", selected && "xl:grid-cols-[minmax(0,1fr)_420px]")}>
        {tab === "alunos" ? (
          <StudentsOverview
            students={showEnded ? ended : current}
            attention={showEnded ? [] : studentsNeedingAttention(students, data.today)}
            today={data.today}
            currentCount={current.length}
            endedCount={ended.length}
            showEnded={showEnded}
            onShowEnded={(value) => {
              setShowEnded(value);
              select(null);
            }}
            selectedId={selectedId}
            compact={Boolean(selected)}
            onSelect={select}
          />
        ) : (
          <LeadsList leads={leads} filter={leadFilter} onFilter={setLeadFilter} selectedId={selectedId} compact={Boolean(selected)} onSelect={select} />
        )}

        {selected ? (
          <LeadDetail
            key={selected.id}
            lead={selected}
            isStudent={students.some((s) => s.application_id === selected.id)}
            onClose={() => select(null)}
            onUpdate={updateLead}
            onChanged={() => void refresh()}
          />
        ) : null}
      </div>
    </div>
  );
}

function StudentsOverview({
  students,
  attention,
  today,
  currentCount,
  endedCount,
  showEnded,
  onShowEnded,
  selectedId,
  compact,
  onSelect
}: {
  students: CoachingStudentRow[];
  attention: { student: CoachingStudentRow; alerts: StudentAlert[] }[];
  today: string;
  currentCount: number;
  endedCount: number;
  showEnded: boolean;
  onShowEnded: (value: boolean) => void;
  selectedId: string | null;
  /** Com a ficha aberta ao lado, a lista mostra só o essencial. */
  compact: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-6">
      {attention.length ? (
        <section aria-labelledby="precisa-de-voce" className="space-y-3">
          <h2 id="precisa-de-voce" className="text-[17px] font-bold text-white">
            Precisa de você
          </h2>
          <ul className={clsx("grid gap-2.5", !compact && "lg:grid-cols-2")}>
            {attention.map(({ student, alerts }) => {
              const action = alertAction(student, alerts[0]);
              const actionClass = "flex min-h-11 shrink-0 items-center rounded-xl px-4 text-sm font-bold";
              return (
                <li key={student.application_id} className="flex items-center justify-between gap-3 rounded-2xl bg-white/[0.05] py-3 pl-4 pr-3">
                  <button type="button" onClick={() => onSelect(student.application_id)} className="min-h-11 min-w-0 flex-1 text-left">
                    <span className="block truncate text-[15px] font-bold text-white">{student.name}</span>
                    <span className="block text-[13.5px] text-amber-300">{alerts.map((a) => a.text).join(". ")}</span>
                  </button>
                  {action.whatsapp ? (
                    <a
                      href={buildWhatsappLink(student.whatsapp, action.whatsapp)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={clsx(actionClass, "border border-primary text-primary hover:bg-primary/10")}
                    >
                      {action.label}
                    </a>
                  ) : (
                    <button type="button" onClick={() => onSelect(student.application_id)} className={clsx(actionClass, "bg-primary text-black")}>
                      {action.label}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <section aria-labelledby="todos-alunos" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="todos-alunos" className="text-[17px] font-bold text-white">
            {showEnded ? "Alunos encerrados" : "Todos os alunos"}
          </h2>
          <div role="group" aria-label="Filtro de alunos" className="flex gap-1.5">
            <button type="button" aria-pressed={!showEnded} onClick={() => onShowEnded(false)} className={chipClass(!showEnded)}>
              Ativos {currentCount}
            </button>
            <button type="button" aria-pressed={showEnded} onClick={() => onShowEnded(true)} className={chipClass(showEnded)}>
              Encerrados {endedCount}
            </button>
          </div>
        </div>
        {students.length ? (
          <div className="overflow-x-auto rounded-2xl bg-white/[0.035]">
            <table className="w-full border-collapse">
              <thead>
                <tr className="border-b border-white/15">
                  <th scope="col" className={th}>Aluno</th>
                  <th scope="col" className={th}>Situação</th>
                  {!compact ? <th scope="col" className={th}>Últimos 7 dias</th> : null}
                  <th scope="col" className={th}>Último treino</th>
                  {!compact ? (
                    <>
                      <th scope="col" className={th}>Treino vale até</th>
                      <th scope="col" className={th}>Plano vale até</th>
                    </>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {students.map((student) => {
                  const situation = studentSituation(student, today);
                  return (
                    <tr
                      key={student.application_id}
                      onClick={() => onSelect(student.application_id)}
                      className={clsx(
                        "cursor-pointer border-b border-white/[0.08] last:border-b-0",
                        selectedId === student.application_id ? "bg-primary/15" : "hover:bg-white/[0.04]"
                      )}
                    >
                      <th scope="row" className="p-0 text-left">
                        <button type="button" className="min-h-12 w-full px-4 text-left text-sm font-bold text-white">
                          {student.name}
                        </button>
                      </th>
                      <td className={clsx(td, "whitespace-nowrap font-semibold", SITUATION_TEXT[situation.tone])}>{situation.label}</td>
                      {!compact ? (
                        <td className={td}>{student.trainings_last_7_days === 1 ? "1 treino" : `${student.trainings_last_7_days} treinos`}</td>
                      ) : null}
                      <td className={clsx(td, "whitespace-nowrap")}>
                        {student.last_training_day ? (student.last_training_day === today ? "Hoje" : formatDay(student.last_training_day)) : "Nenhum"}
                      </td>
                      {!compact ? (
                        <>
                          <td className={td}>{formatDay(student.workout_ends_on)}</td>
                          <td className={td}>{formatDay(student.plan_ends_on)}</td>
                        </>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="rounded-2xl bg-white/[0.035] p-5 text-sm text-white/70">
            {showEnded
              ? "Nenhuma consultoria encerrada."
              : "Nenhum aluno ainda. Abra um lead, monte o treino e libere no app: ele aparece aqui."}
          </p>
        )}
      </section>
    </div>
  );
}

function LeadsList({
  leads,
  filter,
  onFilter,
  selectedId,
  compact,
  onSelect
}: {
  leads: AdminCoachingApplication[];
  filter: LeadFilter;
  onFilter: (filter: LeadFilter) => void;
  selectedId: string | null;
  compact: boolean;
  onSelect: (id: string) => void;
}) {
  // "Todos" não inclui os perdidos, para a lista mostrar só quem ainda pode fechar.
  const matches = (lead: AdminCoachingApplication, value: LeadFilter) =>
    value === "todos" ? lead.status !== "perdida" : lead.status === value;
  const visible = leads.filter((lead) => matches(lead, filter));

  return (
    <div className="min-w-0 space-y-3.5">
      <div role="group" aria-label="Etapa" className="flex gap-1.5 overflow-x-auto pb-1">
        {LEAD_FILTERS.map((option) => (
          <button key={option.value} type="button" aria-pressed={filter === option.value} onClick={() => onFilter(option.value)} className={chipClass(filter === option.value)}>
            {option.label} {leads.filter((lead) => matches(lead, option.value)).length}
          </button>
        ))}
      </div>
      {visible.length ? (
        <div className="overflow-x-auto rounded-2xl bg-white/[0.035]">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-white/15">
                <th scope="col" className={th}>Lead</th>
                <th scope="col" className={th}>Nota</th>
                <th scope="col" className={th}>Orçamento por mês</th>
                {!compact ? <th scope="col" className={th}>Quer começar</th> : null}
                <th scope="col" className={th}>Etapa</th>
                {!compact ? <th scope="col" className={th}>Chegou</th> : null}
              </tr>
            </thead>
            <tbody>
              {visible.map((lead) => (
                <tr
                  key={lead.id}
                  onClick={() => onSelect(lead.id)}
                  className={clsx(
                    "cursor-pointer border-b border-white/[0.08] last:border-b-0",
                    selectedId === lead.id ? "bg-primary/15" : "hover:bg-white/[0.04]"
                  )}
                >
                  <th scope="row" className="p-0 text-left">
                    <button type="button" className="min-h-12 w-full px-4 py-1.5 text-left text-sm font-bold text-white">
                      {lead.name}
                      {lead.premium?.active || lead.answers.waitlist || !lead.has_account ? (
                        <span className="block text-xs font-semibold text-amber-300">
                          {[lead.premium?.active ? "Já é Premium" : null, !lead.has_account ? "Sem conta no app" : null, lead.answers.waitlist ? "Lista de espera" : null].filter(Boolean).join(", ")}
                        </span>
                      ) : null}
                    </button>
                  </th>
                  <td className={clsx(td, "font-semibold", TEMP_TEXT[lead.temperature])}>{COACHING_TEMPERATURE_LABELS[lead.temperature]}</td>
                  <td className={td}>{coachingAnswerLabel("monthly_budget", lead.answers.monthly_budget as string)}</td>
                  {!compact ? <td className={td}>{coachingAnswerLabel("start_when", lead.answers.start_when as string)}</td> : null}
                  <td className={clsx(td, "whitespace-nowrap")}>{STAGE_SHORT[lead.status]}</td>
                  {!compact ? <td className={td}>{formatDate(lead.created_at)}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-2xl bg-white/[0.035] p-5 text-sm text-white/70">Nenhum lead nesta etapa.</p>
      )}
    </div>
  );
}

/** Ficha do lead ou aluno: ao lado da lista no computador, por cima dela no celular. */
function LeadDetail({
  lead,
  isStudent,
  onClose,
  onUpdate,
  onChanged
}: {
  lead: AdminCoachingApplication;
  isStudent: boolean;
  onClose: () => void;
  onUpdate: (id: string, body: Record<string, unknown>) => Promise<void>;
  onChanged: () => void;
}) {
  const [notes, setNotes] = useState(lead.admin_notes ?? "");
  const [lostReason, setLostReason] = useState(lead.lost_reason ?? "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Para lead, a parte de treino só abre em "Tornar aluno".
  const [showTraining, setShowTraining] = useState(isStudent);
  // Pagou agora: o bloco do treino recarrega para já sugerir os 3 meses.
  const [paymentVersion, setPaymentVersion] = useState(0);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (isStudent) setShowTraining(true);
  }, [isStudent]);

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, []);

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
    ...(lead.answers.site_goal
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

  const answers = (
    <dl className="space-y-3">
      {answerRows.map((row) => (
        <div key={row.label}>
          <dt className="text-[12.5px] text-white/65">{row.label}</dt>
          <dd className="text-sm text-white">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
  const field = "min-h-11 w-full rounded-xl border border-white/20 bg-[#0b0b0b] px-3 text-sm text-white focus:border-primary/60 focus:outline-none";

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-label={`Ficha de ${lead.name}`}
      className="fixed inset-0 z-50 space-y-4 overflow-y-auto bg-[#0b0d0b] p-5 focus:outline-none xl:sticky xl:inset-auto xl:top-6 xl:z-auto xl:max-h-[calc(100vh-3rem)] xl:rounded-[22px] xl:bg-white/[0.05]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[21px] font-bold leading-tight text-white">{lead.name}</h2>
          <p className="mt-1 text-[13.5px] text-white/70">
            {formatPhone(lead.whatsapp)}
            {lead.best_contact_time ? `, prefere ${lead.best_contact_time}` : ""}
          </p>
          {lead.email ? <p className="break-words text-[13.5px] text-white/70">{lead.email}</p> : null}
          <p className="mt-1 text-[12.5px] text-white/65">
            {[
              `Chegou em ${formatDate(lead.created_at)} pelo ${lead.source === "app" ? "app" : "site"}`,
              `nota ${lead.score}`,
              lead.total_workouts !== null ? (lead.total_workouts === 1 ? "1 treino no app" : `${lead.total_workouts} treinos no app`) : null,
              lead.premium?.active
                ? `Premium${lead.premium.source ? ` (${PREMIUM_SOURCE_LABELS[lead.premium.source] ?? lead.premium.source})` : ""}`
                : null
            ]
              .filter(Boolean)
              .join(", ")}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Fechar ficha" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white/[0.08] text-white hover:bg-white/[0.14]">
          <X className="h-5 w-5" />
        </button>
      </div>

      <a
        href={buildWhatsappLink(lead.whatsapp, isStudent ? `Oi ${firstName(lead.name)}, aqui é o Renato!` : contactMessage(lead))}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => {
          if (isStudent) return;
          if (lead.status === "nova") save({ status: "em_conversa" });
          else save({ mark_contacted: true });
        }}
        className="flex min-h-12 items-center justify-center rounded-[14px] bg-primary text-[15px] font-bold text-black"
      >
        Chamar no WhatsApp
      </a>

      {!lead.has_account ? (
        <div className="space-y-3 rounded-2xl border border-amber-300/30 bg-amber-300/10 p-4">
          <p className="text-[13.5px] leading-5 text-white/85">
            <b className="text-white">Falta criar a conta no app.</b>{" "}
            {lead.answers.uses_app === true
              ? "Disse que já usa o app, mas não achei conta com este e-mail. Confirme com a pessoa qual e-mail ela usa."
              : "Sem a conta, você ainda não consegue liberar o treino."}
          </p>
          <a href={buildWhatsappLink(lead.whatsapp, accountMessage(lead))} target="_blank" rel="noopener noreferrer" className={outlineButton}>
            Enviar link da conta no WhatsApp
          </a>
        </div>
      ) : null}

      {!isStudent ? (
        <div className="grid grid-cols-2 gap-2">
          <button type="button" aria-expanded={showTraining} onClick={() => setShowTraining((open) => !open)} className={outlineButton}>
            Tornar aluno
          </button>
          <a href={buildWhatsappLink(lead.whatsapp, premiumMessage(lead))} target="_blank" rel="noopener noreferrer" className={outlineButton}>
            Oferecer Premium
          </a>
        </div>
      ) : null}

      <AdminCoachingPaymentBlock applicationId={lead.id} firstName={firstName(lead.name)} whatsapp={lead.whatsapp} onChanged={() => { setPaymentVersion((v) => v + 1); onChanged(); }} />

      {showTraining || isStudent ? <LeadProtocols key={paymentVersion} applicationId={lead.id} onChanged={onChanged} /> : null}

      <label className="block space-y-1.5 text-[12.5px] text-white/65">
        <span>Etapa</span>
        <select value={lead.status} disabled={saving} onChange={(e) => save({ status: e.target.value as CoachingStatus })} className={field}>
          {COACHING_STATUSES.map((s) => (
            <option key={s} value={s}>
              {COACHING_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
      </label>
      {lead.status === "perdida" ? (
        <label className="block space-y-1.5 text-[12.5px] text-white/65">
          <span>Motivo da perda</span>
          <input
            value={lostReason}
            onChange={(e) => setLostReason(e.target.value)}
            onBlur={() => lostReason !== (lead.lost_reason ?? "") && save({ lost_reason: lostReason })}
            placeholder="Ex.: preço, sumiu, sem tempo"
            className={field}
          />
        </label>
      ) : null}

      {isStudent ? (
        <details className="rounded-2xl border border-white/10 px-4 py-1">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-white">Respostas da aplicação</summary>
          <div className="pb-4 pt-1">{answers}</div>
        </details>
      ) : (
        answers
      )}

      <div className="space-y-2">
        <label className="block space-y-1.5 text-[12.5px] text-white/65">
          <span>Anotações, só você vê</span>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} className={clsx(field, "py-2.5")} />
        </label>
        {notes !== (lead.admin_notes ?? "") ? (
          <button type="button" disabled={saving} onClick={() => save({ admin_notes: notes })} className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black disabled:opacity-40">
            Salvar anotações
          </button>
        ) : null}
        {message ? (
          <p role="status" className="text-[13px] text-white/75">
            {message}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Treinos já montados para o lead e o botão para montar um novo. */
function LeadProtocols({ applicationId, onChanged }: { applicationId: string; onChanged: () => void }) {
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
    <div className="space-y-3">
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
    {data ? <AdminCoachingStudent applicationId={applicationId} protocols={data.protocols} onChanged={onChanged} /> : null}
    </div>
  );
}
