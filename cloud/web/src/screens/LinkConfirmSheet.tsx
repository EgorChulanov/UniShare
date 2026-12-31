// The question an `l_<token>` deep link ends in. Opening such a link never links anything by
// itself: the person is signed in to their own account first, then sees whose profile the link
// belongs to and has to press "Link". Cancel is the default answer; a link someone else sent
// should end there. Mounted once in App.tsx, above every screen (it can come up during onboarding).
import { AnimatePresence, motion, useIsPresent } from "framer-motion";
import { useApp, type LinkOffer } from "../app/store";
import { useT } from "../i18n/i18n";
import { platform } from "../platform/platform";
import { Avatar, Spinner, useEscape } from "../components/ui";

function Dialog({ offer }: { offer: LinkOffer }) {
  const t = useT();
  const confirm = useApp((state) => state.confirmLink);
  const dismiss = useApp((state) => state.dismissLink);
  useEscape(dismiss, useIsPresent());
  const { preview, busy } = offer;
  const owner = preview.owner.username;
  const provider = t(`link.provider.${preview.provider ?? (platform.kind === "vk" ? "vk" : "telegram")}`);

  return (
    <>
      <motion.div className="backdrop" style={{ zIndex: 86 }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={busy ? undefined : dismiss} />
      <motion.div className="action-sheet" style={{ zIndex: 87 }} role="alertdialog" aria-modal initial={{ y: "110%" }} animate={{ y: 0 }} exit={{ y: "110%" }} transition={{ type: "spring", stiffness: 420, damping: 40 }}>
        <div className="group-box material">
          <div className="head" style={{ padding: "20px 20px 18px", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
            <Avatar url={preview.owner.avatarUrl} name={preview.owner.username} size={64} />
            <div style={{ fontSize: 17, fontWeight: 700, lineHeight: 1.3, color: "var(--text)" }}>
              {preview.canLink ? t("link.confirm.title", provider, owner) : t("link.refused.title")}
            </div>
            <div style={{ fontSize: 14, lineHeight: 1.45, color: "var(--text-2)" }}>
              {preview.canLink ? t("link.confirm.text", provider, owner) : t(`link.refused.${preview.reason ?? "no_identity"}`, owner, provider)}
            </div>
            {preview.canLink && preview.identityName && (
              <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text-2)" }}>{t("link.confirm.identity", preview.identityName)}</div>
            )}
          </div>
          {preview.canLink && (
            <button
              disabled={busy}
              onClick={() => {
                platform.haptic("light");
                void confirm();
              }}
            >
              {busy ? <Spinner size={20} /> : t("link.confirm.accept")}
            </button>
          )}
        </div>
        <div className="group-box material">
          {/* With a keyboard, Enter lands on the safe answer. On a phone focus would only draw an outline. */}
          <button className="cancel" autoFocus={window.matchMedia("(hover: hover) and (pointer: fine)").matches} disabled={busy} onClick={dismiss}>
            {preview.canLink ? t("link.confirm.cancel") : t("common.ok")}
          </button>
        </div>
      </motion.div>
    </>
  );
}

export function LinkConfirmSheet() {
  const offer = useApp((state) => state.linkOffer);
  return <AnimatePresence>{offer && <Dialog key={offer.token} offer={offer} />}</AnimatePresence>;
}
