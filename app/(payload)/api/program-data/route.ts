import { getPublishedProgramData } from "@/lib/program-data";

import config from "@payload-config";
import { getPayload } from "payload";
import { matchingNarrationURLs, sessionSpeech } from "@/lib/mobile-narration";
import { isMobileProgramReleased } from "@/lib/mobile-program";

export const dynamic = "force-dynamic";
const publicFeedHeaders = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

export async function GET() {
  try {
    const payload = await getPayload({ config });
    if (!await isMobileProgramReleased(payload)) {
      return Response.json({ released: false, sessions: [], rooms: [], maps: [] }, { headers: publicFeedHeaders });
    }

    const { sessions } = await getPublishedProgramData();
    const audioUrls = await matchingNarrationURLs(payload, "session", sessions.map(session => ({
      id: session.id,
      text: sessionSpeech(session),
    })));
    return Response.json(
      {
        released: true,
        sessions: sessions.map(({ id, title, sessionType, startAt, endAt, room, status, shortDescription, language, accessibility }) => ({
          id,
          title,
          sessionType,
          startAt,
          endAt,
          shortDescription,
          language,
          accessibility,
          room: { name: room.name },
          status,
          audioUrl: audioUrls.get(String(id)),
        })),
      },
      { headers: publicFeedHeaders },
    );
  } catch {
    return Response.json(
      { error: "The public program is temporarily unavailable." },
      { status: 503, headers: publicFeedHeaders },
    );
  }
}
