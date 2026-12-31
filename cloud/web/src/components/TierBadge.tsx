// Invite tier insignia: five glyphs drawn here (the same hand as the preset avatars in ui.tsx),
// used as the badge next to a name, in the tier ladder of the Invite sheet and as avatar emblems.
import type { ComponentType } from "react";
import type { LucideProps } from "lucide-react";
import type { InviteTierId } from "@unishare/shared";
import { useT } from "../i18n/i18n";
import "../styles/invite.css";

type Glyph = ComponentType<LucideProps>;

const frame = (size: LucideProps["size"], strokeWidth: LucideProps["strokeWidth"]) => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});

/** Two linked rings: a pair. */
const DuoGlyph: Glyph = ({ size = 24, strokeWidth = 2, fill: _fill, fillOpacity: _opacity, ...props }) => (
  <svg {...frame(size, strokeWidth)} {...props}>
    <circle cx="8.6" cy="12" r="5.1" />
    <circle cx="15.4" cy="12" r="5.1" />
  </svg>
);

/** Three points of a formation. */
const SquadGlyph: Glyph = ({ size = 24, strokeWidth = 2, fill: _fill, fillOpacity: _opacity, ...props }) => (
  <svg {...frame(size, strokeWidth)} {...props}>
    <path d="M12 6.4 6.6 16.6h10.8z" opacity="0.5" />
    <circle cx="12" cy="6" r="2.7" fill="currentColor" stroke="none" />
    <circle cx="6.2" cy="17" r="2.7" fill="currentColor" stroke="none" />
    <circle cx="17.8" cy="17" r="2.7" fill="currentColor" stroke="none" />
  </svg>
);

/** Three rank stripes. */
const StackGlyph: Glyph = ({ size = 24, strokeWidth = 2, fill: _fill, fillOpacity: _opacity, ...props }) => (
  <svg {...frame(size, strokeWidth)} {...props}>
    <path d="M5 9.4 12 5l7 4.4" />
    <path d="M5 14.4 12 10l7 4.4" />
    <path d="M5 19.4 12 15l7 4.4" />
  </svg>
);

/** A shield with a stripe. */
const RaidGlyph: Glyph = ({ size = 24, strokeWidth = 2, fill = "none", fillOpacity, ...props }) => (
  <svg {...frame(size, strokeWidth)} {...props}>
    <path d="M12 3 5 5.8v5.6c0 4.3 2.9 7.6 7 9.6 4.1-2 7-5.3 7-9.6V5.8z" fill={fill} fillOpacity={fillOpacity} />
    <path d="M8.6 12.6 12 9.8l3.4 2.8" />
  </svg>
);

/** A banner with a star: the head of a guild. */
const GuildGlyph: Glyph = ({ size = 24, strokeWidth = 2, fill = "none", fillOpacity, ...props }) => (
  <svg {...frame(size, strokeWidth)} {...props}>
    <path d="M6 3.5h12v15.2l-6-3.4-6 3.4z" fill={fill} fillOpacity={fillOpacity} />
    <path d="m12 6.6 1.05 2.2 2.35.3-1.7 1.65.42 2.35L12 12l-2.12 1.1.42-2.35-1.7-1.65 2.35-.3z" fill="currentColor" stroke="none" />
  </svg>
);

export const TIER_GLYPHS: Record<InviteTierId, Glyph> = {
  duo: DuoGlyph,
  squad: SquadGlyph,
  stack: StackGlyph,
  raid: RaidGlyph,
  guild: GuildGlyph,
};

/**
 * The badge next to a player's name. `onDark` is for the violet card faces and heroes (white on
 * a translucent chip); otherwise it takes the accent colour of the theme.
 */
export function TierBadge({ tier, size = 22, onDark }: { tier: InviteTierId | null | undefined; size?: number; onDark?: boolean }) {
  const t = useT();
  if (!tier) return null;
  const Glyph = TIER_GLYPHS[tier];
  const label = t("invite.tier.badge", t(`invite.tier.${tier}`));
  return (
    <span className={`tier-badge ${onDark ? "on-dark" : ""}`} data-tier={tier} role="img" aria-label={label} title={label} style={{ width: size, height: size }}>
      <Glyph size={Math.round(size * 0.68)} strokeWidth={2.3} />
    </span>
  );
}
