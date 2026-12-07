"use client";

import { Capacitor } from "@capacitor/core";
import { capturePostHog } from "@/lib/posthog-client";
import { clientLogError } from "@/lib/client-logger";

/**
 * AdMob (anúncios NATIVOS do Google) — só funciona dentro do app das lojas
 * que já tiver o plugin @capacitor-community/admob instalado.
 *
 * Como o app carrega o site ao vivo, esta lógica chega pela Vercel. Versões
 * antigas do app (sem o plugin) continuam com o AdSense: veja isAdMobAvailable().
 */

// ── IDs dos blocos de anúncio ───────────────────────────────────────────────
// Preencha com os IDs reais do AdMob (formato ca-app-pub-XXXX/YYYY).
// Enquanto algum estiver vazio, o app usa os blocos de TESTE do Google
// (anúncios de exemplo, que não geram receita) — seguro para testar.
const AD_UNITS = {
  android: {
    banner: "ca-app-pub-1213559545344901/3677237071",
    rewarded: "ca-app-pub-1213559545344901/4851462807"
  },
  ios: {
    banner: "ca-app-pub-1213559545344901/8063949502",
    rewarded: "ca-app-pub-1213559545344901/7986173863"
  }
} as const;

const TEST_AD_UNITS = {
  android: {
    banner: "ca-app-pub-3940256099942544/9214589741",
    rewarded: "ca-app-pub-3940256099942544/5224354917"
  },
  ios: {
    banner: "ca-app-pub-3940256099942544/2435281174",
    rewarded: "ca-app-pub-3940256099942544/1712485313"
  }
} as const;

type AdKind = "banner" | "rewarded";
type NativePlatform = "android" | "ios";

function getPlatform(): NativePlatform {
  return Capacitor.getPlatform() === "ios" ? "ios" : "android";
}

function getAdUnit(kind: AdKind): { adId: string; isTesting: boolean } {
  const platform = getPlatform();
  const real = AD_UNITS[platform][kind];
  if (real) return { adId: real, isTesting: false };
  return { adId: TEST_AD_UNITS[platform][kind], isTesting: true };
}

/** true quando o app nativo tem o plugin do AdMob (versão nova do app). */
export function isAdMobAvailable(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("AdMob");
  } catch {
    return false;
  }
}

let pluginPromise: Promise<typeof import("@capacitor-community/admob")> | null = null;
function loadPlugin() {
  pluginPromise ??= import("@capacitor-community/admob");
  return pluginPromise;
}

// ── Inicialização ──────────────────────────────────────────────────────────
let initPromise: Promise<void> | null = null;

/**
 * Inicializa o AdMob uma vez.
 * iOS: o app é declarado na Apple como "SEM rastreamento" (decisão após as
 * recusas de ago/2026). Por isso NÃO mostramos o aviso de rastreamento (ATT)
 * e os anúncios no iPhone são sempre não personalizados.
 */
export function initAdMob(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      const { AdMob } = await loadPlugin();

      const anyTest = getAdUnit("banner").isTesting || getAdUnit("rewarded").isTesting;
      await AdMob.initialize({ initializeForTesting: anyTest });
    })().catch((error) => {
      initPromise = null; // permite tentar de novo depois
      throw error;
    });
  }
  return initPromise;
}

/**
 * Anúncio NÃO personalizado quando:
 *  - iOS: sempre (app declarado "sem rastreamento" na Apple);
 *  - Android: a pessoa não aceitou anúncios no aviso de privacidade do app.
 */
function shouldUseNonPersonalized(adsConsent: boolean): boolean {
  return getPlatform() === "ios" ? true : !adsConsent;
}

// ── Banner fixo (acima do menu inferior) ───────────────────────────────────
let bannerState: "none" | "shown" | "hidden" = "none";
let bannerMargin = -1;
// O que a tela QUER agora (mostrar ou esconder). Mostrar leva alguns instantes;
// se um pop-up/cronômetro abrir nesse meio-tempo, o banner é escondido assim
// que terminar de aparecer — antes ele ficava por cima, tapando botões.
let bannerWanted = false;
let sizeListenerAttached = false;
// Saindo da conta: nenhum banner pode aparecer até a página recarregar.
let bannerSuppressed = false;
// O banner é NATIVO (fica por cima do WebView) e sobrevive a um recarregamento
// da página, mas o estado acima zera. Na 1ª vez que esta página pede para
// esconder, escondemos no nativo mesmo sem "saber" de banner nenhum.
let orphanChecked = false;
// O Google às vezes não tem anúncio para entregar ("no-fill"). No Android o
// plugin então DESTRÓI o banner sozinho, sem avisar o JS. Marcamos aqui para,
// na próxima vez, pedir um banner NOVO (em vez de "reexibir" um que não existe
// mais — o que deixava o usuário sem banner até reabrir o app).
let bannerNeedsReload = false;

function isNeverShownError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String((error as { message?: unknown })?.message ?? "");
  return message.toLowerCase().includes("never shown");
}

function setBannerHeightVar(height: number) {
  document.documentElement.style.setProperty("--admob-banner-h", `${Math.max(0, Math.round(height))}px`);
}

/**
 * Mostra o banner adaptativo. `margin` = distância (em px/dp) entre a borda
 * segura inferior da tela e o banner — ou seja, a altura do menu do app.
 */
export async function showAdMobBanner(margin: number, adsConsent: boolean): Promise<void> {
  if (bannerSuppressed) return;
  bannerWanted = true;
  await showAdMobBannerNow(margin, adsConsent);
  // Pediram para esconder enquanto o banner aparecia: esconde agora.
  if (!bannerWanted) await hideAdMobBanner();
}

async function showAdMobBannerNow(margin: number, adsConsent: boolean): Promise<void> {
  const { AdMob, BannerAdPluginEvents, BannerAdPosition, BannerAdSize } = await loadPlugin();
  await initAdMob();

  if (!sizeListenerAttached) {
    sizeListenerAttached = true;
    await AdMob.addListener(BannerAdPluginEvents.SizeChanged, (info) => setBannerHeightVar(info.height));
    await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, (info) => {
      bannerNeedsReload = true;
      setBannerHeightVar(0);
      capturePostHog("admob_banner_failed_to_load", { code: (info as { code?: unknown })?.code ?? null });
    });
  }

  const roundedMargin = Math.max(0, Math.round(margin));

  // O banner anterior falhou (e já foi destruído pelo plugin): limpa e pede outro.
  if (bannerNeedsReload) {
    bannerNeedsReload = false;
    try {
      await AdMob.removeBanner();
    } catch {
      // já não existia: tudo certo
    }
    bannerState = "none";
    bannerMargin = -1;
  }

  if (bannerState === "hidden" && roundedMargin === bannerMargin) {
    await AdMob.resumeBanner();
    bannerState = "shown";
    return;
  }
  if (bannerState === "shown" && roundedMargin === bannerMargin) return;
  if (bannerState !== "none") await AdMob.removeBanner();

  const { adId, isTesting } = getAdUnit("banner");
  await AdMob.showBanner({
    adId,
    isTesting,
    adSize: BannerAdSize.ADAPTIVE_BANNER,
    position: BannerAdPosition.BOTTOM_CENTER,
    margin: roundedMargin,
    npa: shouldUseNonPersonalized(adsConsent)
  });
  bannerState = "shown";
  bannerMargin = roundedMargin;
}

/** Esconde o banner sem destruí-lo (volta rápido com showAdMobBanner). */
export async function hideAdMobBanner(): Promise<void> {
  bannerWanted = false;
  if (bannerState === "none" && !orphanChecked && isAdMobAvailable()) {
    orphanChecked = true;
    try {
      const { AdMob } = await loadPlugin();
      await AdMob.hideBanner();
    } catch {
      // nenhum banner órfão: tudo certo
    }
    return;
  }
  if (bannerState !== "shown") return;
  bannerState = "hidden";
  setBannerHeightVar(0);
  // Banner já destruído pelo plugin (no-fill): não há o que esconder no nativo.
  if (bannerNeedsReload) return;
  try {
    const { AdMob } = await loadPlugin();
    await AdMob.hideBanner();
  } catch (error) {
    if (isNeverShownError(error)) {
      // O plugin já tinha descartado o banner: na próxima vez, pede um novo.
      bannerNeedsReload = true;
      return;
    }
    clientLogError("ADMOB HIDE BANNER ERROR", error);
  }
}

/**
 * Remove o banner de vez e bloqueia novos até a página recarregar.
 * Usado ao sair da conta: o logout recarrega a página (o React não roda a
 * limpeza) e, no instante entre "deslogou" e "recarregou", o app já trata a
 * pessoa como free — o banner aparecia e ficava preso na tela de login.
 */
export async function removeAdMobBannerForLogout(): Promise<void> {
  bannerSuppressed = true;
  bannerWanted = false;
  if (!isAdMobAvailable()) return;
  try {
    const { AdMob } = await loadPlugin();
    await AdMob.removeBanner();
  } catch {
    // não havia banner
  }
  bannerState = "none";
  bannerMargin = -1;
  bannerNeedsReload = false;
  setBannerHeightVar(0);
}

// ── Anúncio com recompensa (vídeo) ─────────────────────────────────────────
export type RewardedResult = "rewarded" | "dismissed" | "unavailable";

// Pré-carregamento: o vídeo é baixado ANTES de a pessoa tocar no botão, para
// abrir na hora (carregar sob demanda podia levar quase 1 minuto).
// O Google descarta vídeos carregados há mais de 1 hora; renovamos aos 50 min.
const REWARDED_MAX_AGE_MS = 50 * 60 * 1000;
let rewardedPreload: Promise<boolean> | null = null;
let rewardedLoadedAt = 0;

/** Baixa um vídeo com recompensa em segundo plano (pode chamar várias vezes). */
export function preloadRewardedAd(adsConsent: boolean): Promise<boolean> {
  if (!isAdMobAvailable()) return Promise.resolve(false);

  const expired = rewardedLoadedAt > 0 && Date.now() - rewardedLoadedAt > REWARDED_MAX_AGE_MS;
  if (rewardedPreload && !expired) return rewardedPreload;

  rewardedPreload = (async () => {
    const { AdMob } = await loadPlugin();
    await initAdMob();
    const { adId, isTesting } = getAdUnit("rewarded");
    await AdMob.prepareRewardVideoAd({ adId, isTesting, npa: shouldUseNonPersonalized(adsConsent) });
    rewardedLoadedAt = Date.now();
    return true;
  })().catch((error) => {
    clientLogError("ADMOB REWARDED PRELOAD ERROR", error);
    rewardedPreload = null;
    rewardedLoadedAt = 0;
    return false;
  });

  return rewardedPreload;
}

/**
 * Mostra um vídeo com recompensa. Resolve:
 *  - "rewarded": a pessoa assistiu até ganhar a recompensa;
 *  - "dismissed": fechou antes;
 *  - "unavailable": não havia vídeo disponível / erro.
 * `purpose` identifica o que o vídeo libera (vai para o PostHog).
 */
export async function showRewardedAd(purpose: string, adsConsent: boolean): Promise<RewardedResult> {
  if (!isAdMobAvailable()) return "unavailable";

  const { AdMob, RewardAdPluginEvents } = await loadPlugin();
  const handles: Array<{ remove: () => Promise<void> }> = [];
  let rewarded = false;

  try {
    await initAdMob();

    handles.push(await AdMob.addListener(RewardAdPluginEvents.Rewarded, () => { rewarded = true; }));
    const closed = new Promise<void>((resolve) => {
      void AdMob.addListener(RewardAdPluginEvents.Dismissed, () => resolve()).then((h) => handles.push(h));
      void AdMob.addListener(RewardAdPluginEvents.FailedToShow, () => resolve()).then((h) => handles.push(h));
    });

    // Usa o vídeo pré-carregado (ou espera terminar de carregar).
    const ready = await preloadRewardedAd(adsConsent);
    // O vídeo é de uso único: libera para o próximo pré-carregamento.
    rewardedPreload = null;
    rewardedLoadedAt = 0;
    if (!ready) throw new Error("rewarded_not_loaded");
    capturePostHog("admob_rewarded_shown", { purpose });

    // No iOS a promessa de showRewardVideoAd só termina se houver recompensa;
    // por isso o fim do vídeo é detectado pelo evento "Dismissed".
    void AdMob.showRewardVideoAd().then(() => { rewarded = true; }).catch(() => undefined);
    await Promise.race([closed, new Promise((resolve) => window.setTimeout(resolve, 5 * 60 * 1000))]);

    const result: RewardedResult = rewarded ? "rewarded" : "dismissed";
    capturePostHog("admob_rewarded_result", { purpose, result });
    return result;
  } catch (error) {
    clientLogError("ADMOB REWARDED ERROR", error);
    capturePostHog("admob_rewarded_result", { purpose, result: rewarded ? "rewarded" : "unavailable" });
    return rewarded ? "rewarded" : "unavailable";
  } finally {
    await Promise.all(handles.map((h) => h.remove().catch(() => undefined)));
    // Já deixa o próximo vídeo carregando para a próxima vez.
    void preloadRewardedAd(adsConsent);
  }
}
