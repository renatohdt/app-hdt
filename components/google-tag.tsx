import Script from "next/script";
import { GoogleTagClient } from "@/components/google-tag-client";
import { GA_MEASUREMENT_ID, GOOGLE_ADS_ID } from "@/lib/analytics";

export function GoogleTag() {
  if (!GA_MEASUREMENT_ID && !GOOGLE_ADS_ID) {
    return null;
  }

  // O gtag.js é um só; ele serve tanto o GA4 quanto o Google Ads.
  const tagId = GA_MEASUREMENT_ID || GOOGLE_ADS_ID;

  return (
    <>
      {/* Carrega o gtag.js após a página ficar interativa (correto para analytics) */}
      <Script
        id="google-tag-src"
        src={`https://www.googletagmanager.com/gtag/js?id=${tagId}`}
        strategy="afterInteractive"
      />
      {/*
        Configura o GA4 e o Google Ads. O dataLayer, a função gtag e o Consent Mode v2 já foram
        inicializados pelo script beforeInteractive em app/layout.tsx.
      */}
      <Script id="google-tag-init" strategy="afterInteractive">
        {`
          gtag('js', new Date());
          ${GA_MEASUREMENT_ID ? `gtag('config', '${GA_MEASUREMENT_ID}', { send_page_view: false });` : ""}
          ${GOOGLE_ADS_ID ? `gtag('config', '${GOOGLE_ADS_ID}');` : ""}
        `}
      </Script>
      <GoogleTagClient />
    </>
  );
}
