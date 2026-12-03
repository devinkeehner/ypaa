import config from "@payload-config";
import { getPayload } from "payload";
import { canAccessArea } from "@/lib/crm-access";
import { generateNarration, parseNarrationRef } from "@/lib/mobile-narration";

export const runtime = "nodejs";
export const maxDuration = 60;

function errorResponse(error: string, status: number) {
  return Response.json({ error }, { status });
}

export async function POST(request: Request, context: { params: Promise<{ kind: string; id: string }> }) {
  const url = new URL(request.url);
  const host = request.headers.get("host") || url.host;
  const protocol = request.headers.get("x-forwarded-proto") || url.protocol.slice(0, -1);
  if (request.headers.get("origin") !== `${protocol}://${host}`) {
    return errorResponse("Same-origin requests are required.", 403);
  }

  const { kind, id } = await context.params;
  const ref = parseNarrationRef(kind, id);
  if (!ref) return errorResponse("This content could not be found.", 404);

  try {
    const payload = await getPayload({ config });
    const { user } = await payload.auth({ headers: request.headers });
    if (!canAccessArea(user, "program", true)) return errorResponse("Program management access is required.", 403);

    switch (await generateNarration(payload, ref)) {
      case "generated":
        return Response.json({ message: "Read-aloud audio is ready. It will appear in the app while this content is public." });
      case "current":
        return Response.json({ message: "Read-aloud audio already matches the saved text and voice." });
      case "unconfigured":
        return errorResponse("Set the ElevenLabs API key and voice ID on the Payload server to generate audio.", 503);
      case "unpublished":
        return errorResponse("Publish the item and save it before generating audio.", 409);
      case "too-long":
        return errorResponse("The saved text is too long for read-aloud audio. Shorten it to 5,000 characters or fewer.", 422);
      case "changed":
        return errorResponse("The saved text changed during generation. Try again with the latest version.", 409);
      case "generating":
        return errorResponse("Read-aloud audio is already being generated. Check back in a moment.", 409);
    }
  } catch {
    return errorResponse("Could not generate audio. Check the ElevenLabs configuration and try again.", 502);
  }
}
