import { createHash, randomUUID } from "node:crypto";
import type { Payload } from "payload";

type NarrationKind = "session" | "faq";
type ContentRef = { kind: NarrationKind; id: string };
type SessionSpeech = {
  title: string;
  startAt: string;
  endAt: string;
  room: { name: string };
  shortDescription?: string | null;
  language?: string | null;
  accessibility?: string | null;
};
type StoredNarration = {
  _id: string;
  fingerprint?: string;
  voiceId?: string;
  audio?: string;
  lease?: { id: string; expiresAt: Date };
};

const modelId = "eleven_multilingual_v2";
const outputFormat = "mp3_22050_32";
const maxTextLength = 5000;
const maxAudioBytes = 2 * 1024 * 1024;
const conferenceDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric",
});
const conferenceTime = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "numeric", minute: "2-digit",
});

export function parseNarrationRef(kind: string, id: string): ContentRef | null {
  if ((kind === "session" || kind === "faq") && /^[a-f\d]{24}$/i.test(id)) {
    return { kind, id: id.toLowerCase() };
  }
  return null;
}

function narrationKey({ kind, id }: ContentRef) {
  return `${kind}:${id}`;
}

function joinSpeech(parts: Array<string | null | undefined>) {
  return parts.flatMap((part) => {
    const cleaned = part?.trim().replace(/\s+/g, " ");
    return cleaned ? [/[.!?]["'”’)]*$/.test(cleaned) ? cleaned : `${cleaned}.`] : [];
  }).join(" ");
}

export function sessionSpeech(session: SessionSpeech) {
  const start = new Date(session.startAt);
  const end = new Date(session.endAt);
  const hasStart = Number.isFinite(start.getTime());
  const hasEnd = hasStart && Number.isFinite(end.getTime()) && end > start;
  const date = hasStart ? conferenceDate.format(start) : "";
  const endDate = hasEnd ? conferenceDate.format(end) : "";
  const time = hasStart
    ? `${date}, at ${conferenceTime.format(start)}${hasEnd ? ` to ${endDate !== date ? `${endDate}, ` : ""}${conferenceTime.format(end)}` : ""} Eastern time`
    : null;
  return joinSpeech([
    session.title, time, session.room.name, session.shortDescription,
    session.language?.trim() ? `Language: ${session.language}` : null,
    session.accessibility?.trim() ? `Accessibility: ${session.accessibility}` : null,
  ]);
}

export function faqSpeech(faq: { question: string; answer: string }) {
  return joinSpeech([faq.question, faq.answer]);
}

export async function readNarrationSpeech(payload: Payload, ref: ContentRef): Promise<string | null> {
  if (ref.kind === "faq") {
    const { docs: [faq] } = await payload.find({
      collection: "mobile-faqs", limit: 1, depth: 0, overrideAccess: true,
      where: { id: { equals: ref.id }, published: { equals: true } },
      select: { question: true, answer: true },
    });
    return faq ? faqSpeech(faq) : null;
  }

  const { docs: [session] } = await payload.find({
    collection: "program-sessions", limit: 1, depth: 1, overrideAccess: true,
    where: { id: { equals: ref.id }, status: { equals: "published" } },
    select: { title: true, startAt: true, endAt: true, room: true, shortDescription: true, language: true, accessibility: true },
    populate: { rooms: { name: true } },
  });
  if (!session?.room || typeof session.room !== "object") return null;
  return sessionSpeech({ ...session, room: session.room });
}

function fingerprint(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function narrationCollection(payload: Payload) {
  const database = payload.db.connection.db;
  if (!database) throw new Error("Narration database unavailable");
  // Keep audio and generation leases private to server code.
  return database.collection<StoredNarration>("mobile_narrations");
}

type NarrationCandidate = { id: string | number; text: string };

export async function matchingNarrationURLs(
  payload: Payload, kind: NarrationKind, candidates: NarrationCandidate[],
): Promise<Map<string, string>> {
  const fingerprints = new Map(candidates.map(({ id, text }) => [String(id), fingerprint(text)]));
  const urls = new Map<string, string>();
  if (!fingerprints.size) return urls;

  try {
    const rows = await narrationCollection(payload).find(
      { _id: { $in: [...fingerprints.keys()].map(id => narrationKey({ kind, id })) }, fingerprint: { $exists: true } },
      { projection: { fingerprint: 1 } },
    ).toArray();
    for (const row of rows) {
      const id = row._id.slice(kind.length + 1);
      if (fingerprints.get(id) === row.fingerprint) urls.set(id, `/api/mobile-narration/${kind}/${id}`);
    }
  } catch {
    // The written feed remains available when optional audio metadata cannot be read.
  }
  return urls;
}

export async function readNarrationAudio(payload: Payload, ref: ContentRef, text: string) {
  const row = await narrationCollection(payload).findOne(
    { _id: narrationKey(ref), fingerprint: fingerprint(text) },
    { projection: { audio: 1 } },
  );
  return row?.audio ? Buffer.from(row.audio, "base64") : null;
}

function getVoiceConfig() {
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  const voiceId = process.env.ELEVENLABS_VOICE_ID?.trim();
  return apiKey && voiceId && /^[A-Za-z0-9_-]+$/.test(voiceId) ? { apiKey, voiceId } : null;
}

async function createAudio(text: string, { apiKey, voiceId }: NonNullable<ReturnType<typeof getVoiceConfig>>) {
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=${outputFormat}`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "Content-Type": "application/json", Accept: "audio/mpeg" },
    body: JSON.stringify({ text, model_id: modelId }),
    signal: AbortSignal.timeout(35000),
    redirect: "error",
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("audio/mpeg") || !response.body) {
    await response.body?.cancel();
    throw new Error("ElevenLabs did not return audio");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxAudioBytes) {
        await reader.cancel();
        throw new Error("Narration exceeds the audio size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length === 0) throw new Error("ElevenLabs returned an empty audio file");
  return Buffer.concat(chunks, length).toString("base64");
}

export async function generateNarration(payload: Payload, ref: ContentRef) {
  const voice = getVoiceConfig();
  if (!voice) return "unconfigured";
  const text = await readNarrationSpeech(payload, ref);
  if (!text) return "unpublished";
  if (text.length > maxTextLength) return "too-long";

  const key = narrationKey(ref);
  const hash = fingerprint(text);
  const collection = narrationCollection(payload);
  const lease = { id: randomUUID(), expiresAt: new Date(Date.now() + 65000) };

  try {
    await collection.updateOne(
      {
        _id: key,
        $and: [
          { $or: [{ lease: { $exists: false } }, { "lease.expiresAt": { $lte: new Date() } }] },
          { $or: [{ fingerprint: { $ne: hash } }, { voiceId: { $ne: voice.voiceId } }] },
        ],
      },
      { $set: { lease } },
      { upsert: true },
    );
  } catch (error) {
    // The same key already exists when current audio or another editor's lease wins.
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== 11000) throw error;
    const ready = await collection.findOne({ _id: key, fingerprint: hash, voiceId: voice.voiceId }, { projection: { _id: 1 } });
    return ready ? "current" : "generating";
  }

  let completed = false;
  try {
    const audio = await createAudio(text, voice);
    if (await readNarrationSpeech(payload, ref) !== text) return "changed";
    const written = await collection.updateOne(
      { _id: key, "lease.id": lease.id },
      { $set: { audio, fingerprint: hash, voiceId: voice.voiceId }, $unset: { lease: "" } },
    );
    completed = written.matchedCount > 0;
    return completed ? "generated" : "generating";
  } finally {
    // Allow an immediate retry after failure. The lease also expires if cleanup is unavailable.
    if (!completed) {
      await collection.updateOne({ _id: key, "lease.id": lease.id }, { $unset: { lease: "" } }).catch(() => undefined);
    }
  }
}
