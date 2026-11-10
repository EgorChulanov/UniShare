// Where the Terms, the Privacy Policy and the support page live. The Russian texts are
// /legal/<doc>.html (the address given to VK and shown by the bot); the English ones /legal/<doc>.en.html.
import type { PublicConfig } from "@unishare/shared";
import type { Language } from "../i18n/i18n";
import { apiUrl } from "./api";

export type LegalDoc = "terms" | "privacy" | "support";

const DOCS: LegalDoc[] = ["terms", "privacy", "support"];

/** Russian for Russian and Belarusian readers, English for everyone else. */
export function legalPath(doc: LegalDoc, language: Language): string {
  return `/legal/${doc}${language === "ru" || language === "be" ? "" : ".en"}.html`;
}

/** The document a link inside a legal text points to (the texts link to each other), if it is one of ours. */
export function legalDocOf(href: string): LegalDoc | null {
  const match = /(?:^|\/)(terms|privacy|support)(?:\.en)?\.html$/.exec(href.split(/[?#]/)[0]);
  return match && DOCS.includes(match[1] as LegalDoc) ? (match[1] as LegalDoc) : null;
}

/**
 * The address of a document in the reader's language. TERMS_URL / PRIVACY_URL on the server can
 * point somewhere else entirely; such an address is used as it is (`own: false`: it cannot be
 * shown inside the app and opens as a link).
 */
export function legalUrl(doc: LegalDoc, language: Language, config: PublicConfig | null): { url: string; own: boolean } {
  const configured = doc === "terms" ? config?.termsUrl : doc === "privacy" ? config?.privacyUrl : null;
  if (configured) {
    try {
      if (new URL(configured, window.location.origin).pathname !== `/legal/${doc}.html`) return { url: configured, own: false };
    } catch {
      /* not a URL: fall back to our own page */
    }
  }
  return { url: new URL(apiUrl(legalPath(doc, language)), window.location.origin).toString(), own: true };
}
