// Out-of-app notifications: a Telegram bot message or a VK community message
// with a button that opens UniShare right on the relevant chat.
import { encodeDeepLink, webLink, type DeepLink, type InviteTierId } from "@unishare/shared";
import { config } from "./config";
import { query } from "./db";
import { isConnected } from "./realtime";
import { sendTelegramNotification } from "./bot/telegram";
import { sendVkNotification } from "./bot/vk";

type Language = "ru" | "en" | "uk" | "be";

const TEXT: Record<Language, Record<"match" | "message" | "request" | "open" | "photo" | "referral" | "referralTier", string>> = {
  ru: {
    match: "Мэтч с {name}. Чат открыт, можно писать.",
    message: "{name}: {text}",
    request: "Твою анкету лайкнули: {name}.",
    open: "Открыть UniShare",
    photo: "Фото",
    referral: "{name} теперь в UniShare по твоей ссылке. Плюс 3 дня буста анкеты.",
    referralTier: "{name} теперь в UniShare по твоей ссылке. У тебя новый значок на анкете: «{tier}».",
  },
  en: {
    match: "Matched with {name}. The chat is open.",
    message: "{name}: {text}",
    request: "{name} liked your profile.",
    open: "Open UniShare",
    photo: "Photo",
    referral: "{name} joined UniShare through your link. 3 more days of profile boost.",
    referralTier: "{name} joined UniShare through your link. New badge on your card: “{tier}”.",
  },
  uk: {
    match: "Метч із {name}. Чат відкрито, можна писати.",
    message: "{name}: {text}",
    request: "Твою анкету лайкнули: {name}.",
    open: "Відкрити UniShare",
    photo: "Фото",
    referral: "{name} тепер в UniShare за твоїм посиланням. Плюс 3 дні бусту анкети.",
    referralTier: "{name} тепер в UniShare за твоїм посиланням. У тебе новий значок на анкеті: «{tier}».",
  },
  be: {
    match: "Мэтч з {name}. Чат адкрыты, можна пісаць.",
    message: "{name}: {text}",
    request: "Тваю анкету лайкнулі: {name}.",
    open: "Адкрыць UniShare",
    photo: "Фота",
    referral: "{name} цяпер у UniShare па тваёй спасылцы. Плюс 3 дні буста анкеты.",
    referralTier: "{name} цяпер у UniShare па тваёй спасылцы. У цябе новы значок на анкеце: «{tier}».",
  },
};

interface Recipient {
  language: Language;
  telegram_id: string | null;
  telegram_can_message: boolean;
  vk_id: string | null;
  vk_can_message: boolean;
}

async function recipient(userId: string): Promise<Recipient | null> {
  const rows = await query<Recipient>(
    `select u.language,
            tg.provider_user_id as telegram_id, coalesce(tg.can_message, false) as telegram_can_message,
            vk.provider_user_id as vk_id, coalesce(vk.can_message, false) as vk_can_message
     from users u
     left join user_identities tg on tg.user_id = u.uid and tg.provider = 'telegram'
     left join user_identities vk on vk.user_id = u.uid and vk.provider = 'vk'
     where u.uid = $1 and u.account_state = 'active'`,
    [userId],
  );
  return rows[0] ?? null;
}

const lastMessageNotice = new Map<string, number>();
const MESSAGE_NOTICE_INTERVAL = 5 * 60_000;

async function deliver(userId: string, render: (t: (typeof TEXT)["ru"]) => string, link: DeepLink, channels = { vk: true }): Promise<void> {
  const target = await recipient(userId);
  if (!target) return;
  const t = TEXT[target.language] ?? TEXT.ru;
  const text = render(t);
  const url = webLink(config.publicUrl, link);
  const tasks: Promise<unknown>[] = [];
  if (target.telegram_id && target.telegram_can_message) {
    tasks.push(sendTelegramNotification(target.telegram_id, text, t.open, url));
  }
  if (channels.vk && target.vk_id && target.vk_can_message) {
    tasks.push(sendVkNotification(target.vk_id, text, t.open, encodeDeepLink(link)));
  }
  await Promise.allSettled(tasks);
}

function clip(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function notifyMatch(userId: string, partnerName: string, chatId: string): void {
  void deliver(userId, (t) => t.match.replace("{name}", partnerName), { kind: "chat", chatId }).catch(() => undefined);
}

export function notifyRequest(userId: string, fromName: string): void {
  if (isConnected(userId)) return;
  void deliver(userId, (t) => t.request.replace("{name}", fromName), { kind: "screen", screen: "chats" }).catch(() => undefined);
}

export function notifyMessage(userId: string, senderName: string, chatId: string, text: string | null): void {
  if (isConnected(userId)) return;
  const key = `${userId}:${chatId}`;
  const now = Date.now();
  if (now - (lastMessageNotice.get(key) ?? 0) < MESSAGE_NOTICE_INTERVAL) return;
  lastMessageNotice.set(key, now);
  if (lastMessageNotice.size > 50_000) lastMessageNotice.clear();
  void deliver(
    userId,
    (t) => t.message.replace("{name}", senderName).replace("{text}", text ? clip(text) : t.photo),
    { kind: "chat", chatId },
  ).catch(() => undefined);
}

const TIER_NAMES: Record<Language, Record<InviteTierId, string>> = {
  ru: { duo: "Дуо", squad: "Сквад", stack: "Стак", raid: "Рейд", guild: "Гильдмастер" },
  en: { duo: "Duo", squad: "Squad", stack: "Stack", raid: "Raid", guild: "Guildmaster" },
  uk: { duo: "Дуо", squad: "Сквад", stack: "Стак", raid: "Рейд", guild: "Гільдмайстер" },
  be: { duo: "Дуа", squad: "Сквад", stack: "Стак", raid: "Рэйд", guild: "Гільдмайстар" },
};

export function inviteTierName(tier: InviteTierId, language: string): string {
  return (TIER_NAMES[language as Language] ?? TIER_NAMES.ru)[tier];
}

/**
 * An invite was confirmed. Like a like request: only when the inviter is not in the app (there the
 * realtime event shows a toast), and only through channels they allowed messages on.
 * `tier` is set when this invite also brought a new badge. Not in VK while REFERRALS_VK is off:
 * VK has not approved the program there, and the button would open nothing.
 */
export function notifyReferral(userId: string, friendName: string, tier: InviteTierId | null): void {
  if (isConnected(userId)) return;
  void deliver(userId, (t) => {
    if (!tier) return t.referral.replace("{name}", friendName);
    const language = (Object.keys(TEXT) as Language[]).find((key) => TEXT[key] === t) ?? "ru";
    return t.referralTier.replace("{name}", friendName).replace("{tier}", inviteTierName(tier, language));
  }, { kind: "screen", screen: "invite" }, { vk: config.referrals.vk }).catch(() => undefined);
}
