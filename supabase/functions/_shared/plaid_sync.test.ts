// Run: deno test supabase/functions/_shared/plaid_sync.test.ts
import { deepStrictEqual as assertEquals, ok as assert } from "node:assert";
import { makePlaidCall, PlaidError, plaidBaseUrl, syncConnection, toRow, type TxnRow } from "./plaid_sync.ts";

function fakeDb() {
  const rows = new Map<string, TxnRow & { status: string }>();
  const conns: Record<string, Record<string, unknown>> = {};
  return {
    rows, conns,
    async insertTxns(r: TxnRow[]) {
      let n = 0;
      for (const x of r) if (!rows.has(x.plaid_transaction_id)) { rows.set(x.plaid_transaction_id, { ...x, status: "unclassified" }); n++; }
      return n;
    },
    async updateUnreviewed(id: string, patch: Partial<TxnRow>) {
      const r = rows.get(id);
      if (r && r.status === "unclassified") Object.assign(r, patch);
    },
    async deleteUnreviewed(ids: string[]) {
      for (const id of ids) { const r = rows.get(id); if (r && r.status === "unclassified") rows.delete(id); }
    },
    async updateConnection(id: string, patch: Record<string, unknown>) { conns[id] = { ...(conns[id] ?? {}), ...patch }; },
  };
}

const T = (id: string, amount: number, extra: Record<string, unknown> = {}) =>
  ({ transaction_id: id, account_id: "acc1", amount, date: "2026-12-01", name: "NAME " + id, merchant_name: "M" + id, pending: false, personal_finance_category: { primary: "INCOME" }, ...extra });

const conn = { id: "c1", user_id: "u1", plaid_access_token: "access-sandbox-x", sync_cursor: null };

Deno.test("base URL follows PLAID_ENV, defaulting to sandbox", () => {
  assertEquals(plaidBaseUrl(undefined), "https://sandbox.plaid.com");
  assertEquals(plaidBaseUrl("Production"), "https://production.plaid.com");
});

Deno.test("plaid caller sends credentials and surfaces Plaid error codes", async () => {
  let sent: any;
  const ok = makePlaidCall({ clientId: "cid", secret: "sec", env: "sandbox", fetchImpl: (async (url: string, init: any) => {
    sent = { url, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ link_token: "lt" }), { status: 200 });
  }) as any });
  assertEquals((await ok("/link/token/create", { a: 1 })).link_token, "lt");
  assertEquals(sent.url, "https://sandbox.plaid.com/link/token/create");
  assertEquals(sent.body, { client_id: "cid", secret: "sec", a: 1 });

  const bad = makePlaidCall({ clientId: "c", secret: "s", fetchImpl: (async () =>
    new Response(JSON.stringify({ error_code: "ITEM_LOGIN_REQUIRED", error_message: "login" }), { status: 400 })) as any });
  try { await bad("/x", {}); assert(false); } catch (e) { assert(e instanceof PlaidError); assertEquals(e.code, "ITEM_LOGIN_REQUIRED"); }
});

Deno.test("toRow keeps Plaid's sign and rounds to cents", () => {
  const r = toRow(T("t1", -1234.567), "u1", "c1");
  assertEquals(r.amount, -1234.57);
  assertEquals(r.merchant_name, "Mt1");
  assertEquals(r.description, "NAME t1");
  assertEquals(r.plaid_category, "INCOME");
});

Deno.test("pages through every page, skips pending, saves cursor only at the end", async () => {
  const db = fakeDb();
  const cursorsAsked: (string | undefined)[] = [];
  const pages = [
    { added: [T("a", 10), T("p", 5, { pending: true })], modified: [], removed: [], has_more: true, next_cursor: "k1" },
    { added: [T("b", -2500)], modified: [], removed: [], has_more: false, next_cursor: "k2" },
  ];
  const plaid = async (_p: string, body: any) => { cursorsAsked.push(body.cursor); return pages.shift(); };
  const r = await syncConnection(conn, plaid, db, () => "NOW");
  assertEquals(r, { connectionId: "c1", added: 2, modified: 0, removed: 0 });
  assertEquals(cursorsAsked, [undefined, "k1"]);
  assert(!db.rows.has("p"));
  assertEquals(db.rows.get("b")!.amount, -2500);
  assertEquals(db.conns.c1, { sync_cursor: "k2", last_synced_at: "NOW", status: "active", error_code: null });
});

Deno.test("running sync twice never duplicates", async () => {
  const db = fakeDb();
  const page = () => ({ added: [T("a", 10)], modified: [], removed: [], has_more: false, next_cursor: "k" });
  await syncConnection(conn, async () => page(), db);
  const r = await syncConnection(conn, async () => page(), db);
  assertEquals(r.added, 0);
  assertEquals(db.rows.size, 1);
});

Deno.test("modified and removed only touch transactions still waiting for review", async () => {
  const db = fakeDb();
  await syncConnection(conn, async () => ({ added: [T("a", 10), T("b", 20), T("c", 30), T("d", 40)], modified: [], removed: [], has_more: false, next_cursor: "k" }), db);
  db.rows.get("b")!.status = "matched";
  db.rows.get("d")!.status = "dismissed";
  const r = await syncConnection({ ...conn, sync_cursor: "k" }, async () => ({
    added: [], modified: [T("a", 11), T("b", 21)], removed: [{ transaction_id: "c" }, { transaction_id: "d" }], has_more: false, next_cursor: "k2",
  }), db);
  assertEquals(r.modified, 2);
  assertEquals(r.removed, 2);
  assertEquals(db.rows.get("a")!.amount, 11);   // unreviewed: updated
  assertEquals(db.rows.get("b")!.amount, 20);   // already approved: left alone
  assert(!db.rows.has("c"));                    // unreviewed: removed
  assert(db.rows.has("d"));                     // already dismissed: kept
});

Deno.test("data changing mid-pull restarts from the saved cursor, without saving a partial cursor", async () => {
  const db = fakeDb();
  const asked: (string | undefined)[] = [];
  let call = 0;
  const plaid = async (_p: string, body: any) => {
    asked.push(body.cursor); call++;
    if (call === 1) return { added: [T("a", 1)], modified: [], removed: [], has_more: true, next_cursor: "k1" };
    if (call === 2) throw new PlaidError("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", "changed");
    return { added: [T("a", 1), T("b", 2)], modified: [], removed: [], has_more: false, next_cursor: "k9" };
  };
  const r = await syncConnection({ ...conn, sync_cursor: "k0" }, plaid, db);
  assertEquals(asked, ["k0", "k1", "k0"]);
  assertEquals(r.added, 2);
  assertEquals(db.conns.c1.sync_cursor, "k9");
});

Deno.test("expired bank login marks the connection as needing reconnect and keeps the old cursor", async () => {
  const db = fakeDb();
  const r = await syncConnection({ ...conn, sync_cursor: "k0" }, async () => { throw new PlaidError("ITEM_LOGIN_REQUIRED", "x"); }, db);
  assertEquals(r.error, "ITEM_LOGIN_REQUIRED");
  assertEquals(db.conns.c1, { status: "error", error_code: "ITEM_LOGIN_REQUIRED" });
});

Deno.test("a temporary Plaid outage doesn't flag the bank as broken", async () => {
  const db = fakeDb();
  const r = await syncConnection(conn, async () => { throw new PlaidError("INTERNAL_SERVER_ERROR", "x", 500); }, db);
  assertEquals(r.error, "INTERNAL_SERVER_ERROR");
  assertEquals(db.conns.c1, undefined);
});
