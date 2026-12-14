// Starts a bank connection: returns a Plaid Link token for the browser to open Plaid's window.
// Body: {} -> { linkToken }
import { cors, isPro, json, plaid, requireUser } from "../_shared/plaid.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const user = await requireUser(req);
    if (!user) return json({ error: "Please sign in again." }, 401);
    if (!(await isPro(user.id))) return json({ error: "This is a Pro feature." }, 402);
    const data = await plaid("/link/token/create", {
      client_name: "GigBooks",
      user: { client_user_id: user.id },
      products: ["transactions"],
      transactions: { days_requested: 730 },
      country_codes: ["US"],
      language: "en",
      // Where banks that use their own login page (Chase, Capital One, …) send people back.
      // Must also be listed under Allowed redirect URIs in the Plaid dashboard.
      ...(Deno.env.get("PLAID_REDIRECT_URI") ? { redirect_uri: Deno.env.get("PLAID_REDIRECT_URI") } : {}),
    });
    return json({ linkToken: data.link_token });
  } catch (e) {
    console.error(e);
    return json({ error: "Couldn't start the bank connection." }, 500);
  }
});
