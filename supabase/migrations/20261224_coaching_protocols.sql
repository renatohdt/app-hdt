-- Fase 2.1 da consultoria (dez/2026): protocolos de treino montados pelo Renato
--
-- Reaproveita a tabela programs. A coluna kind separa os três usos:
--   catalog  = programa vendido no app (o que já existia; valor padrão)
--   coaching = protocolo individual de um aluno/lead da consultoria
--   template = modelo salvo pelo Renato para começar outros protocolos
--
-- Segurança: a policy de programs deixa qualquer pessoa ler status 'published'.
-- A regra programs_private_kinds_check impede que um protocolo de aluno ou um
-- modelo fique 'published', então eles só são lidos pelo servidor.
--
-- Nenhuma linha existente muda de comportamento (todas viram 'catalog').

alter table public.programs
  add column if not exists kind text not null default 'catalog',
  add column if not exists owner_user_id uuid references public.users(id) on delete cascade,
  add column if not exists application_id uuid references public.coaching_applications(id) on delete set null,
  add column if not exists starts_on date,
  add column if not exists ends_on date;

alter table public.programs drop constraint if exists programs_kind_check;
alter table public.programs
  add constraint programs_kind_check check (kind in ('catalog', 'coaching', 'template'));

alter table public.programs drop constraint if exists programs_private_kinds_check;
alter table public.programs
  add constraint programs_private_kinds_check check (kind = 'catalog' or status = 'draft');

alter table public.programs drop constraint if exists programs_dates_check;
alter table public.programs
  add constraint programs_dates_check check (starts_on is null or ends_on is null or ends_on >= starts_on);

create index if not exists programs_kind_updated_idx
  on public.programs (kind, updated_at desc);
create index if not exists programs_application_idx
  on public.programs (application_id) where application_id is not null;
create index if not exists programs_owner_idx
  on public.programs (owner_user_id) where owner_user_id is not null;
