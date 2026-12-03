import { MOBILE_PUSH_CUTOFF, mobilePushEnabled } from "./mobile-push-retention";

export function normalizeExpoToken(value: unknown) {
  return typeof value === "string" && /^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]{10,160}\]$/.test(value) ? value : null;
}

export function expoProgramPushAvailability() {
  if (Date.now() >= MOBILE_PUSH_CUTOFF) return { status: 410 } as const;
  const accessToken = process.env.EXPO_PUSH_ACCESS_TOKEN?.trim();
  return mobilePushEnabled() && accessToken ? { status: 204, accessToken } as const : { status: 503 } as const;
}

export async function sendExpoProgramRelease(accessToken: string, tokens: string[], deadline: number) {
  const result = { accepted: 0, rejected: 0, unconfirmed: 0 };
  for (let offset = 0; offset < tokens.length; offset += 100) {
    const remaining = Math.min(deadline, MOBILE_PUSH_CUTOFF) - Date.now();
    if (remaining <= 0) {
      result.rejected += tokens.length - offset;
      break;
    }
    const batch = tokens.slice(offset, offset + 100);
    try {
      const response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(batch.map(to => ({
          to,
          title: "The program is live",
          body: "Open the app to explore the convention schedule.",
          data: { kind: "program-release" },
          channelId: "convention",
          expiration: Math.floor(Math.min(Date.now() + 3600000, MOBILE_PUSH_CUTOFF) / 1000),
        }))),
        signal: AbortSignal.timeout(Math.min(7000, remaining)),
      });
      if (response.status >= 400 && response.status < 500) {
        result.rejected += batch.length;
        continue;
      }
      if (!response.ok) throw new Error("Expo push unavailable");
      const { data } = await response.json();
      if (!Array.isArray(data) || data.length !== batch.length) throw new Error("Invalid Expo push response");

      for (const ticket of data) {
        if (ticket?.status === "ok") result.accepted++;
        else if (ticket?.status === "error") result.rejected++;
        else result.unconfirmed++;
      }
    } catch {
      result.unconfirmed += batch.length;
    }
  }
  return result;
}
