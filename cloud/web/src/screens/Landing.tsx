import { motion } from "framer-motion";
import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { telegramAppLink, vkAppLink, type GameTag } from "@unishare/shared";
import { useApp } from "../app/store";
import { useI18n, useT } from "../i18n/i18n";
import { legalUrl } from "../lib/legal";
import { platform } from "../platform/platform";
import { inviteDeepLink } from "../lib/invite";
import { BrandIcon, GlassButton, PROVIDER_COLORS } from "../components/ui";
import { ProfileCardFace, type CardFaceData } from "../components/ProfileCardFace";
import { PlatformGate } from "./PlatformGate";

declare global {
  interface Window {
    onUniShareTelegramAuth?: (user: Record<string, unknown>) => void;
  }
}

/** Telegram Login Widget (requires /setdomain in BotFather for this domain). */
function TelegramLoginWidget({ bot }: { bot: string }) {
  const container = useRef<HTMLDivElement>(null);
  const signIn = useApp((state) => state.signInTelegramWidget);
  useEffect(() => {
    window.onUniShareTelegramAuth = (user) => void signIn(user);
    const script = document.createElement("script");
    script.src = "https://telegram.org/js/telegram-widget.js?22";
    script.async = true;
    script.setAttribute("data-telegram-login", bot);
    script.setAttribute("data-size", "large");
    script.setAttribute("data-radius", "16");
    script.setAttribute("data-userpic", "false");
    script.setAttribute("data-request-access", "write");
    script.setAttribute("data-onauth", "onUniShareTelegramAuth(user)");
    container.current?.appendChild(script);
    const node = container.current;
    return () => {
      if (node) node.innerHTML = "";
    };
  }, [bot, signIn]);
  return <div ref={container} className="center" style={{ minHeight: 48 }} />;
}

/** The app tile: the Link mark, white on violet. The same image the home-screen icon is cut from. */
function LoginMark({ size = 76 }: { size?: number }) {
  return <img className="login-mark" src="/brand/logo.png?v=2" alt="" width={size} height={size} draggable={false} />;
}

const steamCover = (appId: number) => `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appId}/header.jpg`;
const SAMPLE_GAMES: GameTag[] = [
  { name: "Elden Ring", coverUrl: steamCover(1245620) },
  { name: "Apex Legends", coverUrl: steamCover(1172470) },
  { name: "Baldur's Gate 3", coverUrl: steamCover(1086940) },
  { name: "Hades", coverUrl: steamCover(1145360) },
];

/** What a profile card looks like, before there is an account to show one for: the feed's own card with made-up contents. */
function SampleCard() {
  const t = useT();
  const card: CardFaceData = {
    username: "nova_ray",
    avatarUrl: null,
    status: t("landing.sample.status"),
    platforms: ["PlayStation", "Steam"],
    platformGames: { PlayStation: SAMPLE_GAMES },
    games: SAMPLE_GAMES,
    wantedGames: [],
    skills: [],
    rating: 4.8,
  };
  return (
    <figure className="login-sample">
      <div className="card-face" aria-hidden inert>
        <ProfileCardFace card={card} kind="teammates" footer={false} />
      </div>
      <figcaption>{t("landing.sample.caption")}</figcaption>
    </figure>
  );
}

/** "By continuing you accept the Terms and the Privacy Policy. For players aged 16 and over." with both names as links to the text in the reader's language. */
function LegalLine() {
  const t = useT();
  const config = useApp((state) => state.config);
  const language = useI18n((state) => state.language);
  const links: Record<string, { href: string; label: string }> = {
    "{terms}": { href: legalUrl("terms", language, config).url, label: t("legal.terms") },
    "{privacy}": { href: legalUrl("privacy", language, config).url, label: t("legal.privacy") },
  };
  return (
    <p className="login-legal">
      {t("legal.inline")
        .split(/(\{terms\}|\{privacy\})/)
        .map((part, index) =>
          links[part] ? (
            <a key={index} href={links[part].href} target="_blank" rel="noreferrer">
              {links[part].label}
            </a>
          ) : (
            part
          ),
        )}
    </p>
  );
}

/** Port of UniShare/Features/Auth/LoginView.swift with Telegram / VK sign-in. */
export function Landing() {
  const t = useT();
  const config = useApp((state) => state.config);
  const signInDev = useApp((state) => state.signInDev);
  const gate = useApp((state) => state.gate);
  const [devName, setDevName] = useState("");

  // Inside Telegram and VK there is nothing to sign in with by hand: a signed-out launch is either
  // a person who has not accepted the rules yet or one who has just deleted the account.
  if (gate) return <PlatformGate gate={gate} mark={<LoginMark />} />;

  return (
    <div className="screen login" style={{ paddingBottom: 0 }}>
      <div className="col" style={{ gap: 22, maxWidth: 520, margin: "0 auto", padding: "calc(var(--safe-top) + 32px) 24px calc(var(--safe-bottom) + 24px)", minHeight: "100%", justifyContent: "center", position: "relative" }}>
        <motion.div className="col" style={{ alignItems: "center", gap: 8, textAlign: "center" }} initial={{ opacity: 0, scale: 0.86 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: "spring", stiffness: 140, damping: 16, delay: 0.08 }}>
          <LoginMark />
          <h1 style={{ fontSize: 34, fontWeight: 800, letterSpacing: "-0.02em", margin: "8px 0 0" }}>{t("app.name")}</h1>
          <span style={{ fontSize: 17, fontWeight: 600, color: "var(--text-2)" }}>{t("landing.title")}</span>
        </motion.div>

        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.12 }}>
          <SampleCard />
          <ul className="login-points">
            <li>{t("landing.point.profile")}</li>
            <li>{t("landing.point.match")}</li>
          </ul>
        </motion.div>

        <motion.div className="col" style={{ gap: 12 }} initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.18 }}>
          {/* Plain glass; each provider's colour stays in its own glyph. */}
          {config?.telegramBotUsername && (
            <GlassButton
              className="gp-cta gp-flat"
              icon={<BrandIcon file="telegram.svg" size={20} color={PROVIDER_COLORS.telegram} />}
              onClick={() => platform.openLink(telegramAppLink(config.telegramBotUsername!, config.telegramAppShortName, inviteDeepLink()))}
            >
              {t("landing.telegram")}
            </GlassButton>
          )}
          {config?.vkAppId && (
            <GlassButton className="gp-cta gp-flat" icon={<BrandIcon file="vk.svg" size={20} color={PROVIDER_COLORS.vk} />} onClick={() => platform.openLink(vkAppLink(config.vkAppId!, config.referrals?.vk ? inviteDeepLink() : undefined))}>
              {t("landing.vk")}
            </GlassButton>
          )}
          {config?.telegramBotUsername && config.telegramLoginWidget && (
            <>
              <div className="row" style={{ gap: 12 }}>
                <span className="grow" style={{ height: 1, background: "color-mix(in srgb, var(--text-2) 25%, transparent)" }} />
                <span className="secondary" style={{ fontSize: 12, fontWeight: 500 }}>
                  {t("auth.or")}
                </span>
                <span className="grow" style={{ height: 1, background: "color-mix(in srgb, var(--text-2) 25%, transparent)" }} />
              </div>
              <TelegramLoginWidget bot={config.telegramBotUsername} />
            </>
          )}
          {config?.devAuth && (
            <form
              className="col"
              style={{ gap: 10, marginTop: 4 }}
              onSubmit={(event) => {
                event.preventDefault();
                if (devName.trim().length >= 3) void signInDev(devName.trim());
              }}
            >
              {/* glisse's field look in CSS (glass-profile.css: gp-glass), a capsule like the button under it. */}
              <label className="field gp-field gp-glass">
                <input value={devName} onChange={(event) => setDevName(event.target.value)} placeholder={t("landing.dev.placeholder")} />
              </label>
              <GlassButton className="gp-cta gp-flat" type="submit" disabled={devName.trim().length < 3}>
                {t("landing.dev")}
              </GlassButton>
            </form>
          )}
          {config && <LegalLine />}
        </motion.div>
      </div>
    </div>
  );
}

export function AuthErrorScreen() {
  const t = useT();
  const error = useApp((state) => state.authError);
  return (
    <div className="screen login">
      <div className="col" style={{ gap: 16, alignItems: "center", textAlign: "center", maxWidth: 420, margin: "0 auto", padding: "0 24px", minHeight: "100%", justifyContent: "center", position: "relative" }}>
        <LoginMark size={72} />
        <span style={{ fontSize: 22, fontWeight: 700 }}>{t("auth.failed")}</span>
        <span className="secondary" style={{ fontSize: 14 }}>
          {error}
        </span>
        <GlassButton variant="filled" className="gp-cta gp-flat" style={{ marginTop: 8 }} icon={<RefreshCw />} onClick={() => void useApp.getState().boot()}>
          {t("auth.retry")}
        </GlassButton>
      </div>
    </div>
  );
}
