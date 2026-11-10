// The invite program ("Зови своих"): one level, no money, no random prizes.
// An invite counts once the invited player finishes onboarding and is really active.

export const INVITE_TIERS = [
  { id: "duo", invites: 1 },
  { id: "squad", invites: 3 },
  { id: "stack", invites: 5 },
  { id: "raid", invites: 10 },
  { id: "guild", invites: 25 },
] as const;

export type InviteTierId = (typeof INVITE_TIERS)[number]["id"];

export const INVITE_RULES = {
  /** The invited player confirms the invite with this many swipes after onboarding... */
  swipesToConfirm: 5,
  /** ...or by coming back at least this many hours after signing up. */
  returnAfterHours: 20,
  /** A pending invite that is not confirmed within this time expires. */
  confirmWindowDays: 30,
  boostDaysPerInvite: 3,
  /** The boost never reaches further ahead than this. */
  boostMaxDaysAhead: 30,
  /** Every new player starts with a short boost; an invited one with a longer one. */
  newcomerBoostDays: 3,
  invitedBoostDays: 7,
  /** Confirmations per inviter; the excess waits as pending, it is not lost. */
  dailyCap: 10,
  monthlyCap: 60,
  /** Feed ranking points of a boosted card: the same as "online now", less than one shared wanted game (3). */
  boostScore: 2,
  /** How long a deleted platform account is remembered, so registering again is not a "new friend". */
  tombstoneDays: 180,
} as const;

/** 8 characters without i, l, o, 0 and 1. */
export const INVITE_CODE_PATTERN = /^[a-hjkmnp-z2-9]{8}$/;
export const INVITE_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** A code from user input: a bare code or the deep link payload `r_<code>`, any letter case. */
export function normalizeInviteCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 16) return null;
  const code = value.trim().replace(/^r_/i, "").toLowerCase();
  return INVITE_CODE_PATTERN.test(code) ? code : null;
}

export function inviteTier(confirmed: number): InviteTierId | null {
  let tier: InviteTierId | null = null;
  for (const item of INVITE_TIERS) if (confirmed >= item.invites) tier = item.id;
  return tier;
}

export function nextInviteTier(confirmed: number): { tier: InviteTierId; invites: number; left: number } | null {
  const next = INVITE_TIERS.find((item) => confirmed < item.invites);
  return next ? { tier: next.id, invites: next.invites, left: next.invites - confirmed } : null;
}

/** True when `confirmed` invites are enough for the tier. */
export function hasInviteTier(confirmed: number, tier: InviteTierId): boolean {
  return confirmed >= INVITE_TIERS.find((item) => item.id === tier)!.invites;
}

/** Only what the friend's public card already shows. */
export interface ReferralFriend {
  uid: string;
  username: string;
  avatarUrl: string | null;
}

export interface ReferralFriendRow {
  id: string;
  state: "pending" | "confirmed" | "expired" | "revoked";
  joinedAt: string;
  confirmedAt: string | null;
  /** Null until the friend finishes onboarding, and after their account is gone. */
  user: ReferralFriend | null;
}

export interface ReferralSummary {
  code: string;
  /** Links for each place the app runs in. Inside VK only the VK link is returned. */
  links: { telegram: string | null; vk: string | null; web: string | null };
  confirmed: number;
  pending: number;
  tier: InviteTierId | null;
  next: { tier: InviteTierId; invites: number; left: number } | null;
  boostUntil: string | null;
  /** Whole days of boost left, rounded up; 0 when the boost is off. */
  boostDaysLeft: number;
  showBadge: boolean;
  /** An admin paused the program for this account. */
  frozen: boolean;
  invitedBy: ReferralFriend | null;
  /** Newest first, at most 50. */
  friends: ReferralFriendRow[];
}

/** The owner's own view of the program, part of MyProfile. */
export interface MyInvites {
  confirmed: number;
  tier: InviteTierId | null;
  boostUntil: string | null;
  showBadge: boolean;
}

/** Referral numbers in the admin overview. */
export interface AdminReferralStats {
  total: number;
  pending: number;
  confirmed: number;
  revoked: number;
  confirmed24h: number;
  invited7d: number;
  boostedNow: number;
  /** Accounts with at least one confirmed invite. */
  inviters: number;
}

/** Referral info in the admin's user details. */
export interface AdminUserReferrals {
  code: string | null;
  confirmed: number;
  pending: number;
  revoked: number;
  tier: InviteTierId | null;
  boostUntil: string | null;
  frozen: boolean;
  invitedBy: { uid: string; username: string | null; state: string } | null;
}
