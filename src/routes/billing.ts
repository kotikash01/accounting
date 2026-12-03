/**
 * M4 firm-side billing desk: plan + seat snapshot, plan change (upgrade
 * path), subscription checkout, and the checkout return landing.
 *
 * Everything rendered here reads the LOCAL entitlement snapshot
 * (lib/billing.getBillingSnapshot) — the app never asks Stripe what a firm
 * is allowed to do. Plan amounts shown are the seeded placeholder config.
 */
import type { PortalApp } from "../app.ts";
import type { AppDeps } from "../middleware/tenant.ts";
import { badRequest, html, page, redirect } from "../http/html.ts";
import { NAV } from "./nav.ts";
import { formatPlanPrice, PLAN_ORDER, PLANS } from "../lib/plans.ts";
import {
  BillingFrozenError,
  changeFirmPlan,
  getBillingSnapshot,
  PlanChangeError,
  startSubscriptionCheckout,
} from "../lib/billing.ts";

function statusLine(status: string, graceUntil: Date | null): string {
  switch (status) {
    case "active":
      return "Subscription active";
    case "past_due":
      return graceUntil
        ? `Payment failed — grace until ${graceUntil.toISOString().slice(0, 10)}`
        : "Payment failed — in grace";
    case "canceled":
      return "Subscription canceled";
    default:
      return status;
  }
}

/** Register the billing routes on the Fresh app. */
export function registerBillingRoutes(app: PortalApp, deps: AppDeps): void {
  app.get("/f/:firmSlug/billing", async (ctx) => {
    const firm = ctx.state.firm!;
    const snapshot = await getBillingSnapshot(deps.db, firm.firmId);
    if (!snapshot) return badRequest("Firm not found.");

    const frozen = snapshot.billingStatus === "canceled" ||
      (snapshot.billingStatus === "past_due" &&
        (snapshot.graceUntil === null || snapshot.graceUntil.getTime() < Date.now()));

    return page(html`
      <h1>Billing — ${firm.name}</h1>
      ${NAV}
      <h2>Current plan</h2>
      <p>
        <strong>${snapshot.plan}</strong> — ${snapshot.seatsUsed} of ${snapshot.seatLimit} seats
        in use (accountants + pending invites; clients are never billable).
      </p>
      <p class=${snapshot.billingStatus === "active" ? "ok" : "error"}>
        ${statusLine(snapshot.billingStatus, snapshot.graceUntil)}
      </p>
      ${frozen
        ? html`<p class="error">
            New invitations are frozen. Restart the subscription below or update payment.
          </p>`
        : ""}

      <h2>Plan</h2>
      <table>
        <tr><th>Plan</th><th>Seats</th><th>Price</th><th></th></tr>
        ${PLAN_ORDER.map((name) => {
          const plan = PLANS[name];
          const current = name === snapshot.plan;
          return html`
            <tr>
              <td>${current ? html`<strong>${name}</strong> (current)` : name}</td>
              <td>${plan.seats}</td>
              <td>${formatPlanPrice(plan)} / seat / month</td>
              <td>
                ${current ? "" : html`
                  <form method="post" action="/f/${firm.slug}/billing/plan" style="display:inline">
                    <input type="hidden" name="plan" value="${name}">
                    <button type="submit">Switch to ${name}</button>
                  </form>
                `}
              </td>
            </tr>
          `;
        })}
      </table>

      <h2>Subscription</h2>
      ${deps.stripe === null
        ? html`<p class="muted">
            Billing is not configured on this deployment (no STRIPE_SECRET_KEY).
            Plan changes still apply locally for enforcement.
          </p>`
        : snapshot.hasSubscription
        ? html`<p class="muted">Your subscription is managed through Stripe. Plan switches are
            prorated automatically at the next invoice.</p>`
        : html`
          <p class="muted">No subscription yet — start one to activate billing.</p>
          <form method="post" action="/f/${firm.slug}/billing/checkout">
            <button type="submit">Start subscription for the ${snapshot.plan} plan</button>
          </form>
        `}
    `);
  });

  app.post("/f/:firmSlug/billing/plan", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const plan = String(form.get("plan") ?? "");
    try {
      await changeFirmPlan(deps.db, deps.stripe?.client ?? null, {
        firmId: firm.firmId,
        plan,
        actorId: user.id,
      });
    } catch (err) {
      if (err instanceof PlanChangeError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/billing`);
  });

  app.post("/f/:firmSlug/billing/checkout", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    if (!deps.stripe) {
      return badRequest("Billing is not configured on this deployment.");
    }
    try {
      const snapshot = await getBillingSnapshot(deps.db, firm.firmId);
      if (!snapshot) return badRequest("Firm not found.");
      const { url } = await startSubscriptionCheckout(deps.db, deps.stripe.client, {
        firmId: firm.firmId,
        email: user.email,
        name: firm.name,
        plan: snapshot.plan,
        origin: new URL(ctx.req.url).origin,
      });
      return redirect(url);
    } catch (err) {
      if (err instanceof PlanChangeError || err instanceof BillingFrozenError) {
        return badRequest(err.message);
      }
      throw err;
    }
  });

  // Checkout return (outside /f — the slug namespace must never see it).
  app.get("/billing/return", (ctx) => {
    const status = new URL(ctx.req.url).searchParams.get("status") ?? "received";
    return page(html`
      <h1>Billing</h1>
      <p class="ok">
        Checkout ${status}
        — your subscription state updates automatically from Stripe's webhooks.
      </p>
      <p><a href="/">Back to the portal</a></p>
    `);
  });
}
