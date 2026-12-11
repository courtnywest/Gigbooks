// Disconnects a bank: tells Plaid to drop the connection (so it stops
// syncing, and stops counting toward Plaid's billing), then removes it here.
// Approved and dismissed transactions stay; ones still waiting for review go.
// Body: { connectionId } -> { ok: true }
import { admin, cors, json, plaid, requireUser } from "../_shared/plaid.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await requireUser(req);
    if (!user) return json({ error: "Please sign in again." }, 401);
    const { connectionId } = await req.json().catch(() => ({}));
    if (typeof connectionId !== "string") return json({ error: "Missing connection." }, 400);

    const { data: conn } = await admin.from("bank_connections")
      .select("id, user_id, plaid_access_token").eq("id", connectionId).maybeSingle();
    // Only the owner can disconnect their bank.
    if (!conn || conn.user_id !== user.id) return json({ error: "Bank connection not found." }, 404);

    try {
      await plaid("/item/remove", { access_token: conn.plaid_access_token });
    } catch (e) {
      // Already gone at Plaid (or the login expired): still remove it here.
      console.error("item/remove", e);
    }

    const del1 = await admin.from("bank_transactions").delete().eq("bank_connection_id", conn.id).eq("status", "unclassified");
    if (del1.error) throw del1.error;
    const del2 = await admin.from("bank_connections").delete().eq("id", conn.id);
    if (del2.error) throw del2.error;
    return json({ ok: true });
  } catch (e) {
    console.error(e);
    return json({ error: "Couldn't disconnect that account." }, 500);
  }
});
