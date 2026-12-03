/**
 * Contrato movil de HDG v2 (§B.3-§B.6): paymentAction, checkout,
 * paymentBreakdown.receipt, forwardingFlow y 409 FORWARDING_CHARGED_BY_CENTER.
 * Las respuestas simuladas tienen la forma exacta del contrato.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  centerActs,
  clientCanPay,
  decisionFromPaymentAction,
  describePaymentActionStage,
  isChargedByCenterError,
  notReadyForQuoteError,
  notReadyForQuoteMessage,
  paymentProcessing,
  readForwardingFlow,
  readPaymentAction,
  receiptLines,
  requestFromCheckout,
} from "../src/lib/payment-action.js";
import { checkoutRequestId, pendingPackageCheckout, savedCardSummary } from "../src/lib/forward-checkout.js";
import { describeForwardStage } from "../src/lib/forward-stage.js";
import { forwardPaymentError } from "../src/lib/forward-payment.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const usd = (cents) => "$" + (cents / 100).toFixed(2);
const NO_ACTIONS = { pay: false, retryPayment: false, updatePaymentMethod: false, authorizeAutoCharge: false, reconfirmPrice: false };

const BREAKDOWN = {
  status: "READY_FOR_PAYMENT",
  currency: "USD",
  shippingAndHandlingCents: 206,
  mailForwardingFeeCents: 500,
  insurance: { requested: false, insuredValueCents: null, includedInShippingAndHandling: false },
  totalCents: 706,
  paidCents: 0,
};
const action = (over) => ({ flow: "STAFF_PREPARED", nextActor: "STAFF", step: "AWAITING_STAFF_CHARGE", clientActions: NO_ACTIONS, reason: null, consent: { valid: true, maxAmountCents: 7500, missing: null, coversTotal: true }, ...over });
const forward = (paymentAction, over = {}) => ({ id: "cmx1", type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "READY_FOR_PAYMENT" }, paymentBreakdown: BREAKDOWN, paymentAction, ...over });

// ── paymentAction ─────────────────────────────────────────────────────────────

test("paymentAction: forma del contrato; sin el (o mal formado) null y se usa el fallback", () => {
  const a = readPaymentAction(action());
  assert.equal(a.nextActor, "STAFF");
  assert.equal(a.step, "AWAITING_STAFF_CHARGE");
  assert.deepEqual(a.consent, { valid: true, maxAmountCents: 7500, missing: null, coversTotal: true });
  assert.equal(readPaymentAction(null), null);
  assert.equal(readPaymentAction({ step: "X" }), null);
  assert.equal(readPaymentAction({ nextActor: "ROBOT", step: "X" }), null);
});

test("un boton de pago solo si el backend lo deja; con nextActor STAFF nunca, diga lo que diga clientActions", () => {
  assert.equal(clientCanPay(readPaymentAction(action({ clientActions: { ...NO_ACTIONS, pay: true } }))), false, "STAFF ignora clientActions");
  assert.equal(centerActs(readPaymentAction(action())), true);
  const pay = readPaymentAction(action({ nextActor: "CLIENT", step: "PAYMENT_REQUIRED", reason: "CLIENT_CONSENT", clientActions: { ...NO_ACTIONS, pay: true, authorizeAutoCharge: true } }));
  assert.equal(clientCanPay(pay), true);
  assert.equal(pay.clientActions.authorizeAutoCharge, true);
  const declined = readPaymentAction(action({ nextActor: "CLIENT", step: "PAYMENT_DECLINED_UPDATE_METHOD", reason: "PAYMENT_DECLINED", staffWillRetry: true, clientActions: { ...NO_ACTIONS, updatePaymentMethod: true } }));
  assert.equal(clientCanPay(declined), false, "rechazo con autorizacion: sin boton de pago");
  assert.equal(declined.staffWillRetry, true);
  assert.equal(paymentProcessing(readPaymentAction(action({ nextActor: "NONE", step: "PAYMENT_PROCESSING" }))), true);
  // Una clave nueva o un valor no booleano no da permisos.
  assert.equal(readPaymentAction(action({ nextActor: "CLIENT", step: "PAYMENT_REQUIRED", clientActions: { pay: "yes" } })).clientActions.pay, false);
});

test("pasos del contrato: textos y acciones, sin deducir nada de paymentStatus", () => {
  const stage = (pa, over) => describeForwardStage(forward(pa, over), { staffPrepared: true, centerCharges: true });
  assert.equal(stage(action({ step: "AWAITING_PREPARATION" })).title, "Pending preparation");
  const charge = stage(action());
  assert.equal(charge.title, "Awaiting center charge");
  assert.match(charge.description, /\(up to \$75\.00 per your authorization\)/);
  assert.equal(charge.action, null, "READY_FOR_PAYMENT no es 'paga el cliente'");
  const declined = stage(action({ nextActor: "CLIENT", step: "PAYMENT_DECLINED_UPDATE_METHOD", clientActions: { ...NO_ACTIONS, updatePaymentMethod: true } }), { forwardDetails: { paymentStatus: "FAILED" } });
  assert.equal(declined.title, "Payment failed");
  assert.match(declined.description, /Our staff will retry the payment\./);
  assert.equal(declined.action, "update-payment");
  assert.equal(stage(action({ step: "AWAITING_STAFF_RETRY" })).title, "Awaiting staff retry");
  const limit = stage(action({ nextActor: "CLIENT", step: "PAYMENT_REQUIRED", reason: "LIMIT_EXCEEDED", clientActions: { ...NO_ACTIONS, pay: true } }));
  assert.equal(limit.action, "pay");
  assert.equal(limit.description, "This shipment costs more than your authorized maximum of $75.00. Review and pay it in the app.");
  assert.equal(stage(action({ nextActor: "CLIENT", step: "AUTHENTICATION_REQUIRED", clientActions: { ...NO_ACTIONS, pay: true } })).action, "authenticate");
  assert.equal(stage(action({ nextActor: "NONE", step: "PAYMENT_PROCESSING" })).action, null);
  assert.equal(stage(action({ nextActor: "STAFF", step: "AWAITING_DISPATCH" })).title, "Label ready");
  const shipped = stage(action({ nextActor: "NONE", step: "SHIPPED" }), { forwardDetails: { trackingNumber: "DEMO1", quotedCarrier: "USPS" } });
  assert.deepEqual([shipped.title, shipped.description], ["Dispatched", "Forwarded with tracking DEMO1. Carrier: USPS."]);
  // Un paso desconocido no se inventa: sigue la regla anterior.
  assert.equal(describePaymentActionStage(forward(action({ step: "SOMETHING_NEW" }))), null);
});

test("la decision de cobro sale de paymentAction (sin comparar el total con el maximo)", () => {
  const staff = decisionFromPaymentAction(readPaymentAction(action()), BREAKDOWN);
  assert.equal(staff.mode, "staff-charge");
  assert.equal(staff.totalCents, 706);
  assert.equal(staff.maxLabel, "$75.00");
  // El backend dice que paga el cliente aunque el total quepa: se respeta.
  const manual = decisionFromPaymentAction(readPaymentAction(action({ nextActor: "CLIENT", step: "PAYMENT_REQUIRED", reason: "CLIENT_CONSENT", clientActions: { ...NO_ACTIONS, pay: true } })), BREAKDOWN);
  assert.deepEqual([manual.mode, manual.reason], ["manual", "CLIENT_CONSENT"]);
  const hook = read("src/lib/use-auto-charge-consent.js");
  assert.ok(hook.includes("!backendAction &&"), "con paymentAction no se consulta ni se compara nada");
  assert.ok(hook.includes("if (backendAction) return { staffPrepared, loading: false, decision: decisionFromPaymentAction(backendAction, request?.paymentBreakdown) };"));
});

test("detalle: con paymentAction, sin boton de pago si no actua el cliente; Manage Payment Method y autorizar si el backend lo dice", () => {
  const source = read("src/app/(client)/mail-items/[id].jsx");
  const branch = source.slice(source.indexOf("const action = readPaymentAction(request.paymentAction);"), source.indexOf("// ── Sin paymentAction"));
  const noPay = branch.slice(branch.indexOf("if (!clientCanPay(action)) {"), branch.indexOf("// Paga el cliente"));
  assert.ok(noPay.includes("action.clientActions.updatePaymentMethod ? ("));
  assert.ok(noPay.includes("Manage Payment Method"));
  assert.ok(!/Review & Pay|Pay now|checkout=\{/.test(noPay));
  // Pagandose: solo consultar.
  assert.ok(noPay.includes("processing payAllowed={false}"));
  assert.ok(branch.includes("action.clientActions.authorizeAutoCharge ? ("));
  assert.ok(branch.includes('router.push("/settings/forwarding-charges")'));
  const zoho = read("src/components/common/zoho-forward-payment-card.jsx");
  assert.ok(zoho.includes("const blocked = !payAllowed ||"));
});

// ── 409 FORWARDING_CHARGED_BY_CENTER ─────────────────────────────────────────

test("409 FORWARDING_CHARGED_BY_CENTER: nada cobrado, se refresca y no se ofrece pagar", () => {
  const error = {
    response: {
      status: 409,
      data: {
        error: "Your center will charge this forwarding with your authorization. No payment is needed from you now.",
        code: "FORWARDING_CHARGED_BY_CENTER",
        charged: false,
        paymentAction: action(),
        paymentBreakdown: BREAKDOWN,
      },
    },
  };
  assert.equal(isChargedByCenterError(error), true);
  const outcome = forwardPaymentError(error);
  assert.equal(outcome.kind, "charged-by-center");
  assert.equal(outcome.charged, false);
  assert.equal(outcome.retryable, false);
  assert.equal(outcome.message, error.response.data.error);
  assert.equal(isChargedByCenterError({ response: { status: 409, data: { code: "OTHER" } } }), false);
  const zoho = read("src/components/common/zoho-forward-payment-card.jsx");
  const branch = zoho.slice(zoho.indexOf('if (outcome.kind === "charged-by-center") {'));
  assert.ok(branch.indexOf("setInvoice(null);") < branch.indexOf("return;"));
  assert.ok(branch.indexOf("onRefresh?.();") < branch.indexOf("return;"));
});

// ── checkout ──────────────────────────────────────────────────────────────────

const SELECT_RESPONSE = {
  serviceRequest: { id: "cmxpkg" },
  immediateForwardFeeCents: 500,
  checkout: {
    serviceRequestId: "cmxpkg",
    status: "OPEN",
    paymentStatus: "READY_FOR_PAYMENT",
    shipmentStatus: "NOT_CREATED",
    paymentBreakdown: BREAKDOWN,
    paymentAction: { flow: "CLIENT_CHECKOUT", nextActor: "CLIENT", step: "PAYMENT_REQUIRED", clientActions: { ...NO_ACTIONS, pay: true } },
  },
};

test("checkout de quotes/select: la solicitud, su desglose y su paymentAction, sin esperar a la pieza", () => {
  assert.equal(checkoutRequestId(SELECT_RESPONSE, []), "cmxpkg");
  const req = requestFromCheckout(SELECT_RESPONSE);
  assert.equal(req.id, "cmxpkg");
  assert.equal(req.forwardDetails.paymentStatus, "READY_FOR_PAYMENT");
  assert.equal(req.paymentBreakdown.totalCents, 706);
  assert.equal(clientCanPay(readPaymentAction(req.paymentAction)), true);
  assert.equal(requestFromCheckout({}), null);
  const source = read("src/app/(client)/mail-items/[id].jsx");
  assert.ok(source.includes("setCheckoutSnapshot(requestFromCheckout(data));"));
  assert.ok(source.includes("(checkoutSnapshot?.id === checkoutId ? checkoutSnapshot : null)"));
  // En Review & Pay solo se paga si el backend lo deja.
  assert.ok(source.includes("const payAllowed = !action || clientCanPay(action);"));
});

test("recuperacion con paymentAction: paquete en PAYMENT_REQUIRED o PAYMENT_PROCESSING; cartas no", () => {
  const pkg = forward({ flow: "CLIENT_CHECKOUT", nextActor: "CLIENT", step: "PAYMENT_REQUIRED", clientActions: { ...NO_ACTIONS, pay: true } }, { id: "cmpkg", createdAt: "2026-12-03T00:00:00Z" });
  const processing = forward({ flow: "CLIENT_CHECKOUT", nextActor: "NONE", step: "PAYMENT_PROCESSING", clientActions: NO_ACTIONS }, { id: "cmproc", createdAt: "2026-12-02T00:00:00Z" });
  const letter = forward(action(), { id: "cmletter", createdAt: "2026-12-04T00:00:00Z" });
  const shipped = forward({ flow: "CLIENT_CHECKOUT", nextActor: "NONE", step: "SHIPPED", clientActions: NO_ACTIONS }, { id: "cmshipped", createdAt: "2026-12-05T00:00:00Z" });
  assert.equal(pendingPackageCheckout([pkg, processing, letter, shipped]).id, "cmpkg");
  assert.equal(pendingPackageCheckout([processing, letter]).id, "cmproc");
  assert.equal(pendingPackageCheckout([letter, shipped]), null);
});

test("metodo de pago del checkout: paymentMethod (v2) o zoho.cards[0]", () => {
  assert.deepEqual(savedCardSummary({ paymentMethod: { brand: "Visa", last4: "4242", status: "active", demo: true } }), { label: "DEMO Visa •••• 4242", declined: false, demo: true });
  assert.deepEqual(savedCardSummary({ zoho: { cards: [{ brand: "Mastercard", last4: "4444", status: "active" }] } }), { label: "Mastercard •••• 4444", declined: false, demo: false });
});

// ── comprobante ───────────────────────────────────────────────────────────────

test("comprobante (paymentBreakdown.receipt): importe, fecha, factura, servicio, etiqueta y tracking del backend", () => {
  const paid = {
    ...BREAKDOWN,
    status: "PAID",
    paidCents: 706,
    receipt: { paidAt: "2026-12-03T17:12:00.000Z", invoiceNumber: "INV-000123", carrier: "USPS", service: "USPS Ground Advantage", labelStatus: "LABEL_PURCHASED", trackingNumber: "9400111", simulated: false },
  };
  assert.deepEqual(receiptLines(paid, { formatMoney: usd, formatDate: (d) => d.slice(0, 10) }), [
    { label: "Amount charged", value: "$7.06" },
    { label: "Paid on", value: "2026-12-03" },
    { label: "Invoice", value: "INV-000123" },
    { label: "Service", value: "USPS · USPS Ground Advantage" },
    { label: "Label", value: "Purchased" },
    { label: "Tracking", value: "9400111" },
  ]);
  const demo = receiptLines({ ...paid, receipt: { ...paid.receipt, invoiceNumber: "DEMO-ABCD1234", simulated: true, labelStatus: "NOT_CREATED", trackingNumber: null } }, { formatMoney: usd });
  assert.equal(demo.find((l) => l.label === "Invoice").value, "DEMO-ABCD1234 (demo)");
  assert.equal(demo.find((l) => l.label === "Tracking").value, "Available once the label is ready");
  assert.equal(receiptLines(BREAKDOWN, { formatMoney: usd }), null, "sin PAID no hay comprobante");
  assert.equal(receiptLines({ ...BREAKDOWN, status: "PAID" }, { formatMoney: usd }), null, "sin receipt, lo de antes");
  const source = read("src/app/(client)/mail-items/[id].jsx");
  assert.ok(source.includes("const receipt = receiptLines(request.paymentBreakdown, { formatMoney: formatMoneyFromCents, formatDate });"));
  assert.ok(source.includes("<ReceiptBox lines={receipt} />"));
});

// ── forwardingFlow ────────────────────────────────────────────────────────────

test("forwardingFlow: paquete sin medidas, mensaje claro y sin ofrecer cotizar", () => {
  const flow = readForwardingFlow({ forwardingFlow: { flow: "CLIENT_CHECKOUT", readyForQuote: false, missingFields: ["width", "height"] } });
  assert.deepEqual(flow, { flow: "CLIENT_CHECKOUT", readyForQuote: false, missingFields: ["width", "height"] });
  assert.equal(
    notReadyForQuoteMessage(flow.missingFields),
    "This package can't be quoted yet: your center still needs to record its dimensions. You'll be notified when it's ready to forward."
  );
  assert.equal(
    notReadyForQuoteMessage(["weight", "length"]),
    "This package can't be quoted yet: your center still needs to record its weight and dimensions. You'll be notified when it's ready to forward."
  );
  assert.equal(notReadyForQuoteMessage([]), null);
  assert.match(notReadyForQuoteError({ response: { status: 422, data: { code: "MAIL_ITEM_NOT_READY_FOR_QUOTE", missingFields: ["weight"] } } }), /record its weight\./);
  assert.equal(readForwardingFlow({}), null);
  const source = read("src/app/(client)/mail-items/[id].jsx");
  assert.ok(source.includes("disabled={anyPending || Boolean(notReadyMessage)}"));
  assert.ok(source.includes("const notReady = notReadyForQuoteError(error);"));
});

// ── Cartas: consentimiento y checkout del alta ─────────────────────────────────

test("carta: el PUT de la autorizacion solo con la casilla marcada y antes de crear; el alta trae checkout", () => {
  const sheet = read("src/components/common/letter-forward-sheet.jsx");
  const fn = sheet.slice(sheet.indexOf("const requestForward = useMutation({"), sheet.indexOf('await api.post("/client/service-requests"'));
  assert.ok(fn.indexOf("autoCharge.grant.mutateAsync(consentOffer)") > fn.indexOf("if (consentChecked && consentOffer) {"));
  assert.equal((sheet.match(/grant\.mutateAsync/g) || []).length, 1, "un unico PUT, el de la casilla");
  assert.ok(sheet.includes("onSuccess: (data) => finishCreated({ message: createdMessage(data) }),"));
  assert.ok(sheet.includes("const action = readPaymentAction(data?.checkout?.paymentAction);"));
});

// ── The Worx ─────────────────────────────────────────────────────────────────

test("The Worx (sin paymentAction ni forwardingFlow): todo como antes", () => {
  const req = { type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "READY_FOR_PAYMENT", quotedAmountCents: 900 } };
  assert.equal(describeForwardStage(req).key, "payment-pending");
  assert.equal(describeForwardStage(req).action, "pay");
  assert.equal(readForwardingFlow({ type: "PACKAGE" }), null);
});
