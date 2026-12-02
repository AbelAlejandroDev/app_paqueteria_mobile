import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findPaidForwardAwaitingLabel, describePaidForwardProgress, shouldPollForLabel } from "../src/lib/forward-progress.js";
import { describeCancellationPreview, cancellationStatusLabel } from "../src/lib/membership-cancellation.js";
import { forgotPasswordPayload, isValidEmail, FORGOT_PASSWORD_SENT_MESSAGE } from "../src/lib/forgot-password.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// ── Builds: la API de cada perfil ─────────────────────────────────────────

test("cada perfil de EAS apunta a la API de su marca por HTTPS (detalle en build-safety.test.mjs)", () => {
  const eas = JSON.parse(read("eas.json"));
  const resolve = (name) => {
    const profile = eas.build[name];
    const parent = profile.extends ? resolve(profile.extends) : {};
    return { ...(parent || {}), ...(profile.env || {}) };
  };
  for (const name of Object.keys(eas.build).filter((n) => !n.startsWith("base-"))) {
    const env = resolve(name);
    if (name.startsWith("worx-")) assert.equal(env.EXPO_PUBLIC_API_URL, "https://core.theworxoffices.com/api/v1", name);
    else if (name === "hdg-production") assert.equal(env.EXPO_PUBLIC_API_URL, "https://core.hdgexecutivesuites.com/api/v1", name + ": HDG Production");
    else if (name.startsWith("hdg-")) assert.equal(env.EXPO_PUBLIC_API_URL, "https://sandbox-core.hdgexecutivesuites.com/api/v1", name);
    else assert.fail("perfil sin marca conocida: " + name);
  }
});

test("la app no lleva URLs de desarrollo ni secretos del servidor", () => {
  const sources = ["src/lib/api.js", "src/context/AuthContext.jsx", "eas.json", "app.config.js"].map(read).join("\n");
  assert.doesNotMatch(sources, /localhost|127\.0\.0\.1|ngrok/);
  assert.doesNotMatch(sources, /sk_(live|test)_|whsec_|PB_CLIENT_SECRET|SMTP_PASS/);
});

test("login y recuperar contrasena mandan la organizacion de la app", () => {
  assert.match(read("src/context/AuthContext.jsx"), /requestLogin\(api, \{ email, password, tenantSlug: brand\.tenantSlug \}\)/);
  assert.match(read("src/lib/login-flow.js"), /api\.post\("\/auth\/login", loginPayload\(email, password, tenantSlug\)\)/);
  assert.deepEqual(forgotPasswordPayload("  ana@example.com ", "hdg"), { email: "ana@example.com", tenantSlug: "hdg" });
  assert.deepEqual(forgotPasswordPayload("ana@example.com"), { email: "ana@example.com" });
});

test("recuperar contrasena: validacion y mensaje que no revela si la cuenta existe", () => {
  assert.equal(isValidEmail("ana@example.com"), true);
  assert.equal(isValidEmail("ana@"), false);
  assert.match(FORGOT_PASSWORD_SENT_MESSAGE, /^If an account exists/);
  assert.match(read("src/app/login.jsx"), /(href=|router\.push\()"\/forgot-password"/);
});

// ── Reenvio pagado esperando etiqueta (worker) ───────────────────────────

const forward = (status, details) => ({ type: "FORWARD", status, forwardDetails: details });

test("un reenvio pagado sin etiqueta se detecta; con etiqueta o cerrado, no", () => {
  const paid = forward("PROCESSING", { paymentStatus: "PAID", shipmentStatus: "PENDING_FULFILLMENT", paidAt: new Date().toISOString() });
  assert.equal(findPaidForwardAwaitingLabel([paid]), paid);
  assert.equal(findPaidForwardAwaitingLabel([forward("READY_TO_SHIP", { paymentStatus: "PAID", shipmentStatus: "LABEL_PURCHASED" })]), null);
  assert.equal(findPaidForwardAwaitingLabel([forward("PROCESSING", { paymentStatus: "PAID", trackingNumber: "9400" })]), null);
  assert.equal(findPaidForwardAwaitingLabel([forward("REJECTED", { paymentStatus: "PAID" })]), null);
  assert.equal(findPaidForwardAwaitingLabel([forward("OPEN", { paymentStatus: "READY_FOR_PAYMENT" })]), null);
});

test("al cliente no se le enseñan codigos internos, ni en revision", () => {
  const review = describePaidForwardProgress(forward("PROCESSING", { paymentStatus: "PAID", shipmentStatus: "EXCEPTION", failureCode: "FORWARD_LABEL_PURCHASE_UNCERTAIN" }));
  assert.equal(review.needsReview, true);
  assert.doesNotMatch(review.description, /FORWARD_|UNCERTAIN|Pitney|EXCEPTION/);
  assert.match(review.description, /don't need to pay again/);
});

test("se sondea solo mientras se prepara y solo los primeros minutos", () => {
  const now = Date.parse("2026-10-15T12:00:00Z");
  const preparing = (minsAgo, shipmentStatus = "PENDING_FULFILLMENT") =>
    [forward("PROCESSING", { paymentStatus: "PAID", shipmentStatus, paidAt: new Date(now - minsAgo * 60000).toISOString() })];
  assert.equal(shouldPollForLabel(preparing(1), now), true);
  assert.equal(shouldPollForLabel(preparing(11), now), false);
  assert.equal(shouldPollForLabel(preparing(1, "EXCEPTION"), now), false);
  assert.equal(shouldPollForLabel([], now), false);
});

// ── Baja de la membresia ─────────────────────────────────────────────────

test("baja: se pintan las fechas del centro tal cual y se avisa si hay un cobro mas", () => {
  const view = describeCancellationPreview({
    canRequest: true, noticePeriodDays: 15, willBeChargedAgain: true,
    display: { effectiveAt: "December 5, 2026", nextChargeAt: "November 5, 2026" },
  });
  assert.equal(view.canRequest, true);
  assert.ok(view.lines.some((l) => l.includes("December 5, 2026")));
  assert.ok(view.lines.some((l) => l.includes("November 5, 2026") && l.includes("15 days")));
});

test("baja: con una peticion viva no se ofrece otra; una rechazada si deja pedir de nuevo", () => {
  const live = describeCancellationPreview({ canRequest: false, existingRequest: { status: "PENDING", display: { effectiveAt: "December 5, 2026" } } });
  assert.equal(live.kind, "existing");
  assert.equal(live.canRequest, false);
  assert.equal(live.status, cancellationStatusLabel("PENDING"));
  const again = describeCancellationPreview({ canRequest: true, display: {}, existingRequest: { status: "REJECTED" } });
  assert.equal(again.canRequest, true);
});

test("baja: si el servidor dice que no se puede, se muestra su motivo", () => {
  const view = describeCancellationPreview({ canRequest: false, message: "No active subscription." });
  assert.deepEqual(view, { kind: "unavailable", lines: ["No active subscription."], canRequest: false });
});

// --- recogida lista al pedirla ---------------------------------------------

const pickupReady = await import("../src/lib/pickup-ready.js");

test("16. app: la pieza pasa a READY_FOR_PICKUP con la respuesta del servidor y se cierran las demas acciones", () => {
  const before = {
    item: { id: "mi-1", status: "RECEIVED", serviceRequests: [] },
    availableActions: {
      canRequestScan: true, canRequestForward: true, canRequestPickup: true, canRequestDiscard: true,
      hasActiveRequest: false, hasActiveDisposition: false,
      activeRequests: { scan: false, forward: false, pickup: false, discard: false },
    },
  };
  const response = { created: { id: "sr-1", type: "PICKUP", status: "IN_PROGRESS" }, mailItem: { id: "mi-1", status: "READY_FOR_PICKUP" } };
  const after = pickupReady.applyReadyPickup(before, response);

  assert.equal(after.item.status, "READY_FOR_PICKUP");
  assert.equal(after.item.serviceRequests[0].status, "IN_PROGRESS");
  assert.deepEqual(
    [after.availableActions.canRequestPickup, after.availableActions.canRequestForward, after.availableActions.canRequestDiscard],
    [false, false, false],
  );
  assert.equal(after.availableActions.canRequestScan, true, "una recogida no impide escanear");
  assert.equal(after.availableActions.activeRequests.pickup, true);
  assert.equal(pickupReady.applyReadyPickup(after, response).item.serviceRequests.length, 1);
});

test("app: los mismos textos que la web, sin esperar a que el centro apruebe nada", () => {
  assert.match(pickupReady.PICKUP_READY_CONFIRMATION, /^Your mail is ready for pickup\. Please bring a valid photo ID/);
  for (const text of [pickupReady.PICKUP_READY_CONFIRMATION, pickupReady.PICKUP_DIALOG_DESCRIPTION]) {
    assert.doesNotMatch(text, /approv|will have it ready|prepar|wait/i);
  }
  const screen = fs.readFileSync(path.join(root, "src/app/(client)/mail-items/[id].jsx"), "utf8");
  assert.match(screen, /onPickupReady=\{\(data\) => queryClient\.setQueryData\(\["client-mail-item", id\], \(previous\) => applyReadyPickup\(previous, data\)\)\}/);
  assert.match(screen, /Alert\.alert\(PICKUP_READY_TITLE, PICKUP_READY_CONFIRMATION\)/);
  assert.doesNotMatch(screen, /Schedule Pickup/);
  // Sin ventana horaria: la recogida se pide directamente con Submit, sin campo
  // ni propiedad en el cuerpo (pickupWindow es opcional en el backend).
  assert.doesNotMatch(screen, /Pickup window/i);
  assert.doesNotMatch(screen, /pickupWindow/);
  assert.match(screen, /createRequest\.mutate\(\{ type: "PICKUP", payload: \{\} \}\)/);
});

// --- aviso de pago del franqueo ---------------------------------------------

const routing = await import("../src/lib/notification-routing.js");

test("12. app: el push de pago abre la pieza donde se paga, no el detalle del aviso", () => {
  const data = { type: "FORWARD_PAYMENT_REQUIRED", notificationId: "n-1", serviceRequestId: "sr-1", mailItemId: "mi-12" };
  assert.deepEqual(routing.routeForNotification(data), { pathname: "/mail-items/[id]", params: { id: "mi-12" } });
  assert.equal(routing.isItemActionNotification(data), true);
  // El resto sigue abriendo su detalle.
  assert.deepEqual(routing.routeForNotification({ type: "PICKUP_COMPLETED", notificationId: "n-2", mailItemId: "mi-1" }),
    { pathname: "/notifications/[id]", params: { id: "n-2" } });
  assert.equal(routing.isItemActionNotification({ type: "FORWARD_PAYMENT_REQUIRED" }), false, "sin pieza no hay donde llevar");

  const list = fs.readFileSync(path.join(root, "src/app/(client)/notifications/index.jsx"), "utf8");
  assert.match(list, /if \(opensDirectly\(data\)\) \{\s*router\.push\(routeForNotification\(data\)\)/, "la lista va al mismo sitio");
});

test("app: se puede pagar cualquier envio con tarifa, no solo paquetes (cartas del mes incluidas)", () => {
  const screen = fs.readFileSync(path.join(root, "src/app/(client)/mail-items/[id].jsx"), "utf8");
  assert.doesNotMatch(screen, /item\?\.type !== "PACKAGE"\) return false/);
  assert.match(screen, /&& amount > 0/, "sigue haciendo falta un importe real");
  assert.match(screen, /<StripeForwardPayment /, "el mismo pago de siempre (Stripe Checkout)");
  assert.match(fs.readFileSync(path.join(root, "src/components/common/stripe-forward-payment.jsx"), "utf8"), /startStripeCheckout\(api, \{/);
  assert.match(fs.readFileSync(path.join(root, "src/lib/stripe-checkout-flow.js"), "utf8"), /api\.post\(checkoutSessionPath\(serviceRequestId\)/);
});
