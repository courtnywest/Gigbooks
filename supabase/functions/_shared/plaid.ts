// Shared server helpers for the GigBooks Plaid functions.
import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { makePlaidCall, type SyncDb, type TxnRow } from "./plaid_sync.ts";

// Service-role client: bypasses RLS, so only use it after checking who the caller is.
export const admin = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  { auth: { persistSession: false } },
);

// PLAID_ENV is "sandbox" while testing, "production" once Plaid approves you.
export const plaid = makePlaidCall({
  clientId: Deno.env.get("PLAID_CLIENT_ID") ?? "",
  secret: Deno.env.get("PLAID_SECRET") ?? "",
  env: Deno.env.get("PLAID_ENV") ?? "sandbox",
});

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

export async function requireUser(req: Request) {
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) return null;
  const { data, error } = await admin.auth.getUser(jwt);
  return error ? null : data.user;
}

// Bank sync is a Pro feature. If the billing migration hasn't been run yet
// (is_pro doesn't exist), don't block anyone.
export async function isPro(userId: string) {
  const { data, error } = await admin.rpc("is_pro", { uid: userId });
  if (error) return error.code === "PGRST202" || /is_pro/.test(error.message ?? "");
  return !!data;
}

// Can this signed-in person change the books owned by ownerId?
// Same rule as the database's has_account_write_access: the owner, or an
// active Full Access collaborator. Read Only never.
export async function canWrite(user: { id: string }, ownerId: string) {
  if (user.id === ownerId) return true;
  const { data } = await admin.from("account_collaborators")
    .select("id").eq("owner_id", ownerId).eq("collaborator_id", user.id)
    .eq("status", "active").eq("role", "full_access").limit(1);
  return !!(data && data.length);
}

// The real database behind the sync logic.
export const syncDb: SyncDb = {
  async insertTxns(rows: TxnRow[]) {
    let inserted = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const { data, error } = await admin.from("bank_transactions")
        .upsert(rows.slice(i, i + 500), { onConflict: "plaid_transaction_id", ignoreDuplicates: true })
        .select("id");
      if (error) throw error;
      inserted += data?.length ?? 0;
    }
    return inserted;
  },
  async updateUnreviewed(plaidTransactionId, patch) {
    const { error } = await admin.from("bank_transactions").update(patch)
      .eq("plaid_transaction_id", plaidTransactionId).eq("status", "unclassified");
    if (error) throw error;
  },
  async deleteUnreviewed(ids) {
    const { error } = await admin.from("bank_transactions").delete()
      .in("plaid_transaction_id", ids).eq("status", "unclassified");
    if (error) throw error;
  },
  async updateConnection(id, patch) {
    const { error } = await admin.from("bank_connections").update(patch).eq("id", id);
    if (error) throw error;
  },
};
