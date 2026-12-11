// Pulls new bank transactions for every bank on a workspace. New ones land in
// review (status "unclassified"); nothing is added to the books automatically.
// Body: { ownerId? } (defaults to the caller's own books)
//   -> { results: [{ connectionId, added, modified, removed, error? }] }
import { admin, canWrite, cors, isPro, json, plaid, requireUser, syncDb } from "../_shared/plaid.ts";
import { syncConnection } from "../_shared/plaid_sync.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await requireUser(req);
    if (!user) return json({ error: "Please sign in again." }, 401);
    const body = await req.json().catch(() => ({}));
    const ownerId = typeof body.ownerId === "string" && body.ownerId ? body.ownerId : user.id;
    if (!(await canWrite(user, ownerId))) return json({ error: "You don't have access to sync these books." }, 403);
    if (!(await isPro(ownerId))) return json({ error: "This is a Pro feature." }, 402);

    const { data: conns, error } = await admin.from("bank_connections")
      .select("id, user_id, plaid_access_token, sync_cursor").eq("user_id", ownerId);
    if (error) throw error;

    const results = [];
    for (const conn of conns ?? []) {
      try {
        results.push(await syncConnection(conn, plaid, syncDb));
      } catch (e) {
        console.error("sync", conn.id, e);
        results.push({ connectionId: conn.id, added: 0, modified: 0, removed: 0, error: "SYNC_FAILED" });
      }
    }
    return json({ results });
  } catch (e) {
    console.error(e);
    return json({ error: "Couldn't sync your bank right now." }, 500);
  }
});
