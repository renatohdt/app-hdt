// =============================================
// Importação do histórico das assinaturas das lojas (App Store / Google Play)
// a partir do RevenueCat — roda UMA vez, no seu computador.
//
// O que faz: para cada usuário da lista, pergunta ao RevenueCat quais assinaturas
// ele tem (início, plano, até quando, se vai renovar) e SALVA NUM ARQUIVO.
// Não grava nada no banco: o Claude revisa o arquivo e importa na produção.
//
// Como rodar (na pasta do projeto):
//   node scripts/backfill-revenuecat-subscriptions.mjs
//
// Precisa no .env.local:  REVENUECAT_SECRET_API_KEY=sk_...  (chave V2, só leitura)
// Lê:    Claude outputs/revenuecat-backfill-ids.json  (IDs dos usuários)
// Gera:  Claude outputs/revenuecat-backfill.json      (resultado)
// =============================================

import fs from "node:fs";
import path from "node:path";

const PROJECT_ID = "aa7d4950";
const API = `https://api.revenuecat.com/v2/projects/${PROJECT_ID}`;
const ROOT = process.cwd();
const IDS_FILE = path.join(ROOT, "Claude outputs", "revenuecat-backfill-ids.json");
const OUT_FILE = path.join(ROOT, "Claude outputs", "revenuecat-backfill.json");

function readEnvKey(name) {
  const file = path.join(ROOT, ".env.local");
  if (!fs.existsSync(file)) return null;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(new RegExp(`^\\s*${name}\\s*=\\s*(.*)\\s*$`));
    if (m) return m[1].replace(/^["']|["']$/g, "").trim();
  }
  return null;
}

const KEY = process.env.REVENUECAT_SECRET_API_KEY || readEnvKey("REVENUECAT_SECRET_API_KEY");
if (!KEY || !KEY.startsWith("sk_")) {
  console.error("❌ REVENUECAT_SECRET_API_KEY não encontrada no .env.local (deve começar com sk_).");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, attempt = 1) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json" } });
  if (res.status === 429 && attempt <= 5) {
    const wait = Number(res.headers.get("retry-after") || 2) * 1000;
    await sleep(wait);
    return get(url, attempt + 1);
  }
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body };
}

async function listAll(url) {
  const items = [];
  let next = url;
  while (next) {
    const { status, body } = await get(next);
    if (status !== 200) return { status, error: body, items };
    items.push(...(body.items ?? []));
    next = body.next_page ? (body.next_page.startsWith("http") ? body.next_page : `https://api.revenuecat.com${body.next_page}`) : null;
  }
  return { status: 200, items };
}

async function main() {
  const ids = JSON.parse(fs.readFileSync(IDS_FILE, "utf8"));
  console.log(`🔑 Testando a chave e lendo os produtos...`);

  const products = await listAll(`${API}/products?limit=100`);
  if (products.status !== 200) {
    console.error(`❌ A chave não funcionou (HTTP ${products.status}):`, JSON.stringify(products.error).slice(0, 300));
    process.exit(1);
  }
  const productMap = Object.fromEntries(products.items.map((p) => [p.id, p.store_identifier ?? p.id]));
  console.log(`✅ Chave OK — ${products.items.length} produto(s): ${Object.values(productMap).join(", ")}`);

  const results = [];
  let withSubs = 0;
  for (const [i, userId] of ids.entries()) {
    const r = await listAll(`${API}/customers/${encodeURIComponent(userId)}/subscriptions?limit=100`);
    const subs = r.items.map((s) => ({
      id: s.id,
      product_id: s.product_id,
      store_product_identifier: productMap[s.product_id] ?? null,
      store: s.store ?? null,
      environment: s.environment ?? null,
      status: s.status ?? null,
      auto_renewal_status: s.auto_renewal_status ?? null,
      gives_access: s.gives_access ?? null,
      starts_at: s.starts_at ?? null,
      current_period_starts_at: s.current_period_starts_at ?? null,
      current_period_ends_at: s.current_period_ends_at ?? null,
      ends_at: s.ends_at ?? null,
      store_subscription_identifier: s.store_subscription_identifier ?? null,
      total_revenue_in_usd: s.total_revenue_in_usd ?? null,
      // Nomes de todos os campos que vieram, para conferência (sem valores).
      _fields: Object.keys(s),
    }));
    if (subs.length) withSubs++;
    results.push({ user_id: userId, http: r.status, error: r.status === 200 ? null : r.error, subscriptions: subs });
    console.log(`  ${String(i + 1).padStart(2)}/${ids.length}  ${r.status === 200 ? `${subs.length} assinatura(s)` : `erro HTTP ${r.status}`}`);
    await sleep(200); // educado com o limite de requisições do RevenueCat
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify({ generated_at: new Date().toISOString(), products: productMap, results }, null, 2));
  console.log(`\n📄 Pronto: ${withSubs} de ${ids.length} usuários com assinatura. Resultado salvo em "Claude outputs/revenuecat-backfill.json".`);
  console.log(`   Avise o Claude para revisar e importar.`);
}

main().catch((e) => {
  console.error("❌ Erro inesperado:", e?.message ?? e);
  process.exit(1);
});
