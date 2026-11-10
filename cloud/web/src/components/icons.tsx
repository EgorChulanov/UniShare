// UniShare's own icons for product concepts. Utilities (close, chevrons, copy…) stay on lucide.
// Grid 24, live area 20, stroke 2, round caps and joins. Product icons carry one filled
// "player dot" where a person is meant.
import type { ReactNode, SVGProps } from "react";

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref"> {
  size?: number;
  strokeWidth?: number;
  /** Solid variant, used for the selected tab. */
  filled?: boolean;
}

function Svg({ size = 24, strokeWidth = 2, filled: _filled, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...rest}
    >
      {children}
    </svg>
  );
}

const solid = { fill: "currentColor", stroke: "none" } as const;

/** Feed: the top card of a deck. */
export function IconFeed(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.5 4.5h9" />
      <rect x="4" y="8" width="16" height="12" rx="3" fill={props.filled ? "currentColor" : "none"} />
    </Svg>
  );
}

export function IconChats(props: IconProps) {
  return (
    <Svg {...props}>
      <path
        d="M6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H10l-4 3.5V16a2.5 2.5 0 0 1-2-2.5v-7A2.5 2.5 0 0 1 6.5 4z"
        fill={props.filled ? "currentColor" : "none"}
      />
    </Svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </Svg>
  );
}

export function IconLike(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z" fill={props.filled ? "currentColor" : "none"} />
    </Svg>
  );
}

export function IconPass(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 6l12 12M18 6L6 18" />
    </Svg>
  );
}

/** A match: two players on one ring. */
export function IconMatch(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9.6 5.4A7 7 0 0 1 18.6 14.4M14.4 18.6A7 7 0 0 1 5.4 9.6" />
      <circle cx="7" cy="7" r="2.4" {...solid} />
      <circle cx="17" cy="17" r="2.4" {...solid} />
    </Svg>
  );
}

/** AirShare: a player and the people within reach. */
export function IconAirShare(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="2.2" {...solid} />
      <path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 19a10 10 0 0 1 0-14M19 5a10 10 0 0 1 0 14" />
    </Svg>
  );
}

/** Skills: an open book. */
export function IconSkills(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 6.5C10.5 5 8.3 4.5 4 4.5v13c4.3 0 6.5.5 8 2 1.5-1.5 3.7-2 8-2v-13c-4.3 0-6.5.5-8 2zM12 6.5v13" />
    </Svg>
  );
}

export function IconTeammates(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="9" cy="8.5" r="3.2" />
      <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0M17.2 14.3a4.6 4.6 0 0 1 3.3 5.2" />
      <circle cx="17" cy="8.5" r="2.2" {...solid} />
    </Svg>
  );
}

export function IconGames(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M7.5 7h9a5 5 0 0 1 0 10c-1.6 0-2.4-1.5-4.5-1.5S9.1 17 7.5 17a5 5 0 0 1 0-10z" />
      <path d="M7.5 10.5v3M6 12h3" />
      <circle cx="16.5" cy="12" r="1.5" {...solid} />
    </Svg>
  );
}

/** A platform's game library: covers on a shelf. */
export function IconLibrary(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="5" height="16" rx="1.5" />
      <rect x="11" y="4" width="5" height="16" rx="1.5" />
      <path d="M19 6.5l1.5 13" />
    </Svg>
  );
}

export function IconInvite(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="8.5" r="3.4" {...solid} />
      <path d="M3.5 20a6.5 6.5 0 0 1 13 0M19 7v6M16 10h6" />
    </Svg>
  );
}

export function IconReward(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="7.5" width="18" height="3.5" rx="1" />
      <path d="M5 11v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7M12 7.5V20" />
      <path d="M12 7.5c-1-2.5-2.4-3.7-4-3.7a1.85 1.85 0 0 0 0 3.7zM12 7.5c1-2.5 2.4-3.7 4-3.7a1.85 1.85 0 0 1 0 3.7z" />
    </Svg>
  );
}

/** Feed boost: the profile moves up. */
export function IconBoost(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 12l6-6 6 6M6 18.5l6-6 6 6" />
    </Svg>
  );
}

export function IconSafety(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3.5l7 2.5v5.5c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z" />
      <path d="M9 12l2.2 2.2L15 10.4" />
    </Svg>
  );
}

export function IconPC(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4.5" width="18" height="11.5" rx="2" />
      <path d="M9 20h6M12 16v4" />
    </Svg>
  );
}

export function IconPhone(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="7" y="3" width="10" height="18" rx="2.5" />
      <path d="M11 17.5h2" />
    </Svg>
  );
}

/** The UniShare mark: a U and the same shape turned over, locked together. One colour. */
export function Logo({ size = 24, ...rest }: Omit<IconProps, "strokeWidth" | "filled">) {
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" fill="currentColor" aria-hidden {...rest}>
      <path d="M48 144V328A152 152 0 0 0 352 328V184A40 40 0 0 0 272 184V328A72 72 0 0 1 128 328V144Z" />
      <path d="M464 368V184A152 152 0 0 0 160 184V328A40 40 0 0 0 240 328V184A72 72 0 0 1 384 184V368Z" opacity="0.62" />
    </svg>
  );
}
