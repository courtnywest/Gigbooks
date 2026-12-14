// Stripe webhook: keeps each account's Pro subscription status in sync.
// GigBooks does not process payments for creators; they manage their own.
// Deploy with --no-verify-jwt. Stripe signs every request; we verify that signature instead.
import { admin, cryptoProvider, stripe } from "../_shared/stripe.ts";

const PRO_STATUSES = ["active", "trialing", "past_due"];

Deno.serve(async (req) => {
  const sig = req.headers.get("Stripe-Signature") ?? "";
  const body = await req.text();
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "", undefined, cryptoProvider);
  } catch {
    return new Response("Bad signature", { status: 400 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const s = event.data.object;
        if (s.mode === "subscription" && s.client_reference_id) {
          await admin.from("billing").upsert({
            user_id: s.client_reference_id, plan: "pro", subscription_status: "active",
            stripe_customer_id: s.customer, stripe_subscription_id: s.subscription, updated_at: new Date().toISOString(),
          }, { onConflict: "user_id" });
        }
        break;
      }
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const sub = event.data.object;
        const status = event.type === "customer.subscription.deleted" ? "canceled" : sub.status;
        await admin.from("billing").update({
          plan: PRO_STATUSES.includes(status) ? "pro" : "free",
          subscription_status: status, stripe_subscription_id: sub.id, updated_at: new Date().toISOString(),
        }).eq("stripe_customer_id", sub.customer);
        break;
      }
    }
    return new Response("ok");
  } catch (e) {
    console.error(e);
    return new Response("Handler error", { status: 500 }); // Stripe will retry
  }
});
