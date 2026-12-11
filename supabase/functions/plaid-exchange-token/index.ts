// Finishes a bank connection: swaps Plaid's one-time public token for the
// long-lived access token, stores it server-side, and pulls a first batch.
// Body: { publicToken, institutionName?, institutionId? } -> { connectionId, institutionName }
import { admin, cors, isPro, json, plaid, requireUser, syncDb } from "../_shared/plaid.ts";
import { syncConnection } from "../_shared/plaid_sync.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await requireUser(req);
    if (!user) return json({ error: "Please sign in again." }, 401);
    if (!(await isPro(user.id))) return json({ error: "This is a Pro feature." }, 402);
    const body = await req.json().catch(() => ({}));
    const publicToken = typeof body.publicToken === "string" ? body.publicToken : "";
    if (!publicToken) return json({ error: "Missing bank connection details." }, 400);
    const institutionName = typeof body.institutionName === "string" ? body.institutionName.slice(0, 120) : null;
    const institutionId = typeof body.institutionId === "string" ? body.institutionId.slice(0, 60) : null;

    const ex = await plaid("/item/public_token/exchange", { public_token: publicToken });

    // Reconnecting the same bank login updates the existing connection instead of duplicating it.
    const { data: conn, error } = await admin.from("bank_connections").upsert({
      user_id: user.id,
      plaid_item_id: ex.item_id,
      plaid_access_token: ex.access_token,
      institution_id: institutionId,
      institution_name: institutionName,
      status: "active",
      error_code: null,
    }, { onConflict: "plaid_item_id" }).select("id, user_id, plaid_access_token, sync_cursor").single();
    if (error) throw error;

    // Transactions are often not ready the moment a bank connects; that's fine,
    // "Sync now" (or the next sync) picks them up.
    let added = 0;
    try {
      const r = await syncConnection(conn, plaid, syncDb);
      added = r.added;
    } catch (e) {
      console.error("first sync", e);
    }

    return json({ connectionId: conn.id, institutionName, added });
  } catch (e) {
    console.error(e);
    return json({ error: "Couldn't finish connecting your bank." }, 500);
  }
});
