// Nomes em português usados na página "Assinantes" do admin e no CSV exportado.
// Arquivo sem "server-only": pode ser usado tanto na tela quanto no servidor.

export const SUBSCRIBER_STATUS_LABELS = {
  active: "Ativo",
  cancelled: "Cancelado (com acesso)",
  billing_issue: "Falha na cobrança",
  expired: "Expirado",
  refunded: "Reembolsado",
} as const;

export const SUBSCRIBER_SOURCE_LABELS = {
  stripe: "Site (cartão)",
  pix: "Site (PIX)",
  app_store: "iOS",
  play_store: "Android",
} as const;

export const SUBSCRIBER_PLAN_LABELS = {
  monthly: "Mensal",
  annual: "Anual",
} as const;

// Motivos do questionário de cancelamento (mesmos códigos da tabela cancellation_feedbacks).
export const CANCELLATION_REASON_LABELS: Record<string, string> = {
  sem_tempo: "Sem tempo",
  caro: "Achou caro",
  treinos_nao_combinam: "Treinos não combinam",
  sem_resultado: "Sem resultado",
  personal_ou_outro_app: "Personal/outro app",
  problemas_no_app: "Problemas no app",
  so_testando: "Só testando",
  outro: "Outro",
};

// Motivo técnico enviado pela loja (RevenueCat) quando a renovação é desligada.
export const STORE_CANCEL_REASON_LABELS: Record<string, string> = {
  UNSUBSCRIBE: "Usuário cancelou na loja",
  BILLING_ERROR: "Falha de pagamento",
  DEVELOPER_INITIATED: "Cancelado pelo desenvolvedor",
  PRICE_INCREASE: "Não aceitou aumento de preço",
  CUSTOMER_SUPPORT: "Reembolso pela loja",
  UNKNOWN: "Desconhecido",
};
