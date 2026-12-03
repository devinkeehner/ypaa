import type { Payload } from "payload";

export async function isMobileProgramReleased(payload: Payload) {
  const settings = await payload.findGlobal({ slug: "mobile-program", depth: 0, select: { released: true }, overrideAccess: true });
  return settings?.released === true;
}
