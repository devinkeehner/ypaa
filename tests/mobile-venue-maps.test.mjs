import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function loadMapFeed(find) {
  const path = "../app/(payload)/api/mobile-venue-maps/route.ts";
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name) => {
    if (name === "@payload-config") return {};
    if (name === "payload") return { getPayload: async () => ({ find }) };
    throw new Error(`Unexpected dependency: ${name}`);
  });
  return exports;
}

test("published mobile maps include only matching floors and public room details", async () => {
  const firstMapRevision = "2026-12-01T12:00:00.000Z";
  const maps = [
    {
      id: 1,
      status: "published",
      title: "Hotel ballroom",
      floor: " Meeting  Level ",
      altText: "Ballroom floor plan.",
      description: "Registration is by the escalators.",
      image: { filename: "ballroom.png", url: "/api/media/file/ballroom.png", width: 900, height: 600, mimeType: "image/png", updatedAt: firstMapRevision, filesize: 789 },
    },
    {
      id: 2,
      status: "published",
      title: "Convention rooms",
      floor: "",
      altText: "",
      image: { filename: "convention.png", url: "https://assets.example.invalid/convention.png", width: -1, mimeType: "image/png" },
    },
    { id: 3, status: "draft", title: "Private map", floor: "Draft floor" },
  ];
  const rooms = [
    {
      id: 11, name: "Main Ballroom", shortLabel: "Ballroom", floor: "meeting level", accessible: false,
      directions: "Take the stairs.", mapX: 0, mapY: 100, color: "#E85E27", notes: "Internal room notes", capacity: 500,
    },
    { id: 12, name: "Quiet Room", floor: null, mapX: 120, mapY: 20, color: "rebeccapurple" },
    { id: 13, name: "Off-map room", floor: "Draft floor", mapX: 12, mapY: 34 },
  ];

  const { GET } = loadMapFeed(async (options) => {
    assert.equal(options.overrideAccess, false);
    assert.deepEqual(options.sort, ["displayOrder", "id"]);
    if (options.collection === "venue-maps") {
      assert.deepEqual(options.where, { status: { equals: "published" } });
      assert.equal(options.depth, 1);
      assert.equal(options.populate.media.width, true);
      assert.equal(options.populate.media.height, true);
      assert.equal(options.populate.media.updatedAt, true);
      const docs = maps.filter((map) => map.status === options.where.status.equals).map((map) => ({
        ...map,
        image: map.image && {
          ...map.image,
          // Simulate Payload's upload URL generation when the populated filename is present.
          url: options.populate.media.filename ? map.image.url : undefined,
        },
      }));
      return { docs };
    }
    assert.equal(options.collection, "rooms");
    assert.equal(options.depth, 0);
    assert.ok(!Object.hasOwn(options.select, "notes"));
    return { docs: rooms };
  });

  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await response.json(), {
    maps: [
      {
        id: "1", title: "Hotel ballroom", floor: "Meeting Level", altText: "Ballroom floor plan.",
        description: "Registration is by the escalators.",
        image: { url: `/api/media/file/ballroom.png?v=${Date.parse(firstMapRevision).toString(36)}`, width: 900, height: 600 },
      },
      {
        id: "2", title: "Convention rooms", floor: "Convention level", altText: "Convention level hotel floor plan",
        description: null, image: { url: "https://assets.example.invalid/convention.png", width: null, height: null },
      },
    ],
    rooms: [
      {
        id: "11", name: "Main Ballroom", shortLabel: "Ballroom", floor: "Meeting Level", accessible: false,
        directions: "Take the stairs.", mapX: 0, mapY: 100, color: "#E85E27",
      },
      {
        id: "12", name: "Quiet Room", shortLabel: "Quiet Room", floor: "Convention level",
        accessible: null, directions: null, mapX: null, mapY: null, color: null,
      },
    ],
  });

  maps[0].image.updatedAt = "2026-12-02T12:00:00.000Z";
  const replaced = await (await GET()).json();
  assert.equal(replaced.maps[0].image.url, `/api/media/file/ballroom.png?v=${Date.parse(maps[0].image.updatedAt).toString(36)}`);

  maps[0].status = "draft";
  const refreshed = await (await GET()).json();
  assert.deepEqual(refreshed.maps.map((map) => map.id), ["2"]);
  assert.deepEqual(refreshed.rooms.map((room) => room.id), ["12"]);
});

test("mobile maps tolerate unsupported assets and fail closed on read errors", async () => {
  const assets = [
    { url: "/map/..//assets.example.invalid/map.png", mimeType: "image/png" },
    { url: "//assets.example.invalid/map.png", mimeType: "image/png" },
    { url: "http://assets.example.invalid/map.png", mimeType: "image/png" },
    { url: "https://user:password@assets.example.invalid/map.png", mimeType: "image/png" },
    { url: "/api/media/file/tour.mp4", mimeType: "video/mp4" },
    null,
  ];
  const { GET } = loadMapFeed(async ({ collection }) => ({
    docs: collection === "venue-maps"
      ? assets.map((image, index) => ({ id: index, title: "Hotel floor", image }))
      : [],
  }));
  const response = await GET();
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).maps.map((map) => map.image), assets.map(() => null));

  const empty = loadMapFeed(async ({ collection }) => {
    assert.equal(collection, "venue-maps");
    return { docs: [] };
  });
  assert.deepEqual(await (await empty.GET()).json(), { maps: [], rooms: [] });

  const failed = loadMapFeed(async () => { throw new Error("Internal failure."); });
  const error = await failed.GET();
  assert.equal(error.status, 503);
  assert.equal(error.headers.get("cache-control"), "no-store");
  assert.deepEqual(await error.json(), { error: "Hotel maps are temporarily unavailable." });
});
