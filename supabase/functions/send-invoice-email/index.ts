// Emails an invoice PDF to the client through Resend.
// Body: { invoiceId, recipientEmail, pdfBase64, fromName? } -> { ok: true, id }
//
// Safety: only someone who can edit the invoice's books (owner or Full Access
// collaborator) can send it, and only to the client email saved on that
// invoice, so this can't be used to send mail to arbitrary addresses.
//
// Secrets: RESEND_API_KEY (required), INVOICE_FROM_EMAIL (optional,
// default invoices@gigbooks.biz; its domain must be verified in Resend).
import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const admin = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  { auth: { persistSession: false } },
);
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("INVOICE_FROM_EMAIL") || "invoices@gigbooks.biz";
const MAX_PDF_BYTES = 8 * 1024 * 1024;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Display names go into an email header: keep them to plain, short text.
export function cleanName(s: unknown) {
  return String(s ?? "").replace(/[\r\n"<>\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}
export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
export function money(n: unknown) {
  return "$" + (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: auth } = jwt ? await admin.auth.getUser(jwt) : { data: { user: null } };
    const user = auth?.user;
    if (!user) return json({ error: "Please sign in again." }, 401);
    if (!RESEND_API_KEY) return json({ error: "Email isn't set up yet (missing RESEND_API_KEY)." }, 500);

    const body = await req.json().catch(() => ({}));
    const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId : "";
    const recipient = typeof body.recipientEmail === "string" ? body.recipientEmail.trim() : "";
    const pdfBase64 = typeof body.pdfBase64 === "string" ? body.pdfBase64.replace(/^data:[^,]*,/, "") : "";
    if (!invoiceId || !recipient || !pdfBase64) return json({ error: "Missing invoice details." }, 400);
    if (pdfBase64.length * 0.75 > MAX_PDF_BYTES) return json({ error: "That invoice PDF is too large to email." }, 413);

    const { data: inv } = await admin.from("invoices")
      .select("id, user_id, invoice_number, client_name, client_email, total, due_date").eq("id", invoiceId).maybeSingle();
    if (!inv) return json({ error: "Invoice not found." }, 404);

    // Same rule as has_account_write_access: owner, or active Full Access collaborator.
    let allowed = inv.user_id === user.id;
    if (!allowed) {
      const { data: c } = await admin.from("account_collaborators").select("id")
        .eq("owner_id", inv.user_id).eq("collaborator_id", user.id).eq("status", "active").eq("role", "full_access").limit(1);
      allowed = !!(c && c.length);
    }
    if (!allowed) return json({ error: "Invoice not found." }, 404);

    if (!inv.client_email || inv.client_email.trim().toLowerCase() !== recipient.toLowerCase()) {
      return json({ error: "Save the client's email on the invoice before sending." }, 400);
    }

    const { data: profile } = await admin.from("profiles").select("business_name, full_name").eq("id", inv.user_id).maybeSingle();
    const sender = cleanName(body.fromName) || cleanName(profile?.business_name) || cleanName(profile?.full_name) || "GigBooks";
    const num = String(inv.invoice_number ?? "").padStart(4, "0");
    const due = inv.due_date ? new Date(inv.due_date + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "";
    const greetingText = inv.client_name ? `Hi ${cleanName(inv.client_name)},` : "Hi,";
    const greeting = escapeHtml(greetingText);

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: `${sender} via GigBooks <${FROM_EMAIL}>`,
        to: [inv.client_email.trim()],
        reply_to: user.email ? [user.email] : undefined,
        subject: `Invoice #${num} from ${sender}`,
        html: `<p>${greeting}</p><p>Attached is invoice #${num} for ${money(inv.total)}${due ? `, due ${due}` : ""}.</p><p>Reply to this email with any questions.</p><p>Thank you,<br>${escapeHtml(sender)}</p>`,
        text: `${greetingText}\n\nAttached is invoice #${num} for ${money(inv.total)}${due ? `, due ${due}` : ""}.\n\nReply to this email with any questions.\n\nThank you,\n${sender}`,
        attachments: [{ filename: `Invoice-${num}.pdf`, content: pdfBase64 }],
      }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error("resend", res.status, out);
      return json({ error: "The email service couldn't send that invoice." }, 502);
    }
    return json({ ok: true, id: out.id ?? null });
  } catch (e) {
    console.error(e);
    return json({ error: "Couldn't send that invoice." }, 500);
  }
});
