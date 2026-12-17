-- Peso inicial na seção Corpo (/calendario) para quem ainda não tem NENHUM registro.
-- Usa o peso informado no questionário de cadastro (user_answers.answers->>'weight')
-- e a data em que o questionário foi respondido. Quem já tem qualquer medição no
-- Corpo não é alterado. Pode rodar mais de uma vez sem duplicar (NOT EXISTS).
INSERT INTO public.body_measurements (user_id, measured_at, weight_kg, notes)
SELECT
  ua.user_id,
  COALESCE((ua.created_at AT TIME ZONE 'America/Sao_Paulo')::date, current_date),
  ROUND((ua.answers->>'weight')::numeric, 2),
  'Peso informado no cadastro'
FROM public.user_answers ua
JOIN auth.users u ON u.id = ua.user_id
WHERE (ua.answers->>'weight') ~ '^[0-9]+(\.[0-9]+)?$'
  AND (ua.answers->>'weight')::numeric > 0
  AND (ua.answers->>'weight')::numeric < 500
  AND NOT EXISTS (
    SELECT 1 FROM public.body_measurements bm WHERE bm.user_id = ua.user_id
  );
