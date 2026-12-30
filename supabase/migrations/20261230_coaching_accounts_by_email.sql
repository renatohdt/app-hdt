-- Consultoria (dez/2026): achar a conta do app pelo e-mail do lead.
--
-- O e-mail da conta fica em auth.users (área de login do Supabase), não em
-- public.users. Esta função devolve só id e e-mail das contas pedidas e só o
-- servidor (service_role) pode chamar.

create or replace function public.coaching_accounts_by_email(p_emails text[])
returns table (user_id uuid, email text)
language sql
stable
security definer
set search_path = ''
as $$
  select u.id, a.email::text
  from auth.users a
  join public.users u on u.id = a.id
  where a.email = any (select lower(btrim(e)) from unnest(p_emails) as e)
    and u.deleted_at is null;
$$;

revoke all on function public.coaching_accounts_by_email(text[]) from public, anon, authenticated;
grant execute on function public.coaching_accounts_by_email(text[]) to service_role;
