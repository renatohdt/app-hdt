/**
 * Helpers de vídeo do YouTube (link de incorporação e capa), usados pelo card do
 * exercício e pela tela de escolha de substituto.
 */

export function toEmbedUrl(url: string) {
  // Monta sempre um link de player completo a partir do ID do vídeo. Assim
  // funciona mesmo com links salvos sem "https://" (treinos antigos) ou com
  // parâmetros extras como "&feature=youtu.be", que antes geravam 404.
  if (/youtube\.com|youtu\.be/i.test(url)) {
    const youtubeId = resolveYoutubeId(url);
    if (youtubeId) {
      // Mantém o tempo inicial (ex.: "?t=43" ou "&start=43"), se houver.
      const start = url.match(/[?&](?:t|start)=(\d+)/i)?.[1];
      return `https://www.youtube.com/embed/${youtubeId}${start ? `?start=${start}` : ""}`;
    }
  }
  return url;
}

export function resolveVideoPoster(url?: string | null) {
  if (!url) {
    return null;
  }

  const youtubeId = resolveYoutubeId(url);
  if (!youtubeId) {
    return null;
  }

  return `https://img.youtube.com/vi/${youtubeId}/hqdefault.jpg`;
}

function resolveYoutubeId(url: string) {
  const watchMatch = url.match(/[?&]v=([^&]+)/i);
  if (watchMatch?.[1]) {
    return watchMatch[1];
  }

  const shortMatch = url.match(/youtu\.be\/([^?&#/]+)/i);
  if (shortMatch?.[1]) {
    return shortMatch[1];
  }

  const embedMatch = url.match(/embed\/([^?&#/]+)/i);
  return embedMatch?.[1] ?? null;
}
