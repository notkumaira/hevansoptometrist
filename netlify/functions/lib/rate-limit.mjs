// Best-effort per-IP throttle stored in Netlify Blobs. Concurrent requests can
// race (Blobs has no atomic increment), so treat this as abuse damping, not a hard limit.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export const clientIp = (req) =>
  req.headers.get("x-nf-client-connection-ip") ||
  req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  "unknown";

export async function allow(req, bucket, { max = 8, windowMs = 15 * 60 * 1000, extra = "" } = {}) {
  const key = crypto.createHash("sha256").update(bucket + ":" + clientIp(req) + ":" + extra).digest("hex");
  try {
    const store = getStore("rate-limits");
    const now = Date.now();
    const record = await store.get(key, { type: "json" });
    const active = record && record.until > now;
    if (active && record.count >= max) return false;
    await store.setJSON(key, active ? { count: record.count + 1, until: record.until } : { count: 1, until: now + windowMs });
    return true;
  } catch (error) {
    // A storage hiccup must not lock everyone out.
    console.error("Rate limit check failed:", error?.message || error);
    return true;
  }
}
