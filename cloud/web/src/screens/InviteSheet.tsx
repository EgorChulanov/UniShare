// Invite program ("Зови своих"): the personal link, progress to the next badge, what each badge
// gives, the boost and the invited friends. Entry points are passive rows (My Profile, Settings);
// nothing here ever opens by itself. Inside VK the server returns only the VK link.
import { Check, Copy, UserRound } from "lucide-react";
import { IconBoost, IconInvite, IconReward } from "../components/icons";
import { useCallback, useEffect, useState } from "react";
import { AVATAR_PRESETS, INVITE_TIERS, type ReferralFriendRow, type ReferralSummary } from "@unishare/shared";
import { useApp } from "../app/store";
import { api } from "../lib/api";
import { useI18n, useT } from "../i18n/i18n";
import { platform } from "../platform/platform";
import { Avatar, GlassButton, GlassIconButton, PresetAvatar, Segmented, Sheet, Spinner, Toggle, copyText } from "../components/ui";
import { TIER_GLYPHS, TierBadge } from "../components/TierBadge";

type LinkKind = "telegram" | "vk" | "web";

/** The link of the client the person is in comes first; the others are there to pick. */
function linkOptions(links: ReferralSummary["links"]): { kind: LinkKind; url: string }[] {
  const order: LinkKind[] = platform.kind === "telegram" ? ["telegram", "web", "vk"] : platform.kind === "vk" ? ["vk"] : ["web", "telegram", "vk"];
  return order.flatMap((kind) => (links[kind] ? [{ kind, url: links[kind]! }] : []));
}

export function InviteSheet() {
  const t = useT();
  const language = useI18n((state) => state.language);
  const setProfile = useApp((state) => state.setProfile);
  const toast = useApp((state) => state.toast);
  const toastError = useApp((state) => state.toastError);
  const [data, setData] = useState<ReferralSummary | null>(null);
  const [failed, setFailed] = useState(false);
  const [kind, setKind] = useState<LinkKind | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setData(await api.referrals());
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    // A friend was confirmed while the sheet is open (store.ts, the "referral" event).
    const refresh = () => void load();
    window.addEventListener("unishare:referral", refresh);
    return () => window.removeEventListener("unishare:referral", refresh);
  }, [load]);

  if (!data) {
    return (
      <Sheet title={t("invite.title")}>
        <div className="invite-state">
          {failed ? (
            <>
              <span>{t("invite.load.failed")}</span>
              <GlassButton accent onClick={() => void load()}>
                {t("invite.retry")}
              </GlassButton>
            </>
          ) : (
            <Spinner size={26} />
          )}
        </div>
      </Sheet>
    );
  }

  const options = linkOptions(data.links);
  const current = options.find((item) => item.kind === kind) ?? options[0];

  const copy = async () => {
    if (!current) return;
    platform.haptic("light");
    toast((await copyText(current.url)) ? t("invite.copied") : t("error.generic"), "success");
  };

  const share = async () => {
    if (!current) return;
    platform.haptic("medium");
    // The website without the Web Share API: the link goes to the clipboard, and we say so.
    if (platform.kind === "web" && !navigator.share) {
      await copy();
      return;
    }
    const sent = await platform.share({ url: current.url, text: t("invite.share.text") });
    // VKWebAppShare is only available to everyone after moderation: the copy is the fallback.
    if (!sent && platform.kind === "vk") await copy();
  };

  const setBadge = async (value: boolean) => {
    setData({ ...data, showBadge: value });
    try {
      setProfile(await api.updateMe({ showInviteBadge: value }));
    } catch (error) {
      setData({ ...data, showBadge: !value });
      toastError(error);
    }
  };

  const max = data.next?.invites ?? Math.max(data.confirmed, 1);
  const boostDate = data.boostUntil ? new Date(data.boostUntil).toLocaleDateString(language, { day: "numeric", month: "long" }) : null;

  return (
    <Sheet title={t("invite.title")}>
      <div className="container form invite-sheet">
        <p className="invite-lead">{t("invite.subtitle")}</p>
        {data.invitedBy && (
          <div className="invite-by">
            <Avatar url={data.invitedBy.avatarUrl} name={data.invitedBy.username} size={28} />
            <span className="ellipsis">{t("invite.invited.by", data.invitedBy.username)}</span>
          </div>
        )}
        {data.frozen && <div className="group-footer" style={{ color: "var(--red)" }}>{t("invite.frozen")}</div>}

        <div className="group-title">{t("invite.link")}</div>
        <div className="invite-card">
          {options.length > 1 && (
            <div style={{ marginBottom: 12 }}>
              <Segmented<LinkKind>
                id="invite-link"
                label={t("invite.link")}
                options={options.map((item) => ({ value: item.kind, label: t(`invite.link.${item.kind}`) }))}
                value={current.kind}
                onChange={setKind}
              />
            </div>
          )}
          {current && (
            <>
              <div className="invite-link-box">
                <span className="url" data-testid="invite-link">{current.url.replace(/^https?:\/\//, "")}</span>
                <GlassIconButton className="gp-flat" size={40} accent icon={<Copy strokeWidth={2.4} />} onClick={() => void copy()} aria-label={t("invite.copy")} />
              </div>
              <GlassButton variant="filled" className="gp-cta gp-flat invite-share" icon={<IconInvite />} onClick={() => void share()}>
                {t("invite.share")}
              </GlassButton>
            </>
          )}
        </div>

        <div className="group-title">{t("invite.progress")}</div>
        <div className="invite-card">
          <div className="invite-count">
            <div className="col grow" style={{ gap: 4 }}>
              <span className="l">{t("invite.count.label")}</span>
              <span className="n" data-testid="invite-confirmed">{data.confirmed}</span>
            </div>
            {data.tier && (
              <span className="row" style={{ gap: 8 }}>
                <span className="l">{t(`invite.tier.${data.tier}`)}</span>
                <TierBadge tier={data.tier} size={32} />
              </span>
            )}
          </div>
          <progress
            className="invite-progress"
            style={{ marginTop: 14 }}
            value={Math.min(data.confirmed, max)}
            max={max}
            aria-label={t("invite.progress.label", data.confirmed, max)}
          />
          <div className="invite-scale">
            <span>0</span>
            <span>{max}</span>
          </div>
          <p className="invite-next">
            <IconReward size={18} />
            {data.next ? t("invite.next", data.next.left, t(`invite.tier.${data.next.tier}`)) : t("invite.max")}
          </p>
          {data.pending > 0 && <p className="secondary" style={{ margin: "4px 0 0", fontSize: 13 }}>{t("invite.pending", data.pending)}</p>}
        </div>

        <div className="group-title">{t("invite.tiers")}</div>
        <div className="group">
          {INVITE_TIERS.map((tier) => {
            const reached = data.confirmed >= tier.invites;
            const Glyph = TIER_GLYPHS[tier.id];
            const preset = AVATAR_PRESETS.find((item) => item.unlock === tier.id);
            return (
              <div key={tier.id} className={`invite-tier ${reached ? "reached" : data.next?.tier === tier.id ? "next" : ""}`}>
                <span className="mark">
                  <Glyph size={20} strokeWidth={2.2} />
                </span>
                <div className="col grow" style={{ gap: 1, minWidth: 0 }}>
                  <span className="t">{t(`invite.tier.${tier.id}`)}</span>
                  <span className="s">{t("invite.tier.gives", t(`invite.tier.${tier.id}`))}</span>
                </div>
                <span className="need row" style={{ gap: 4 }}>
                  {reached ? (
                    <>
                      <Check size={14} strokeWidth={3} /> {t("invite.tier.reached")}
                    </>
                  ) : (
                    t("invite.tier.need", tier.invites)
                  )}
                </span>
                {preset && (
                  <span className="reward" aria-hidden>
                    <PresetAvatar preset={preset} size={36} />
                  </span>
                )}
              </div>
            );
          })}
        </div>

        <div className="group-title">{t("invite.boost.title")}</div>
        <div className="group">
          <div className="group-row with-icon">
            <span className="ico">
              <IconBoost size={22} />
            </span>
            <div className="col grow" style={{ gap: 2, minWidth: 0 }}>
              <span style={{ fontWeight: 600 }} data-testid="invite-boost">
                {data.boostDaysLeft > 0 && boostDate ? t("invite.boost.on", data.boostDaysLeft, boostDate) : t("invite.boost.off")}
              </span>
            </div>
          </div>
          <div className="group-row">
            <span className="grow">{t("invite.badge.show")}</span>
            <Toggle on={data.showBadge} onChange={(value) => void setBadge(value)} label={t("invite.badge.show")} />
          </div>
        </div>
        <div className="group-footer">{t("invite.boost.text")}</div>

        <div className="group-title">{t("invite.friends.title")}</div>
        {data.friends.length ? (
          <div className="group">
            {data.friends.map((friend) => (
              <FriendRow key={friend.id} friend={friend} />
            ))}
          </div>
        ) : (
          <div className="group-footer" style={{ marginTop: 0 }}>{t("invite.friends.empty")}</div>
        )}

        <div className="group-title">{t("invite.rules.title")}</div>
        <ul className="invite-rules">
          {[1, 2, 3, 4].map((index) => (
            <li key={index}>{t(`invite.rules.${index}`)}</li>
          ))}
        </ul>
      </div>
    </Sheet>
  );
}

function FriendRow({ friend }: { friend: ReferralFriendRow }) {
  const t = useT();
  const push = useApp((state) => state.push);
  const body = (
    <>
      {friend.user ? (
        <Avatar url={friend.user.avatarUrl} name={friend.user.username} size={40} />
      ) : (
        <span className="anon">
          <UserRound size={20} />
        </span>
      )}
      <span className="grow ellipsis" style={{ fontWeight: 600 }}>
        {friend.user?.username ?? t(friend.state === "pending" ? "invite.friend.anon" : "invite.friend.gone")}
      </span>
      <span className={`state ${friend.state}`}>{t(`invite.friend.${friend.state}`)}</span>
    </>
  );
  // Only a friend with a visible profile leads anywhere.
  return friend.user ? (
    <button className="group-row invite-friend" onClick={() => push({ type: "profile", uid: friend.user!.uid })}>
      {body}
    </button>
  ) : (
    <div className="group-row invite-friend">{body}</div>
  );
}
