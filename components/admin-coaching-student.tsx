"use client";

import clsx from "clsx";
import { useCallback, useEffect, useState } from "react";
import type { AdminCoachingClient } from "@/app/api/admin/coaching/clients/route";
import type { ProtocolSummary } from "@/app/api/admin/coaching/protocols/route";
import { parseJsonResponse } from "@/lib/api";
import { fetchWithAuth } from "@/lib/authenticated-fetch";
import { addMonthsToDay, COACHING_MONTHS } from "@/lib/coaching-pricing";

// Painel "Aluno no app" do lead: libera o treino, troca treino e datas, encerra.

type ApiResult<T> = { success: boolean; data?: T; error?: string };

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchWithAuth(url, init);
  const result = await parseJsonResponse<ApiResult<T>>(response);
  if (!response.ok || result.data === undefined) throw new Error(result.error ?? "Algo deu errado. Tente de novo.");
  return result.data;
}

function json(method: "POST" | "PATCH", body: Record<string, unknown>): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

function dateBr(date: string) {
  return date.split("-").reverse().join("/");
}

const field =
  "min-h-11 w-full rounded-xl border border-white/15 bg-[#0b0b0b] px-3 text-sm text-white focus:border-primary/60 focus:outline-none";

const PHASE: Record<"scheduled" | "active" | "expired" | "ended", { label: string; style: string }> = {
  scheduled: { label: "Começa em breve", style: "bg-sky-400/15 text-sky-300" },
  active: { label: "Ativo no app", style: "bg-primary/15 text-primary" },
  expired: { label: "Plano vencido", style: "bg-amber-400/15 text-amber-300" },
  ended: { label: "Encerrado", style: "bg-white/10 text-white/70" }
};

export function AdminCoachingStudent({
  applicationId,
  protocols,
  onChanged
}: {
  applicationId: string;
  protocols: ProtocolSummary[];
  /** Liberou, mudou ou encerrou: a visão geral precisa recarregar. */
  onChanged: () => void;
}) {
  const [data, setData] = useState<AdminCoachingClient | null>(null);
  const [email, setEmail] = useState("");
  const [programId, setProgramId] = useState("");
  const [startsOn, setStartsOn] = useState("");
  const [endsOn, setEndsOn] = useState("");
  const [renewing, setRenewing] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await call<AdminCoachingClient>(`/api/admin/coaching/clients?application_id=${applicationId}`);
      setData(next);
      setProgramId(next.client?.program_id ?? "");
      // Pagou e ainda não tem plano: já sugere 3 meses a partir de hoje.
      const suggest = !next.client && next.unused_payment;
      setStartsOn(next.client?.starts_on ?? (suggest ? next.today : ""));
      setEndsOn(next.client?.ends_on ?? (suggest ? addMonthsToDay(next.today, COACHING_MONTHS) : ""));
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Não foi possível carregar.", error: true });
    }
  }, [applicationId]);

  useEffect(() => {
    load();
  }, [load]);

  const ready = protocols.filter((p) => p.workouts > 0);
  const client = data?.client ?? null;
  // Sem plano, ou plano que acabou e o Renato clicou em "Novo plano".
  const creating = Boolean(data) && (!client || (renewing && client.phase !== "active" && client.phase !== "scheduled"));
  const editable = creating || client?.phase === "active" || client?.phase === "scheduled";
  const unchanged =
    !creating && client !== null && programId === (client.program_id ?? "") && startsOn === client.starts_on && endsOn === client.ends_on;

  /** Plano novo já pago: o fim acompanha o início (3 meses). Dá para mudar à mão. */
  function changeStart(value: string) {
    setStartsOn(value);
    if (creating && data?.unused_payment && value) setEndsOn(addMonthsToDay(value, COACHING_MONTHS));
  }

  async function submit() {
    setSaving(true);
    setMessage(null);
    try {
      if (creating) {
        await call(
          "/api/admin/coaching/clients",
          json("POST", {
            application_id: applicationId,
            email: data?.account ? undefined : email,
            program_id: programId,
            starts_on: startsOn,
            ends_on: endsOn
          })
        );
        setRenewing(false);
        setMessage({ text: "Pronto! O treino já está liberado para o aluno." });
      } else if (client) {
        await call(
          "/api/admin/coaching/clients",
          json("PATCH", {
            id: client.id,
            starts_on: startsOn,
            ends_on: endsOn,
            ...(programId && programId !== client.program_id ? { program_id: programId } : {})
          })
        );
        setMessage({ text: "Salvo. O aluno já vê a mudança." });
      }
      onChanged();
      await load();
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Não foi possível salvar.", error: true });
    } finally {
      setSaving(false);
    }
  }

  async function end() {
    if (!client) return;
    setSaving(true);
    setMessage(null);
    try {
      await call("/api/admin/coaching/clients", json("PATCH", { id: client.id, end: true }));
      setConfirmEnd(false);
      setMessage({ text: "Consultoria encerrada." });
      onChanged();
      await load();
    } catch (e) {
      setMessage({ text: e instanceof Error ? e.message : "Não foi possível encerrar.", error: true });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Aluno no app" className="space-y-3 rounded-2xl border border-white/10 bg-black/20 p-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <h4 className="text-sm font-semibold text-white">Aluno no app</h4>
        {client ? (
          <span className={clsx("rounded-full px-2.5 py-1 text-xs font-semibold", PHASE[client.phase].style)}>{PHASE[client.phase].label}</span>
        ) : null}
      </div>

      {!data ? (
        message ? null : <p className="text-sm text-white/60">Carregando...</p>
      ) : (
        <>
          <p className="text-[13px] text-white/70">
            {data.account
              ? `Conta: ${data.account.name}${data.account.email ? ` (${data.account.email})` : ""}`
              : "Este lead ainda não tem conta no app com o e-mail informado."}
            {client
              ? ` · plano de ${dateBr(client.starts_on)} a ${dateBr(client.ends_on)} · ${
                  client.sessions_done === 1 ? "1 treino feito" : `${client.sessions_done} treinos feitos`
                }`
              : ""}
            {client?.last_session_at ? ` · último em ${new Date(client.last_session_at).toLocaleDateString("pt-BR")}` : ""}
          </p>

          {editable && !ready.length ? (
            <p className="text-[13px] text-amber-300">Monte e salve um treino acima para poder liberar no app.</p>
          ) : null}

          {editable && ready.length ? (
            <div className="grid grid-cols-2 gap-2.5">
              {creating && !data.account ? (
                <label className="space-y-1 text-xs text-white/60 col-span-2">
                  <span>E-mail da conta do aluno no app</span>
                  <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className={field} />
                </label>
              ) : null}
              <label className="space-y-1 text-xs text-white/60 col-span-2">
                <span>Treino liberado</span>
                <select value={programId} onChange={(e) => setProgramId(e.target.value)} className={field}>
                  <option value="" disabled>
                    Escolha o treino
                  </option>
                  {ready.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title} ({p.workouts === 1 ? "1 treino" : `${p.workouts} treinos`})
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1 text-xs text-white/60">
                <span>Início do plano</span>
                <input type="date" value={startsOn} onChange={(e) => changeStart(e.target.value)} className={clsx(field, "[color-scheme:dark]")} />
              </label>
              <label className="space-y-1 text-xs text-white/60">
                <span>Fim do plano</span>
                <input
                  type="date"
                  value={endsOn}
                  min={startsOn || undefined}
                  onChange={(e) => setEndsOn(e.target.value)}
                  className={clsx(field, "[color-scheme:dark]")}
                />
              </label>
            </div>
          ) : null}

          {!creating && editable && client && data.unused_payment && endsOn === client.ends_on ? (
            <button
              type="button"
              onClick={() => setEndsOn(addMonthsToDay(client.ends_on, COACHING_MONTHS))}
              className="min-h-11 w-full rounded-xl border border-primary px-4 text-sm font-bold text-primary"
            >
              Renovação paga: somar 3 meses ao plano
            </button>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {editable && ready.length ? (
              <button
                type="button"
                disabled={saving || unchanged || !programId || !startsOn || !endsOn || (creating && !data.account && !email.trim())}
                onClick={submit}
                className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black disabled:opacity-40"
              >
                {saving ? "Salvando..." : creating ? "Liberar treino no app" : "Salvar mudanças"}
              </button>
            ) : null}
            {!creating && client && (client.phase === "ended" || client.phase === "expired") ? (
              <button
                type="button"
                onClick={() => {
                  setRenewing(true);
                  setStartsOn(data.unused_payment ? data.today : "");
                  setEndsOn(data.unused_payment ? addMonthsToDay(data.today, COACHING_MONTHS) : "");
                }}
                className="min-h-11 rounded-xl bg-primary px-4 text-sm font-bold text-black"
              >
                Novo plano
              </button>
            ) : null}
            {!creating && client && (client.phase === "active" || client.phase === "scheduled") ? (
              confirmEnd ? (
                <>
                  <span className="text-[13px] text-white/75">O aluno perde o acesso ao seu treino agora. Encerrar?</span>
                  <button type="button" disabled={saving} onClick={end} className="min-h-11 rounded-xl bg-red-500/20 px-4 text-sm font-semibold text-red-200">
                    Sim, encerrar
                  </button>
                  <button type="button" onClick={() => setConfirmEnd(false)} className="min-h-11 rounded-xl px-3 text-sm text-white/70">
                    Cancelar
                  </button>
                </>
              ) : (
                <button type="button" onClick={() => setConfirmEnd(true)} className="min-h-11 rounded-xl px-3 text-sm text-red-300 hover:bg-white/[0.05]">
                  Encerrar consultoria
                </button>
              )
            ) : null}
          </div>
        </>
      )}

      {message ? (
        <p role="status" className={clsx("text-[13px]", message.error ? "text-red-300" : "text-primary")}>
          {message.text}
        </p>
      ) : null}
    </section>
  );
}
