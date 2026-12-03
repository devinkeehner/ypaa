import config from "@payload-config";
import { getPayload } from "payload";

import type { VenueMap } from "@/payload-types";

export const dynamic = "force-dynamic";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

function normalizeFloor(floor?: string | null) {
  return floor?.trim().replace(/\s+/g, " ") || "Convention level";
}

function mapCoordinate(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function imageDimension(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function publicImage(media: VenueMap["image"]) {
  if (!media || typeof media !== "object" || (media.mimeType && !media.mimeType.startsWith("image/"))) return null;
  const url = media.url?.trim();
  if (!url || /[\s\\]/.test(url)) return null;
  const relative = url.startsWith("/") && !url.startsWith("//");
  if (!relative && !url.startsWith("https://")) return null;
  try {
    const parsed = new URL(url, "https://necypaact.com");
    if (parsed.username || parsed.password || (relative && parsed.pathname.startsWith("//"))) return null;
    const revision = Date.parse(media.updatedAt);
    if (Number.isFinite(revision)) parsed.searchParams.set("v", revision.toString(36));
    return {
      url: relative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.href,
      width: imageDimension(media.width),
      height: imageDimension(media.height),
    };
  } catch {
    return null;
  }
}

export async function GET() {
  try {
    const payload = await getPayload({ config });
    const { docs: maps } = await payload.find({
      collection: "venue-maps",
      where: { status: { equals: "published" } },
      select: { title: true, floor: true, altText: true, description: true, image: true },
      // Payload generates the public upload URL from the selected filename after reading the document.
      populate: { media: { filename: true, url: true, width: true, height: true, mimeType: true, updatedAt: true } },
      sort: ["displayOrder", "id"],
      pagination: false,
      depth: 1,
      overrideAccess: false,
    });
    if (!maps.length) return Response.json({ maps: [], rooms: [] }, { headers });

    const floors = new Map<string, string>();
    const publicMaps = maps.map((map) => {
      const label = normalizeFloor(map.floor);
      const key = label.toLowerCase();
      const floor = floors.get(key) ?? label;
      floors.set(key, floor);
      return {
        id: String(map.id),
        title: map.title?.trim() || `${floor} map`,
        floor,
        altText: map.altText?.trim() || `${floor} hotel floor plan`,
        description: map.description?.trim() || null,
        image: publicImage(map.image),
      };
    });

    const { docs: rooms } = await payload.find({
      collection: "rooms",
      select: {
        name: true, shortLabel: true, floor: true, accessible: true,
        directions: true, mapX: true, mapY: true, color: true,
      },
      sort: ["displayOrder", "id"],
      pagination: false,
      depth: 0,
      overrideAccess: false,
    });
    const publicRooms = rooms.flatMap((room) => {
      const floor = floors.get(normalizeFloor(room.floor).toLowerCase());
      if (!floor) return [];
      const mapX = mapCoordinate(room.mapX);
      const mapY = mapCoordinate(room.mapY);
      const name = room.name?.trim() || "Room";
      return [{
        id: String(room.id),
        name,
        shortLabel: room.shortLabel?.trim() || name,
        floor,
        accessible: room.accessible ?? null,
        directions: room.directions?.trim() || null,
        mapX: mapY === null ? null : mapX,
        mapY: mapX === null ? null : mapY,
        color: room.color && /^#[\da-f]{6}$/i.test(room.color) ? room.color : null,
      }];
    });

    return Response.json({ maps: publicMaps, rooms: publicRooms }, { headers });
  } catch {
    return Response.json({ error: "Hotel maps are temporarily unavailable." }, { status: 503, headers });
  }
}
