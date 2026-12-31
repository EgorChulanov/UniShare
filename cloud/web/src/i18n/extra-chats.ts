// Additional strings for the chats screens and the linked-accounts sheet (ru / en / uk / be).
type Dict = Record<string, string>;

export const chatsStrings: Record<"ru" | "en" | "uk" | "be", Dict> = {
  ru: {
    "chats.request.skills": "хочет познакомиться по навыкам",
    "chat.attach": "Прикрепить фото",
    "chat.more": "Ещё",
    "chat.back": "Назад",
    "chat.delete.confirm": "Удалить чат? Он вернётся, если собеседник напишет снова.",
    "chat.deleted": "Чат удалён",
    "chat.you": "Вы: ",
    "profile.link.short": "Привязать",
  },
  en: {
    "chats.request.skills": "wants to connect on skills",
    "chat.attach": "Attach photo",
    "chat.more": "More",
    "chat.back": "Back",
    "chat.delete.confirm": "Delete this chat? It comes back if the other person writes again.",
    "chat.deleted": "Chat deleted",
    "chat.you": "You: ",
    "profile.link.short": "Link",
  },
  uk: {
    "chats.request.skills": "хоче познайомитися за навичками",
    "chat.attach": "Прикріпити фото",
    "chat.more": "Ще",
    "chat.back": "Назад",
    "chat.delete.confirm": "Видалити чат? Він повернеться, якщо співрозмовник напише знову.",
    "chat.deleted": "Чат видалено",
    "chat.you": "Ви: ",
    "profile.link.short": "Прив'язати",
  },
  be: {
    "chats.request.skills": "хоча пазнаёміцца па навыках",
    "chat.attach": "Прымацаваць фота",
    "chat.more": "Яшчэ",
    "chat.back": "Назад",
    "chat.delete.confirm": "Выдаліць чат? Ён вернецца, калі суразмоўца напіша зноў.",
    "chat.deleted": "Чат выдалены",
    "chat.you": "Вы: ",
    "profile.link.short": "Прывязаць",
  },
};
