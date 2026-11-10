// Invite program: what the owner sees in the Invite sheet.
import type { FastifyInstance } from "fastify";
import type { ReferralSummary } from "@unishare/shared";
import { requireSession } from "../auth/session";
import { HttpError } from "../lib/errors";
import { SlidingWindowLimit } from "../lib/ratelimit";
import { referralSummary, referralsEnabledFor } from "../referrals";

export async function referralRoutes(app: FastifyInstance): Promise<void> {
  // Each call re-checks waiting invites, so it is bounded per account.
  const summaryLimit = new SlidingWindowLimit(30, 60_000);

  /**
   * Own code, links, count, tier, progress, boost and the invited people. Everything is about
   * the session's own account: there is no parameter that names another user.
   */
  app.get("/api/me/referrals", async (request): Promise<ReferralSummary> => {
    const session = await requireSession(request);
    // REFERRALS_VK: inside the VK Mini App the program does not exist unless the owner turned it on.
    if (!referralsEnabledFor(session.client)) throw new HttpError(404, "The invite program is not available here", "referrals_unavailable");
    summaryLimit.assert(session.userId);
    return referralSummary(session.userId, session.client);
  });
}
