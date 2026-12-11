// Plaid sync logic with no server dependencies, so it can be tested on its own.
// The Edge Functions pass in a real Plaid caller and a real database; tests pass fakes.

export class PlaidError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type PlaidCall = (path: string, body: Record<string, unknown>) => Promise<any>;

export function plaidBaseUrl(env: string | undefined) {
  const e = (env ?? "sandbox").toLowerCase();
  if (e === "production") return "https://production.plaid.com";
  if (e === "development") return "https://development.plaid.com";
  return "https://sandbox.plaid.com";
}

// Calls Plaid with the app's credentials and turns Plaid's error body into a PlaidError.
export function makePlaidCall(opts: { clientId: string; secret: string; env?: string; fetchImpl?: typeof fetch }): PlaidCall {
  const base = plaidBaseUrl(opts.env);
  const f = opts.fetchImpl ?? fetch;
  return async (path, body) => {
    const res = await f(base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: opts.clientId, secret: opts.secret, ...body }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error_code) {
      throw new PlaidError(data.error_code ?? "PLAID_HTTP_" + res.status, data.error_message ?? "Plaid request failed", res.status);
    }
    return data;
  };
}

// Errors that mean the person has to reconnect their bank (log in again, re-consent).
const RECONNECT_CODES = new Set([
  "ITEM_LOGIN_REQUIRED", "PENDING_EXPIRATION", "ITEM_NOT_FOUND", "ACCESS_NOT_GRANTED",
  "USER_PERMISSION_REVOKED", "INVALID_ACCESS_TOKEN", "NO_ACCOUNTS",
]);
export function needsReconnect(code: string) {
  return RECONNECT_CODES.has(code);
}

export type TxnRow = {
  user_id: string;
  bank_connection_id: string;
  plaid_transaction_id: string;
  plaid_account_id: string | null;
  date: string;
  amount: number;
  merchant_name: string | null;
  description: string | null;
  plaid_category: string | null;
};

// Plaid transaction -> bank_transactions row. Keeps Plaid's sign (positive = money out).
export function toRow(t: any, userId: string, connectionId: string): TxnRow {
  return {
    user_id: userId,
    bank_connection_id: connectionId,
    plaid_transaction_id: String(t.transaction_id),
    plaid_account_id: t.account_id ?? null,
    date: String(t.date),
    amount: Math.round(Number(t.amount) * 100) / 100,
    merchant_name: t.merchant_name ?? null,
    description: t.name ?? t.original_description ?? null,
    plaid_category: t.personal_finance_category?.primary ?? (Array.isArray(t.category) ? t.category[0] : null) ?? null,
  };
}

export type SyncDb = {
  // Insert new rows, skipping any plaid_transaction_id already stored. Returns how many were new.
  insertTxns(rows: TxnRow[]): Promise<number>;
  // Update a transaction's bank data, only while it's still waiting for review.
  updateUnreviewed(plaidTransactionId: string, patch: Partial<TxnRow>): Promise<void>;
  // Remove transactions the bank withdrew, only while still waiting for review.
  deleteUnreviewed(plaidTransactionIds: string[]): Promise<void>;
  updateConnection(id: string, patch: Record<string, unknown>): Promise<void>;
};

export type Connection = { id: string; user_id: string; plaid_access_token: string; sync_cursor: string | null };

export type SyncResult = { connectionId: string; added: number; modified: number; removed: number; error?: string };

// Pulls everything new for one bank since its saved cursor, using /transactions/sync.
// The cursor is only saved after every page is in, so a failure part-way just retries next time.
// Pending transactions are skipped: Plaid replaces them with the posted version later,
// and only real, settled money should be offered for the books.
export async function syncConnection(conn: Connection, plaid: PlaidCall, db: SyncDb, now = () => new Date().toISOString()): Promise<SyncResult> {
  const startCursor = conn.sync_cursor ?? undefined;
  let attempt = 0;
  while (true) {
    attempt++;
    let cursor = startCursor;
    const added: any[] = [];
    const modified: any[] = [];
    const removed: string[] = [];
    try {
      let hasMore = true;
      while (hasMore) {
        const page = await plaid("/transactions/sync", { access_token: conn.plaid_access_token, cursor, count: 500 });
        added.push(...(page.added ?? []));
        modified.push(...(page.modified ?? []));
        removed.push(...(page.removed ?? []).map((r: any) => String(r.transaction_id)));
        hasMore = !!page.has_more;
        cursor = page.next_cursor;
      }
    } catch (e) {
      // Plaid's data changed mid-way: start the whole pull over from the saved cursor.
      if (e instanceof PlaidError && e.code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 3) continue;
      const code = e instanceof PlaidError ? e.code : "SYNC_FAILED";
      if (e instanceof PlaidError && needsReconnect(code)) {
        await db.updateConnection(conn.id, { status: "error", error_code: code });
      }
      return { connectionId: conn.id, added: 0, modified: 0, removed: 0, error: code };
    }

    const posted = added.filter((t) => !t.pending);
    const newCount = posted.length ? await db.insertTxns(posted.map((t) => toRow(t, conn.user_id, conn.id))) : 0;

    let modifiedCount = 0;
    for (const t of modified) {
      if (t.pending) continue;
      const r = toRow(t, conn.user_id, conn.id);
      await db.updateUnreviewed(r.plaid_transaction_id, {
        date: r.date, amount: r.amount, merchant_name: r.merchant_name, description: r.description, plaid_category: r.plaid_category,
      });
      modifiedCount++;
    }

    if (removed.length) await db.deleteUnreviewed(removed);

    await db.updateConnection(conn.id, { sync_cursor: cursor ?? null, last_synced_at: now(), status: "active", error_code: null });
    return { connectionId: conn.id, added: newCount, modified: modifiedCount, removed: removed.length };
  }
}
