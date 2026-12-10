// Staff only: individual staff authentication and appointment management.
// Env vars: STAFF_SESSION_SECRET, STAFF_SETUP_SECRET, PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";
import { authenticate, login, bootstrapDoctor, manageStaff, changeOwnPassword } from "./lib/staff-auth.mjs";
import { allow } from "./lib/rate-limit.mjs";
import { pushEndpointOk } from "./lib/push-endpoint.mjs";

export const config = { path: "/api/admin" };

const j = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const waNumber = (p) => {
  let d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  else if (d.startsWith("270")) d = "27" + d.slice(3); // "+27 (0)82..." typed with the trunk zero
  else if (d.startsWith("0")) d = "27" + d.slice(1);
  return d.length >= 10 && d.length <= 15 ? d : "";
};

function message(a) {
  if (a.status === "confirmed")
    return `Hi ${a.name}, your appointment at H Evans Optometrist is confirmed.\n\n${a.service}\n${a.date} at ${a.time}\n2697 Kiepersol Street, Extension 3, Eldorado Park\n\nPlease bring your current spectacles, contact lenses and medical aid card. To change your booking, call 065 928 8938.`;
  return `Hi ${a.name}, sorry, we can't fit you in for ${a.service} on ${a.date} at ${a.time}. Please book another time at hevansoptometrist.co.za or call 065 928 8938.`;
}
// The confirmation link is handed out once, by the whatsapp_confirm action below. The list only carries the "declined" message link.
const waLink = (a) => !a.whatsappConsent || a.status !== "declined" || !waNumber(a.phone) ? "" : `https://wa.me/${waNumber(a.phone)}?text=${encodeURIComponent(message(a))}`;
const tooMany = () => j({ error: "Too many attempts. Please wait 15 minutes and try again." }, 429);
const confirmLink = (a) => `https://wa.me/${waNumber(a.phone)}?text=${encodeURIComponent(message({ ...a, status: "confirmed" }))}`;


export default async (req) => {
  if (req.method !== "POST") return j({ error: "POST only" }, 405);
  let b;
  try { b = await req.json(); }
  catch { return j({ error: "Invalid request." }, 400); }
  if (!b || typeof b !== "object" || Array.isArray(b)) return j({ error: "Invalid request." }, 400);
  if (b.action === "bootstrap") {
    if (!(await allow(req, "staff-bootstrap", { max: 5 }))) return tooMany();
    try { return j({ user: await bootstrapDoctor(b) }); }
    catch (error) { return j({ error: error.message || "Could not set up the doctor account." }, 400); }
  }

  if (b.action === "login") {
    const who = String(b.username || "").trim().toLowerCase().slice(0, 64);
    if (!(await allow(req, "staff-login", { max: 10 })) || !(await allow(req, "staff-login-user", { max: 10, extra: who }))) return tooMany();
    try {
      const result = await login(b.username, b.password, b.remember === true);
      if (!result) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        return j({ error: "Incorrect username or password." }, 401);
      }
      return j(result);
    } catch (error) {
      return j({ error: error.message || "Login is not configured." }, 500);
    }
  }

  const actor = await authenticate(b.token);
  if (!actor) return j({ error: "Please sign in again." }, 401);

  if (b.action === "push_public_key") {
    return j({ publicKey: process.env.PUSH_VAPID_PUBLIC_KEY || "" });
  }

  if (b.action === "push_subscribe" || b.action === "push_unsubscribe") {
    const pushStore = getStore("staff-push-subscriptions");
    const endpoint = String(b.subscription?.endpoint || b.endpoint || "").trim();
    // Unsubscribe only deletes our own record, so it also accepts endpoints stored before the allowlist existed.
    const valid = b.action === "push_unsubscribe" ? endpoint.startsWith("https://") && endpoint.length <= 2048 : pushEndpointOk(endpoint);
    if (!valid) {
      return j({ error: "Invalid push subscription." }, 400);
    }
    const key = crypto.createHash("sha256").update(actor.id + ":" + endpoint).digest("hex");
    if (b.action === "push_unsubscribe") {
      await pushStore.delete(key);
      return j({ ok: true });
    }
    const subscription = b.subscription;
    if (!subscription || !subscription.keys?.p256dh || !subscription.keys?.auth) {
      return j({ error: "Incomplete push subscription." }, 400);
    }
    await pushStore.setJSON(key, {
      userId: actor.id,
      endpoint,
      keys: {
        p256dh: String(subscription.keys.p256dh),
        auth: String(subscription.keys.auth)
      },
      created: new Date().toISOString()
    });
    return j({ ok: true });
  }

  if (b.action === "change_password") {
    try {
      const result = await changeOwnPassword(actor, b.currentPassword, b.newPassword, b.remember === true);
      if (result.status) {
        const status = result.status;
        delete result.status;
        return j(result, status);
      }
      return j(result);
    } catch (error) {
      console.error("Staff password change failed:", error?.message || error);
      return j({ error: "Could not change your password. Please try again." }, 500);
    }
  }

  if (b.action === "me") return j({ user: { id: actor.id, username: actor.username, name: actor.name, role: actor.role } });

  const staffResult = await manageStaff(actor, b);
  if (staffResult) {
    const status = staffResult.status || 200;
    delete staffResult.status;
    return j(staffResult, status);
  }

  const store = getStore("appointments");

  // One-time "Confirm via WhatsApp": records which staff member sent it, then returns the pre-written message link once.
  if (b.action === "whatsapp_confirm" || b.action === "whatsapp_reset") {
    const a = await store.get(String(b.id || ""), { type: "json" });
    if (!a) return j({ error: "Not found" }, 404);
    const item = (x) => ({ ...x, wa: waLink(x) });
    const snapshot = { name: a.name || "", service: a.service || "", date: a.date || "", time: a.time || "" };
    if (b.action === "whatsapp_reset") {
      if (actor.role !== "doctor") return j({ error: "Only the doctor can allow a resend." }, 403);
      delete a.whatsappConfirmedAt; delete a.whatsappConfirmedBy;
      await store.setJSON(a.id, a);
      await getStore("staff-activity").setJSON(crypto.randomUUID(), { type: "whatsapp_confirmation_reset", appointmentId: a.id, appointmentSnapshot: snapshot, staffId: actor.id, staffName: actor.name, at: new Date().toISOString() });
      return j({ item: item(a) });
    }
    if (a.status !== "confirmed") return j({ error: "Approve the appointment first.", item: item(a) }, 400);
    if (!a.whatsappConsent) return j({ error: "The patient did not agree to WhatsApp messages. Please phone them.", item: item(a) }, 400);
    if (a.whatsappConfirmedAt) return j({ error: "A WhatsApp confirmation was already sent by " + (a.whatsappConfirmedBy?.name || "a staff member") + ".", item: item(a) }, 409);
    if (!waNumber(a.phone)) return j({ error: "That phone number doesn’t look right for WhatsApp. Please phone the patient.", item: item(a) }, 400);
    a.whatsappConfirmedAt = new Date().toISOString();
    a.whatsappConfirmedBy = { id: actor.id, name: actor.name, username: actor.username };
    await store.setJSON(a.id, a);
    await getStore("staff-activity").setJSON(crypto.randomUUID(), { type: "whatsapp_confirmation", appointmentId: a.id, appointmentSnapshot: snapshot, staffId: actor.id, staffName: actor.name, at: a.whatsappConfirmedAt });
    return j({ item: item(a), link: confirmLink(a) });
  }

  if (b.action === "activity") {
    if (actor.role !== "doctor") return j({ error: "Only the doctor can view the activity log." }, 403);
    const activityStore = getStore("staff-activity");
    const { blobs } = await activityStore.list();
    const events = (await Promise.all(blobs.map((blob) => activityStore.get(blob.key, { type: "json" })))).filter(Boolean);
    events.sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
    const recent = events.slice(0, 100);
    const entries = await Promise.all(recent.map(async (event) => {
      const appointment = event.appointmentId ? await store.get(event.appointmentId, { type: "json" }) : null;
      return {
        type: event.type || "activity",
        status: event.status || "",
        staffName: event.staffName || "Unknown staff member",
        at: event.at || null,
        appointment: appointment ? {
          name: appointment.name || "",
          service: appointment.service || "",
          date: appointment.date || "",
          time: appointment.time || ""
        } : (event.appointmentSnapshot || null)
      };
    }));
    return j({ items: entries });
  }
  if (b.action === "list") {
    const { blobs } = await store.list();
    const items = (await Promise.all(blobs.map((x) => store.get(x.key, { type: "json" })))).filter(Boolean);
    items.sort((p, q) => (p.iso + p.time).localeCompare(q.iso + q.time) || p.created.localeCompare(q.created));
    return j({ items: items.map((a) => ({ ...a, wa: waLink(a) })) });
  }
  if (b.action === "delete") {
    const id = String(b.id);
    const appointment = await store.get(id, { type: "json" });
    if (!appointment) return j({ error: "Not found" }, 404);
    await getStore("staff-activity").setJSON(crypto.randomUUID(), {
      type: "appointment_deleted",
      appointmentId: id,
      appointmentSnapshot: {
        name: appointment.name || "",
        service: appointment.service || "",
        date: appointment.date || "",
        time: appointment.time || ""
      },
      status: "deleted",
      staffId: actor.id,
      staffName: actor.name,
      at: new Date().toISOString()
    });
    await store.delete(id);
    return j({ ok: true });
  }
  if (b.action === "update" && ["pending", "confirmed", "declined"].includes(b.status)) {
    const a = await store.get(String(b.id), { type: "json" });
    if (!a) return j({ error: "Not found" }, 404);
    a.status = b.status; a.updated = new Date().toISOString();
    if (b.status !== "confirmed") { delete a.whatsappConfirmedAt; delete a.whatsappConfirmedBy; } // a new confirmation is needed if it is approved again
    a.updatedBy = { id: actor.id, name: actor.name, username: actor.username };
    await store.setJSON(a.id, a);
    await getStore("staff-activity").setJSON(crypto.randomUUID(), { type: "appointment_status", appointmentId: a.id, status: b.status, staffId: actor.id, staffName: actor.name, at: a.updated });
    return j({ item: { ...a, wa: waLink(a) } });
  }
  const rs = getStore("reviews");
  if (b.action === "reviews") {
    const { blobs } = await rs.list();
    const items = (await Promise.all(blobs.map((x) => rs.get(x.key, { type: "json" })))).filter(Boolean);
    items.sort((p, q) => q.created.localeCompare(p.created));
    return j({ items });
  }
  if (b.action === "review_set") {
    const id = String(b.id);
    if (b.status === "delete") { await rs.delete(id); return j({ ok: true }); }
    if (!["approved", "rejected", "pending"].includes(b.status)) return j({ error: "Bad status" }, 400);
    const r = await rs.get(id, { type: "json" });
    if (!r) return j({ error: "Not found" }, 404);
    r.status = b.status;
    await rs.setJSON(id, r);
    return j({ item: r });
  }
  return j({ error: "Unknown action" }, 400);
};
