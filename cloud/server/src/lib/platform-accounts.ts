// Platform account handles (PSN ID, gamertag, friend code, …): reading them and
// deciding who may see them. Handles are contact details, so besides the owner
// they are shown only to people the owner is matched with (a chat exists).
import { HANDLE_PLATFORMS, isHandlePlatform, platformHandleUrl, type PlatformAccount } from "@unishare/shared";
import { query, queryOne, type Queryable } from "../db";

interface AccountRow {
  platform: string;
  handle: string;
  verified: boolean;
}

export async function loadPlatformAccounts(userId: string, db?: Queryable): Promise<PlatformAccount[]> {
  const rows = await query<AccountRow>(`select platform, handle, verified from platform_accounts where user_id = $1`, [userId], db);
  return rows
    .flatMap((row): PlatformAccount[] =>
      isHandlePlatform(row.platform)
        ? [{ platform: row.platform, handle: row.handle, url: platformHandleUrl(row.platform, row.handle), verified: row.verified }]
        : [],
    )
    .sort((a, b) => HANDLE_PLATFORMS.indexOf(a.platform) - HANDLE_PLATFORMS.indexOf(b.platform));
}

/**
 * The owner, or someone who shares a chat with them (a match of either kind) that the owner has not
 * removed. A removal holds until the owner writes in that chat again or matches anew, whatever the
 * other person sends.
 */
export async function canSeePlatformAccounts(viewerId: string, ownerId: string): Promise<boolean> {
  if (viewerId === ownerId) return true;
  const row = await queryOne<{ matched: boolean }>(
    `select exists (
       select 1 from chats
       where user_low = least($1::uuid, $2::uuid) and user_high = greatest($1::uuid, $2::uuid)
         and not ($2::uuid = any(hidden_for)) and not ($2::uuid = any(handles_hidden_for))
     ) as matched`,
    [viewerId, ownerId],
  );
  return Boolean(row?.matched);
}
