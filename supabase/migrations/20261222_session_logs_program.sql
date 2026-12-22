-- Fase 0 da consultoria (dez/2026)
-- Permite registrar sessões concluídas de um PROGRAMA (consultoria / programa
-- comprado), que não tem linha em public.workouts.
--
-- O que muda:
--   1) workout_id deixa de ser obrigatório (sessões de programa usam program_id).
--   2) Nova coluna program_id -> public.programs(id).
--   3) Toda sessão precisa ter workout_id OU program_id.
--   4) Índice único por (program_id, plan_cycle_id, session_number), igual ao
--      que já existe para workout_id.
--
-- Não altera nenhuma linha existente: todas já têm workout_id.

alter table public.workout_session_logs
  alter column workout_id drop not null;

alter table public.workout_session_logs
  add column if not exists program_id uuid references public.programs(id);  -- sem cascade: programa com histórico não pode ser apagado (arquivar em vez disso)

alter table public.workout_session_logs
  drop constraint if exists workout_session_logs_source_check;
alter table public.workout_session_logs
  add constraint workout_session_logs_source_check
  check (workout_id is not null or program_id is not null);

create unique index if not exists workout_session_logs_unique_program_cycle_session_idx
  on public.workout_session_logs (program_id, plan_cycle_id, session_number)
  where program_id is not null and plan_cycle_id is not null;

create index if not exists workout_session_logs_program_cycle_idx
  on public.workout_session_logs (program_id, plan_cycle_id, completed_at desc)
  where program_id is not null;
