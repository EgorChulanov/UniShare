// Port of UniShare/Features/Profile/ProductTransparencyView.swift.
import { Bell, ChevronRight, FileText, KeyRound, Lock, MessageSquareWarning, UserCheck, UserCircle2 } from "lucide-react";
import { IconAirShare, IconBoost, IconFeed, IconMatch, IconSafety } from "../components/icons";
import type { ReactNode } from "react";
import { useT } from "../i18n/i18n";
import { Sheet } from "../components/ui";
import { showLegal } from "./LegalSheet";

function FeatureRow({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <div className="group-row" style={{ alignItems: "flex-start", padding: "14px 16px" }}>
      <span style={{ width: 24, display: "flex", justifyContent: "center", color: "var(--accent-text)", paddingTop: 2 }}>{icon}</span>
      <div className="grow col" style={{ gap: 3 }}>
        <span style={{ fontSize: 17, fontWeight: 600 }}>{title}</span>
        <span className="secondary" style={{ fontSize: 15 }}>
          {detail}
        </span>
      </div>
    </div>
  );
}

function SafetyRow({ icon, text }: { icon: ReactNode; text: string }) {
  return (
    <div className="group-row" style={{ alignItems: "flex-start" }}>
      <span style={{ width: 24, display: "flex", justifyContent: "center", color: "var(--accent-text)", paddingTop: 2 }}>{icon}</span>
      <span className="grow" style={{ fontSize: 16 }}>
        {text}
      </span>
    </div>
  );
}

export function TransparencySheet() {
  const t = useT();
  return (
    <Sheet title={t("transparency.title")}>
      <div className="container form">
        <div className="group-title">{t("transparency.features")}</div>
        <div className="group">
          <FeatureRow icon={<IconFeed size={20} />} title={t("transparency.feed.title")} detail={t("transparency.feed.detail")} />
          {/* Invite program: what else moves a card up, said in the open. */}
          <FeatureRow icon={<IconBoost size={20} />} title={t("transparency.boost.title")} detail={t("transparency.boost.detail")} />
          <FeatureRow icon={<IconMatch size={20} />} title={t("transparency.chat.title")} detail={t("transparency.chat.detail")} />
          {/* The iOS text speaks of Bluetooth; this client finds people nearby by approximate location. */}
          <FeatureRow icon={<IconAirShare size={20} />} title={t("transparency.airshare.title")} detail={t("about.airshare.detail")} />
          <FeatureRow icon={<UserCircle2 size={20} />} title={t("transparency.profile.title")} detail={t("transparency.profile.detail")} />
        </div>
        <div className="group-title">{t("transparency.safety")}</div>
        <div className="group">
          <SafetyRow icon={<IconSafety size={20} />} text={t("transparency.not.marketplace")} />
          <SafetyRow icon={<KeyRound size={20} />} text={t("transparency.no.credentials")} />
          <SafetyRow icon={<MessageSquareWarning size={20} />} text={t("transparency.report")} />
        </div>
        <div className="group-title">{t("about.rules")}</div>
        <div className="group">
          <SafetyRow icon={<UserCheck size={20} />} text={t("about.age")} />
          <SafetyRow icon={<Bell size={20} />} text={t("about.notifications")} />
          <button className="group-row with-icon" onClick={() => showLegal("terms")}>
            <span className="ico">
              <FileText size={20} />
            </span>
            <span className="grow">{t("legal.title.terms")}</span>
            <ChevronRight size={16} className="secondary" style={{ opacity: 0.6 }} />
          </button>
          <button className="group-row with-icon" onClick={() => showLegal("privacy")}>
            <span className="ico">
              <Lock size={20} />
            </span>
            <span className="grow">{t("legal.title.privacy")}</span>
            <ChevronRight size={16} className="secondary" style={{ opacity: 0.6 }} />
          </button>
        </div>
      </div>
    </Sheet>
  );
}
