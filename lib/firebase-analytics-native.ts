"use client";

// Firebase Analytics — usado SOMENTE dentro do app nativo (iOS).
//
// Para que serve: o RevenueCat precisa do "app instance id" do Firebase deste
// aparelho para conseguir enviar as compras feitas pela Apple (inclusive as
// renovações mensais) para o Google Analytics. De lá, essas compras vão para
// o Google Ads e alimentam a campanha de app do iOS.
//
// Chama o plugin pela ponte global (window.Capacitor.Plugins.FirebaseAnalytics)
// em vez de importar @capacitor-firebase/analytics — mesmo motivo do
// components/native-push-provider.tsx: importar o pacote faria o webpack
// empacotar a versão WEB do plugin, que depende do SDK "firebase" (não instalado).
//
// Importante: o app carrega o site ao vivo (server.url). Versões antigas do
// app instaladas nos celulares NÃO têm o plugin nativo, então toda chamada
// aqui precisa falhar em silêncio (checagem + try/catch + tempo-limite).

type FirebaseAnalyticsBridge = {
  getAppInstanceId?: () => Promise<{ appInstanceId?: string }>;
};

function getBridge(): FirebaseAnalyticsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: { FirebaseAnalytics?: FirebaseAnalyticsBridge };
    };
  };
  if (!w.Capacitor?.isNativePlatform?.()) return undefined;
  return w.Capacitor.Plugins?.FirebaseAnalytics;
}

// Busca o app instance id do Firebase. Retorna null se o plugin não existir
// nesta versão do app, se demorar demais ou se não houver id disponível.
export async function getFirebaseAppInstanceId(): Promise<string | null> {
  const fa = getBridge();
  if (!fa?.getAppInstanceId) return null;
  try {
    const result = await Promise.race([
      fa.getAppInstanceId(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    const id = result?.appInstanceId;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}
