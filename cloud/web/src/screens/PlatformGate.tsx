// What a Telegram or VK launch shows while nobody is signed in (the website shows Landing):
//  - "consent": the first screen of a new person. The rules and the age limit are accepted here,
//    before the server hears about the account at all (VK rules 1.1.2, 1.1.4, 2.1.5, 2.5.1);
//  - "goodbye": after the account was deleted. Signing in again would create a new account at
//    once, so that only happens when the person asks for it.
import { AnimatePresence } from "framer-motion";
import { useState, type ReactNode } from "react";
import { useApp, type Gate } from "../app/store";
import { useI18n, useT } from "../i18n/i18n";
import { legalUrl, type LegalDoc } from "../lib/legal";
import { platform } from "../platform/platform";
import { GlassButton, Spinner } from "../components/ui";
import { LegalSheet } from "./LegalSheet";

/** `mark` is the sign-in page's logo (Landing.tsx), passed in so both screens always show the same one. */
export function PlatformGate({ gate, mark }: { gate: Gate; mark: ReactNode }) {
  const t = useT();
  const config = useApp((state) => state.config);
  const acceptTerms = useApp((state) => state.acceptTerms);
  const startOver = useApp((state) => state.startOver);
  const language = useI18n((state) => state.language);
  const [reading, setReading] = useState<LegalDoc | null>(null);
  const [busy, setBusy] = useState(false);

  const read = (doc: LegalDoc) => {
    const target = legalUrl(doc, language, config);
    if (target.own) setReading(doc);
    else platform.openLink(target.url);
  };
  const names: Record<string, { doc: LegalDoc; label: string }> = {
    "{terms}": { doc: "terms", label: t("legal.terms") },
    "{privacy}": { doc: "privacy", label: t("legal.privacy") },
  };

  return (
    <div className="screen login" style={{ paddingBottom: 0 }}>
      <div className="col" style={{ gap: 28, maxWidth: 440, margin: "0 auto", padding: "calc(var(--safe-top) + 32px) 24px calc(var(--safe-bottom) + 24px)", minHeight: "100%", justifyContent: "center", position: "relative" }}>
        {gate === "consent" ? (
          <>
            <div className="col" style={{ alignItems: "center", gap: 10, textAlign: "center" }}>
              {mark}
              <h1 style={{ fontSize: 34, fontWeight: 800, letterSpacing: "-0.02em", margin: "8px 0 0" }}>{t("app.name")}</h1>
              <span style={{ fontSize: 17, fontWeight: 600 }}>{t("gate.tagline")}</span>
              <p className="secondary" style={{ fontSize: 15, lineHeight: 1.5, margin: "4px 0 0", maxWidth: 340 }}>
                {t("gate.text")}
              </p>
            </div>
            <div className="col" style={{ gap: 14 }}>
              <div className="row" style={{ gap: 10, justifyContent: "center" }}>
                <span style={{ fontSize: 13, fontWeight: 800, padding: "3px 8px", borderRadius: 8, border: "1.5px solid color-mix(in srgb, var(--text-2) 60%, transparent)", color: "var(--text-2)" }}>16+</span>
                <span className="secondary" style={{ fontSize: 14, fontWeight: 600 }}>
                  {t("gate.age")}
                </span>
              </div>
              <GlassButton
                variant="filled"
                className="gp-cta gp-flat gs-busy"
                data-busy={busy || undefined}
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void acceptTerms().finally(() => setBusy(false));
                }}
              >
                {t("gate.continue")}
                {busy && <Spinner size={16} />}
              </GlassButton>
              <p className="login-legal">
                {t("gate.legal")
                  .split(/(\{terms\}|\{privacy\})/)
                  .map((part, index) =>
                    names[part] ? (
                      <a
                        key={index}
                        href={legalUrl(names[part].doc, language, config).url}
                        onClick={(event) => {
                          event.preventDefault();
                          read(names[part].doc);
                        }}
                      >
                        {names[part].label}
                      </a>
                    ) : (
                      part
                    ),
                  )}
              </p>
            </div>
          </>
        ) : (
          <div className="col" style={{ alignItems: "center", gap: 14, textAlign: "center" }}>
            {mark}
            <span style={{ fontSize: 22, fontWeight: 700, marginTop: 6 }}>{t("gate.goodbye.title")}</span>
            <p className="secondary" style={{ fontSize: 15, lineHeight: 1.5, margin: 0, maxWidth: 340 }}>
              {t("gate.goodbye.text")}
            </p>
            <GlassButton className="gp-cta gp-flat" style={{ marginTop: 10 }} onClick={startOver}>
              {t("gate.goodbye.restart")}
            </GlassButton>
          </div>
        )}
      </div>
      <AnimatePresence>{reading && <LegalSheet key={reading} doc={reading} onClose={() => setReading(null)} />}</AnimatePresence>
    </div>
  );
}
