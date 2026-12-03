import config from "@payload-config";
import { getPayload } from "payload";
import { isMobileProgramReleased } from "@/lib/mobile-program";
import { parseNarrationRef, readNarrationAudio, readNarrationSpeech } from "@/lib/mobile-narration";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range",
  "X-Content-Type-Options": "nosniff",
};
type RouteContext = { params: Promise<{ kind: string; id: string }> };

function audioResponse(request: Request, audio: Uint8Array) {
  const audioHeaders = { ...headers, "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" };
  const length = audio.byteLength;
  const range = request.headers.get("range");
  const includeBody = request.method !== "HEAD";
  if (!range) {
    return new Response(includeBody ? new Uint8Array(audio) : null, {
      headers: { ...audioHeaders, "Content-Length": String(length) },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, length - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(length - 1, Number(match[2])) : length - 1;
  if (!match || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= length || start > end) {
    return new Response(null, { status: 416, headers: { ...audioHeaders, "Content-Range": `bytes */${length}` } });
  }
  return new Response(includeBody ? new Uint8Array(audio.subarray(start, end + 1)) : null, {
    status: 206,
    headers: {
      ...audioHeaders,
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${length}`,
    },
  });
}

export async function GET(request: Request, { params }: RouteContext) {
  const { kind, id } = await params;
  const ref = parseNarrationRef(kind, id);
  if (!ref) return new Response(null, { status: 404, headers });

  try {
    const payload = await getPayload({ config });
    if (ref.kind === "session" && !await isMobileProgramReleased(payload)) {
      return new Response(null, { status: 404, headers });
    }
    const text = await readNarrationSpeech(payload, ref);
    const audio = text && await readNarrationAudio(payload, ref, text);
    return audio ? audioResponse(request, audio) : new Response(null, { status: 404, headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}

export const HEAD = GET;
