// Linked sign-in accounts: one UniShare profile in Telegram, VK and the browser.
// Inside the VK client the sheet only lists and unlinks: VK's rule 4.1.8 forbids sending people
// to the versions of the app outside VK, so no link to Telegram is made there. Linking still
// works from the other side: a link created in Telegram opens VK and asks for confirmation.
import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useState } from "react";
import type { LinkTokenResponse } from "@unishare/shared";
import { useApp } from "../app/store";
import { api } from "../lib/api";
import { useT } from "../i18n/i18n";
import { platform } from "../platform/platform";
import { GlassButton, GlassIconButton, PROVIDER_COLORS, ProviderIcon, Sheet, Spinner, copyText } from "../components/ui";

type Provider = "telegram" | "vk";
const insideVk = platform.kind === "vk";

export function LinkAccountsSheet() {
  const t = useT();
  const profile = useApp((state) => state.profile)!;
  const config = useApp((state) => state.config);
  const setProfile = useApp((state) => state.setProfile);
  const toast = useApp((state) => state.toast);
  const toastError = useApp((state) => state.toastError);
  const [link, setLink] = useState<{ provider: Provider; token: LinkTokenResponse } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const available: Record<Provider, boolean> = { telegram: Boolean(config?.telegramBotUsername), vk: Boolean(config?.vkAppId) };

  const createLink = async (provider: Provider) => {
    setBusy(provider);
    try {
      setLink({ provider, token: await api.linkToken() });
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const unlink = async (provider: Provider) => {
    setBusy(`unlink-${provider}`);
    try {
      setProfile(await api.unlink(provider));
      toast(t("common.saved"), "success");
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const refresh = async () => {
    setBusy("refresh");
    try {
      const fresh = await api.me();
      setProfile(fresh);
      if (link && fresh.identities.some((identity) => identity.provider === link.provider)) {
        toast(t("profile.link.done", t(`link.provider.${link.provider}`)), "success");
        setLink(null);
      }
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const url = link ? (link.provider === "telegram" ? link.token.telegramUrl : link.token.vkUrl) : null;

  return (
    <Sheet
      title={t("profile.linked")}
      lead={
        <GlassIconButton icon={busy === "refresh" ? <Spinner size={16} /> : <RefreshCw strokeWidth={2.6} />} onClick={() => void refresh()} aria-label={t("feed.refresh")} />
      }
    >
      <div className="container form">
        <div className="group" style={{ marginTop: 20 }}>
          {(["telegram", "vk"] as const).map((provider) => {
            const identity = profile.identities.find((item) => item.provider === provider);
            if (insideVk && !identity) return null;
            return (
              <div key={provider} className="group-row with-icon">
                <span className="platform-badge" style={{ width: 30, height: 30, background: PROVIDER_COLORS[provider], color: "#fff", borderRadius: 8 }}>
                  <ProviderIcon provider={provider} size={17} />
                </span>
                <div className="grow col" style={{ minWidth: 0 }}>
                  <span className="ellipsis">{t(`link.provider.${provider}`)}</span>
                  {identity && (
                    <span className="secondary ellipsis" style={{ fontSize: 13 }}>
                      {identity.username ? (provider === "telegram" ? `@${identity.username}` : identity.username) : identity.displayName ?? t("profile.connected")}
                    </span>
                  )}
                </div>
                {identity ? (
                  // Not for the only sign-in method, and not for the account this launch came through:
                  // the next request would sign in again and start an empty profile for it.
                  profile.identities.length > 1 && platform.kind !== provider && (
                  <GlassButton
                    small
                    destructive
                    className="gs-busy"
                    data-busy={busy === `unlink-${provider}` || undefined}
                    onClick={() => void unlink(provider)}
                    disabled={busy === `unlink-${provider}`}
                  >
                    {t("profile.unlink")}
                    {busy === `unlink-${provider}` && <Spinner size={14} />}
                  </GlassButton>
                  )
                ) : (
                  // The row already names the provider: the capsule says only "Link" (the full phrase stays
                  // its accessible name), so it fits beside "ВКонтакте" on a 320px phone.
                  <GlassButton
                    small
                    accent
                    className="gs-busy"
                    data-busy={busy === provider || undefined}
                    aria-label={t(provider === "telegram" ? "profile.link.telegram" : "profile.link.vk")}
                    onClick={() => void createLink(provider)}
                    disabled={!available[provider] || busy === provider}
                  >
                    {t("profile.link.short")}
                    {busy === provider && <Spinner size={14} />}
                  </GlassButton>
                )}
              </div>
            );
          })}
        </div>
        <div className="group-footer">{t("profile.linked.hint")}</div>

        {link && url && (
          <>
            <div className="group" style={{ marginTop: 24 }}>
              <button className="group-row with-icon" onClick={() => platform.openLink(url)}>
                <span className="ico">
                  <ExternalLink size={19} />
                </span>
                <span className="grow" style={{ color: "var(--accent-text)" }}>
                  {t(`link.provider.${link.provider}`)}
                </span>
              </button>
              <button className="group-row with-icon" onClick={() => void copyText(url).then((ok) => (ok ? toast(t("common.copied"), "success") : toast(t("error.generic"), "error")))}>
                <span className="ico">
                  <Copy size={19} />
                </span>
                <span className="grow" style={{ color: "var(--accent-text)" }}>
                  {t("profile.link.copy")}
                </span>
              </button>
            </div>
            <div className="group-footer">
              {t("profile.link.open")} {t("link.warning")}
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
