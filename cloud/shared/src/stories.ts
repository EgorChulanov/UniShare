import type { Story } from "./types";

/** The seeded stories about linking Telegram and VK (RU and EN). */
const LINKING_STORIES = /^[12]0000000-0000-4000-8000-000000000004$/;
/**
 * The seeded "how matching works" story ends with where the bot writes; inside VK that part is cut.
 * Both wordings: migration 002 and the rewrite in 009.
 */
const VK_STORY_TAIL =
  /,? (а бот (присылает уведомление прямо|напишет об этом) в Telegram или ВКонтакте|and the bot (notifies|tells) you in Telegram or VK)(?=\.)/;

/** Stories as the VK Mini App shows them: nothing that sends people to Telegram. */
export function storiesForVk(stories: Story[]): Story[] {
  return stories
    .filter((story) => !LINKING_STORIES.test(story.id) && !/^https?:\/\/(t\.me|telegram\.(me|org))\//i.test(story.ctaUrl ?? ""))
    .map((story) => ({ ...story, body: story.body.replace(VK_STORY_TAIL, "") }))
    // Whatever still names Telegram (a story written in the admin panel) is not shown in VK either.
    .filter((story) => !/telegram|телеграм/i.test(`${story.title} ${story.subtitle} ${story.body} ${story.ctaTitle ?? ""}`));
}
