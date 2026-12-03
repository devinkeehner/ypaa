import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function load(path, dependencies = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`);
    return dependencies[name];
  });
  return exports;
}

const narration = load("../lib/mobile-narration.ts", { "node:crypto": crypto });
const id = "0123456789abcdef01234567";
const sessionRef = { kind: "session", id };

test("staff generation sends only saved attendee-facing copy and reuses the current clip", async t => {
  const previous = process.env;
  process.env = { ...previous, ELEVENLABS_API_KEY: "test-key", ELEVENLABS_VOICE_ID: "test-voice" };
  t.after(() => { process.env = previous; });

  let row = {};
  const collection = {
    findOne: async (filter) => filter.fingerprint === row.fingerprint && filter.voiceId === row.voiceId ? row : null,
    updateOne: async (filter, update, options) => {
      if (options?.upsert && filter.$and[1].$or.every(field => Object.entries(field).every(([key, value]) => row[key] === value.$ne))) {
        throw Object.assign(new Error("Duplicate key"), { code: 11000 });
      }
      if (filter["lease.id"] && row.lease?.id !== filter["lease.id"]) return { matchedCount: 0 };
      row = { ...row, ...update.$set };
      if (update.$unset?.lease !== undefined) delete row.lease;
      return { matchedCount: 1 };
    },
  };
  const doc = {
    title: "Welcome meeting", startAt: "2027-01-02T01:30:00Z", endAt: "2027-01-02T02:30:00Z",
    room: { name: "Ballroom A" }, accessibility: "ASL interpretation.", internalNotes: "Keep this private.",
  };
  let published = true;
  const payload = {
    db: { connection: { db: { collection: () => collection } } },
    find: async ({ where }) => {
      assert.deepEqual(where, { id: { equals: id }, status: { equals: "published" } });
      return { docs: published ? [doc] : [] };
    },
  };
  const provider = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/test-voice\?output_format=mp3_/);
    assert.equal(options.headers["xi-api-key"], "test-key");
    return new Response(Uint8Array.from([73, 68, 51, 0]), { headers: { "content-type": "audio/mpeg" } });
  });
  assert.equal(await narration.generateNarration(payload, sessionRef), "generated");
  assert.equal(await narration.generateNarration(payload, sessionRef), "current");
  assert.equal(provider.mock.callCount(), 1);
  const submitted = JSON.parse(provider.mock.calls[0].arguments[1].body);
  assert.match(submitted.text, /Welcome meeting\. Friday, January 1, at 8:30 PM to 9:30 PM Eastern time\. Ballroom A\./);
  assert.match(submitted.text, /Accessibility: ASL interpretation\./);
  assert.doesNotMatch(submitted.text, /private/);
  assert.equal(Buffer.from(row.audio, "base64").byteLength, 4);
  assert.equal(row.lease, undefined);

  published = false;
  assert.equal(await narration.generateNarration(payload, sessionRef), "unpublished");
  assert.equal(provider.mock.callCount(), 1);
});

test("public audio closes when the program is hidden or the saved text is missing or stale", async t => {
  let released = false;
  let speech = "Current public text.";
  let audio = Buffer.from([73, 68, 51, 0]);
  const loadAudio = t.mock.fn(async () => audio);
  const loadSpeech = t.mock.fn(async () => speech);
  const route = load("../app/(payload)/api/mobile-narration/[kind]/[id]/route.ts", {
    "@payload-config": {},
    payload: { getPayload: async () => ({}) },
    "@/lib/mobile-program": { isMobileProgramReleased: async () => released },
    "@/lib/mobile-narration": { ...narration, readNarrationAudio: loadAudio, readNarrationSpeech: loadSpeech },
  });
  const path = `https://example.invalid/api/mobile-narration/session/${id}`;
  const context = { params: Promise.resolve(sessionRef) };

  assert.equal((await route.GET(new Request(path), context)).status, 404);
  assert.equal(loadSpeech.mock.callCount(), 0);
  assert.equal(loadAudio.mock.callCount(), 0);

  released = true;
  const partial = await route.GET(new Request(path, { headers: { range: "bytes=0-1" } }), context);
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 0-1/4");
  assert.equal(partial.headers.get("cache-control"), "no-store");
  assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), Uint8Array.from([73, 68]));
  const head = await route.HEAD(new Request(path, { method: "HEAD" }), context);
  assert.equal(head.headers.get("content-length"), "4");
  assert.equal(head.body, null);
  assert.equal((await route.GET(new Request(path, { headers: { range: "bytes=8-9" } }), context)).status, 416);

  audio = null;
  assert.equal((await route.GET(new Request(path), context)).status, 404);
  speech = null;
  assert.equal((await route.GET(new Request(path), context)).status, 404);
});

test("narration feed resolves only the fingerprint for current text", async () => {
  const faqID = "fedcba987654321001234567";
  const find = (_query, options) => {
    assert.deepEqual(options.projection, { fingerprint: 1 });
    return { toArray: async () => [
      { _id: `faq:${faqID}`, fingerprint: crypto.createHash("sha256").update("Current FAQ.").digest("hex") },
    ] };
  };
  const payload = { db: { connection: { db: { collection: () => ({ find }) } } } };
  const current = await narration.matchingNarrationURLs(payload, "faq", [{ id: faqID, text: "Current FAQ." }]);
  const revised = await narration.matchingNarrationURLs(payload, "faq", [{ id: faqID, text: "Revised FAQ." }]);
  assert.equal(current.get(faqID), `/api/mobile-narration/faq/${faqID}`);
  assert.equal(revised.has(faqID), false);
});

test("only same-origin requests from Program managers can generate audio", async t => {
  let canManage = false;
  const generate = t.mock.fn(async () => "generated");
  const route = load("../app/(payload)/api/admin/mobile-narration/[kind]/[id]/route.ts", {
    "@payload-config": {},
    payload: { getPayload: async () => ({ auth: async () => ({ user: {} }) }) },
    "@/lib/crm-access": { canAccessArea: (_, area, write) => canManage && area === "program" && write },
    "@/lib/mobile-narration": { ...narration, generateNarration: generate },
  });
  const context = { params: Promise.resolve(sessionRef) };
  const post = origin => new Request(`https://example.invalid/api/admin/mobile-narration/session/${id}`, {
    method: "POST", headers: { origin },
  });

  assert.equal((await route.POST(post("https://example.invalid"), context)).status, 403);
  canManage = true;
  assert.equal((await route.POST(post("https://different.invalid"), context)).status, 403);
  assert.equal(generate.mock.callCount(), 0);
  assert.equal((await route.POST(post("https://example.invalid"), context)).status, 200);
  assert.equal(generate.mock.callCount(), 1);
});
