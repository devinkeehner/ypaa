import config from "@payload-config";
import { getPayload } from "payload";
import { normalizeApnsToken, sendApnsBroadcast } from "@/lib/apns";
import { canAccessArea } from "@/lib/crm-access";
import { expoProgramPushAvailability, normalizeExpoToken, sendExpoProgramRelease } from "@/lib/expo-program-push";
import { isMobileProgramReleased } from "@/lib/mobile-program";
import { ensureMobilePushRetention, MOBILE_PUSH_CUTOFF, mobilePushAvailability } from "@/lib/mobile-push-retention";

export const runtime = "nodejs";
export const maxDuration = 60;

const collection = "program-release-subscriptions";
const broadcasts = "mobile-push-broadcasts";
const emptyResult = { accepted: 0, rejected: 0, unconfirmed: 0 };

function errorResponse(error: string, status: number) {
  return Response.json({ error }, { status });
}

export async function POST(request: Request) {
  const deadline = Date.now() + 50000;
  const url = new URL(request.url);
  const host = request.headers.get("host") || url.host;
  const protocol = request.headers.get("x-forwarded-proto") || url.protocol.slice(0, -1);
  if (request.headers.get("origin") !== `${protocol}://${host}`) {
    return errorResponse("Same-origin requests are required.", 403);
  }

  try {
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: request.headers });
    if (!canAccessArea(user, "program", true)) return errorResponse("Program management access is required.", 403);
    if (!await isMobileProgramReleased(payload)) return errorResponse("Release the program before sending an alert.", 409);
    if (Date.now() >= MOBILE_PUSH_CUTOFF) return errorResponse("The program is live. Push alerts for this convention have ended.", 410);

    await ensureMobilePushRetention(payload, collection);
    const recipients = await payload.find({
      collection,
      select: { token: true, updatedAt: true },
      depth: 0,
      limit: 2000,
      overrideAccess: true,
    });
    if (recipients.hasNextPage) return errorResponse("The program is live. The recipient count exceeds the broadcast limit.", 422);

    const apple = [];
    const expo = [];
    for (const { id, token, updatedAt } of recipients.docs) {
      const appleToken = normalizeApnsToken(token);
      const expoToken = normalizeExpoToken(token);
      if (appleToken) apple.push({ id, token: appleToken, updatedAt });
      else if (expoToken) expo.push(expoToken);
    }
    if (!apple.length && !expo.length) return Response.json(emptyResult);

    const apns = apple.length ? mobilePushAvailability() : null;
    const expoPush = expo.length ? expoProgramPushAvailability() : null;
    if ((apns && apns.status !== 204) || (expoPush && expoPush.status !== 204)) {
      return errorResponse("The program is live. Push delivery is unavailable for one or more platforms. Retry after restoring push delivery.", 503);
    }

    let claimId: string;
    try {
      const claim = await payload.create({
        collection: broadcasts,
        data: { announcementId: "program-release" },
        overrideAccess: true,
      });
      claimId = claim.id;
    } catch {
      return errorResponse("The program is live. The release alert could not be reserved. It may already have been sent.", 409);
    }

    const [appleResult, expoResult] = await Promise.allSettled([
      apns?.status === 204
        ? sendApnsBroadcast(apns.configuration, apple, { programRelease: true, cutoff: MOBILE_PUSH_CUTOFF, deadline })
        : { ...emptyResult, inactive: [] },
      expoPush?.status === 204 ? sendExpoProgramRelease(expoPush.accessToken, expo, deadline) : emptyResult,
    ]);
    const ios = appleResult.status === "fulfilled" ? appleResult.value : { ...emptyResult, unconfirmed: apple.length, inactive: [] };
    const android = expoResult.status === "fulfilled" ? expoResult.value : { ...emptyResult, unconfirmed: expo.length };
    const result = {
      accepted: ios.accepted + android.accepted,
      rejected: ios.rejected + android.rejected,
      unconfirmed: ios.unconfirmed + android.unconfirmed,
    };

    if (ios.inactive.length) {
      await payload.delete({
        collection,
        where: { or: ios.inactive.map(({ id, updatedAt }) => ({ id: { equals: id }, updatedAt: { equals: updatedAt } })) },
        overrideAccess: true,
      }).catch(() => undefined);
    }
    if (result.accepted === 0 && result.unconfirmed === 0) {
      await payload.delete({ collection: broadcasts, id: claimId, overrideAccess: true });
      return errorResponse("The program is live. The push providers rejected all requests. Check push delivery settings and retry.", 502);
    }
    return Response.json(result);
  } catch {
    return errorResponse("The release alert result is unavailable. Check the saved program setting before retrying.", 503);
  }
}
