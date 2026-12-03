/**
 * Forwarding de HDG: checkout inmediato de PAQUETES dentro del mismo modal y
 * solicitud de CARTAS con consentimiento y cobro posterior del personal.
 *
 * Las respuestas simuladas tienen la forma del contrato movil de HDG (§B.3,
 * §B.4, §B.5): paymentBreakdown, appReviewDemo.actions, prepare-payment.
 * El ejemplo de DEMOG3: $2.06 de Shipping & Handling + $5.00 de Mail
 * Forwarding Fee = $7.06.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  canGoBack,
  checkoutBreakdown,
  checkoutPaymentState,
  checkoutRequestId,
  checkoutTitle,
  confirmPayLabel,
  destinationLines,
  exactChargeConsent,
  offerSecurePage,
  pendingPackageCheckout,
  savedCardSummary,
} from "../src/lib/forward-checkout.js";
import { describeConsent, staffChargeDecision } from "../src/lib/auto-charge-consent.js";
import { describeForwardStage, STAFF_CHARGE_FAILED_MESSAGE } from "../src/lib/forward-stage.js";
import { forwardDemoActions, forwardDemoResultMessage } from "../src/lib/app-review-demo.js";
import { chargeFromRate } from "../src/lib/price-display.js";
import { interpretPrepareResponse } from "../src/lib/zoho-forward-payment.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const detail = () => read("src/app/(client)/mail-items/[id].jsx");
const zohoCard = () => read("src/components/common/zoho-forward-payment-card.jsx");
const letterSheet = () => read("src/components/common/letter-forward-sheet.jsx");
const usd = (cents) => "$" + (cents / 100).toFixed(2);

// paymentBreakdown de DEMOG3 (paquete demo antes de pagar).
const DEMOG3_BREAKDOWN = {
  status: "READY_FOR_PAYMENT",
  currency: "USD",
  shippingAndHandlingCents: 206,
  mailForwardingFeeCents: 500,
  insurance: { requested: false, insuredValueCents: null, includedInShippingAndHandling: false },
  totalCents: 706,
  paidCents: 0,
};
const packageRequest = (over = {}) => ({
  id: "cmfwdpkg01",
  type: "FORWARD",
  status: "OPEN",
  createdAt: "2026-12-03T10:00:00.000Z",
  forwardDetails: { paymentStatus: "READY_FOR_PAYMENT", quotedAmountCents: 206, quotedCarrier: "USPS", quotedService: "Ground Advantage" },
  paymentBreakdown: DEMOG3_BREAKDOWN,
  ...over,
});

const consentValid = describeConsent({
  available: true,
  enabled: true,
  valid: true,
  missing: null,
  maxAmountCents: 7500,
  maxOfferedCents: 7500,
  currency: "USD",
  version: "v1",
  text: "I authorize ...",
  authorization: { status: "ACTIVE" },
});
const consentMissing = describeConsent({
  available: true,
  enabled: false,
  valid: false,
  missing: "CLIENT_CONSENT",
  maxOfferedCents: 7500,
  currency: "USD",
  version: "v1",
  text: "I authorize ...",
});
const letter = (paymentStatus, breakdown = { ...DEMOG3_BREAKDOWN, status: paymentStatus }) => ({
  details: { paymentStatus, quotedAmountCents: 206, quotedCurrency: "USD" },
  breakdown,
});

// ── Paquetes: checkout en el mismo modal ──────────────────────────────────────

test("checkout inmediato de paquetes: cuatro pasos en el mismo modal, sin cerrarlo al elegir tarifa", () => {
  assert.deepEqual(["details", "rates", "pay", "done"].map(checkoutTitle), ["Shipping details", "Select shipping service", "Review & Pay", "Payment confirmed"]);
  const source = detail();
  // quotes/select lleva a Review & Pay con la solicitud creada (no cierra el modal).
  const success = source.slice(source.indexOf("const selectRate = useMutation({"), source.indexOf("onError: async (error) => {"));
  assert.ok(success.includes("const id = checkoutRequestId(data, fresh?.data?.item?.serviceRequests);"));
  assert.ok(success.indexOf("enterCheckout(id);") < success.indexOf("setForwardOpen(false);"), "solo sin solicitud se cierra");
  // Con tarifas, paso 2.
  assert.ok(source.includes('if (result.rates.length) setForwardStep("rates");'));
  // El modal pinta cada paso.
  for (const step of ['displayStep === "details" ? (', 'displayStep === "rates" ? (', 'displayStep === "pay" ? (', 'displayStep === "done" && checkoutRequest ?']) {
    assert.ok(source.includes(step), step);
  }
  // La solicitud que devolvio quotes/select (contrato: serviceRequest.id).
  assert.equal(checkoutRequestId({ serviceRequest: { id: "cmfwdpkg01" }, immediateForwardFeeCents: 500 }, []), "cmfwdpkg01");
});

test("seleccion de tarifa: se vuelve a los datos sin perder nada; desde Review & Pay ya no (no otra solicitud)", () => {
  assert.equal(canGoBack("rates"), true);
  assert.equal(canGoBack("rates", true), false, "no mientras se elige");
  assert.equal(canGoBack("pay"), false);
  assert.equal(canGoBack("done"), false);
  const source = detail();
  assert.ok(source.includes('disabled={!canGoBack(displayStep, selectRate.isPending)}'));
  assert.ok(source.includes("onPress={() => (selectRate.isPending ? null : setSelectedRateId(rate.optionId))}"));
  // El resumen de la tarifa sale de la misma respuesta del backend (tarifa + immediateForwardFeeCents).
  assert.deepEqual(chargeFromRate({ totalAmount: { amount: 206 } }, 500), { shippingAndHandling: 206, mailForwardingFee: 500, total: 706, complete: true });
});

test("desglose completo: paymentBreakdown de DEMOG3 ($2.06 + $5.00 = $7.06), Confirm & Pay con ese importe", () => {
  const summary = checkoutBreakdown({ request: packageRequest(), formatMoney: usd });
  assert.equal(summary.source, "paymentBreakdown");
  assert.deepEqual(summary.rows.map((r) => [r.label, r.cents ?? r.text]), [
    ["Shipping & Handling", 206],
    ["Mail Forwarding Fee", 500],
    ["Total", 706],
  ]);
  assert.equal(summary.totalCents, 706);
  assert.equal(confirmPayLabel(summary.totalCents, usd), "Confirm & Pay $7.06");
  assert.equal(confirmPayLabel(null, usd), "Confirm & Pay", "sin importe del backend no se inventa uno");
  assert.match(exactChargeConsent(706, usd, "DEMO Visa •••• 4242"), /one-time charge of \$7\.06 to DEMO Visa •••• 4242/);
  // Con seguro: incluido, con el valor declarado del backend.
  const insured = checkoutBreakdown({
    request: packageRequest({ paymentBreakdown: { ...DEMOG3_BREAKDOWN, insurance: { requested: true, insuredValueCents: 20000 }, shippingAndHandlingCents: 506, totalCents: 1006 } }),
    formatMoney: usd,
  });
  assert.deepEqual(insured.rows.map((r) => r.label), ["Shipping & Handling", "Mail Forwarding Fee", "Insurance", "Total"]);
  assert.equal(insured.rows[2].text, "Included (declared value $200.00)");
  // Ningun importe fijo en el codigo.
  for (const source of [detail(), zohoCard()]) assert.ok(!source.includes("7.06") && !source.includes("706"));
});

test("si la factura trae otro total, manda la factura (se avisa); sin paymentBreakdown, la cotizacion elegida", () => {
  const changed = checkoutBreakdown({ request: packageRequest(), invoice: { shippingAndHandling: 250, mailForwardingFee: 500, total: 750 }, formatMoney: usd });
  assert.equal(changed.source, "invoice");
  assert.equal(changed.totalCents, 750);
  assert.equal(changed.changed, true);
  const same = checkoutBreakdown({ request: packageRequest(), invoice: { shippingAndHandling: 206, mailForwardingFee: 500, total: 706 } });
  assert.equal(same.source, "paymentBreakdown");
  const quote = checkoutBreakdown({ request: packageRequest({ paymentBreakdown: undefined }), quoteCharge: chargeFromRate({ totalAmount: { amount: 206 } }, 500) });
  assert.equal(quote.source, "quote");
  assert.equal(quote.totalCents, 706);
  assert.deepEqual(checkoutBreakdown({}).rows, []);
});

test("pago exitoso: 'done' solo con PAID del backend; despues se refrescan detalle, Billing y avisos", () => {
  assert.equal(checkoutPaymentState(packageRequest()), "unpaid");
  assert.equal(checkoutPaymentState(packageRequest({ forwardDetails: { paymentStatus: "PAYMENT_PENDING" } })), "processing");
  assert.equal(checkoutPaymentState(packageRequest({ forwardDetails: { paymentStatus: "PAID" } })), "paid");
  const source = detail();
  assert.ok(source.includes('const displayStep = forwardStep === "pay" && checkoutState === "paid" ? "done" : forwardStep;'));
  assert.ok(!/setForwardStep\("done"\)/.test(source), "nunca se marca pagado en local");
  // Refresco de Billing, avisos y panel al confirmar el pago.
  const effect = source.slice(source.indexOf("const refreshedAfterPaid = useRef(null);"), source.indexOf("const enterCheckout"));
  assert.ok(effect.includes("invalidateRequestRelatedQueries(queryClient);"));
  // El resultado: etiqueta y tracking cuando lleguen (el detalle se vuelve a pedir mientras tanto).
  const result = source.slice(source.indexOf("function CheckoutResult("), source.indexOf("/** \"13\""));
  assert.ok(result.includes('label={"Label"}') || result.includes('label="Label"'));
  assert.ok(result.includes('label="Tracking" value={details.trackingNumber || "Available once the label is ready"}'));
  // La respuesta de la tarjeta guardada: pagado solo si el backend lo dice.
  assert.equal(interpretPrepareResponse({ success: true, paid: true, paymentStatus: "PAID", amount: 706 }).kind, "paid");
});

test("pago rechazado: se queda el checkout, se explica y se puede actualizar la tarjeta, sin otra solicitud", () => {
  assert.equal(checkoutPaymentState(packageRequest({ forwardDetails: { paymentStatus: "FAILED" } })), "failed");
  const source = detail();
  const pay = source.slice(source.indexOf("function ForwardCheckoutPayment("), source.indexOf("function CheckoutResult("));
  assert.ok(pay.includes('state === "failed" ? ('));
  const zoho = zohoCard();
  assert.ok(zoho.includes('if (outcome?.reason === "DECLINED") {'));
  assert.ok(zoho.includes("(declined || card?.declined) && zohoActions.updateCard ? ("));
  // Tarjeta rechazada en billing/payment: Confirm & Pay bloqueado hasta actualizarla.
  assert.ok(zoho.includes("disabled={busy || status.waiting || card?.declined === true}"));
  assert.deepEqual(savedCardSummary({ zoho: { cards: [{ brand: "Visa", last4: "4242", status: "declined" }] } }), { label: "Visa •••• 4242", declined: true, demo: false });
  // Autenticacion del banco: el flujo seguro del proveedor.
  assert.equal(checkoutPaymentState(packageRequest({ forwardDetails: { paymentStatus: "AUTHENTICATION_REQUIRED" } })), "authentication");
});

test("recuperacion: el reenvio sin pagar se retoma desde el detalle, sin crear otro", () => {
  const older = packageRequest({ id: "cmold", createdAt: "2026-12-01T00:00:00.000Z" });
  const latest = packageRequest({ id: "cmnew", createdAt: "2026-12-03T00:00:00.000Z", forwardDetails: { paymentStatus: "FAILED", quotedAmountCents: 206 } });
  const paid = packageRequest({ id: "cmpaid", createdAt: "2026-12-04T00:00:00.000Z", status: "READY_TO_SHIP", forwardDetails: { paymentStatus: "PAID", quotedAmountCents: 206 } });
  const letterNoPrice = { id: "cml", type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "NOT_STARTED" } };
  assert.equal(pendingPackageCheckout([older, latest, paid, letterNoPrice]).id, "cmnew");
  assert.equal(pendingPackageCheckout([paid, letterNoPrice]), null);
  assert.equal(checkoutRequestId(null, [older, latest]), "cmnew", "respuesta perdida: la que espera pago");
  // El detalle sigue ofreciendo el pago (ForwardPaymentCard) para el paquete pendiente.
  const source = detail();
  assert.ok(source.includes('title={staffPrepared ? "Forward Payment" : "Complete payment"}'));
  assert.ok(source.includes('title={isCheckout ? "Complete payment" : stage?.title || "Forward Payment"}'));
  assert.ok(source.includes("If you close this window, your request is kept and you can finish the payment from the item details."));
});

test("sin solicitudes duplicadas: candado, y ante un error incierto se recupera la que ya existe", () => {
  const source = detail();
  assert.ok(source.includes("selectLock.run(() => (selectRate.isPending ? null : selectRate.mutateAsync().catch(() => {})));"));
  assert.ok(source.includes("quoteLock.run(() => {"));
  const onError = source.slice(source.indexOf("onError: async (error) => {"), source.indexOf("const anyPending ="));
  assert.ok(onError.includes("if (!error?.response || error.response.status === 409) {"));
  assert.ok(onError.includes("const pending = pendingPackageCheckout(fresh?.data?.item?.serviceRequests);"));
  assert.ok(onError.includes("enterCheckout(pending.id);"));
  // Cotizacion vencida u opciones cambiadas: nuevas tarifas, de vuelta a los datos.
  assert.ok(onError.includes('outcome.kind === "quote-invalid"'));
  assert.ok(onError.includes('setForwardStep("details");'));
});

test("sin cobros duplicados: candado en cada pago, y nada se paga al abrir Review & Pay", () => {
  const zoho = zohoCard();
  const code = zoho.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(!code.includes("useEffect("), "nada se llama al montar");
  assert.ok(zoho.includes("onPress={() => guardedPayment(payWithSavedCard)}"));
  assert.ok(zoho.includes("lock.run(() => (quoteBlocked ? Promise.resolve() : mutation.mutateAsync(variables).catch(() => {})));"));
  // Mientras se cobra no se cierra el modal ni se cambia nada.
  const source = detail();
  assert.ok(source.includes('busy={quoteRates.isPending || selectRate.isPending || (displayStep === "pay" && anyMutating)}'));
  assert.ok(source.includes('<Button variant="outline" disabled={anyMutating} onPress={discardForward}>'));
});

// ── Cartas: solicitud con consentimiento y cobro posterior ───────────────────

test("carta con consentimiento valido: el personal cobra (total del backend), sin Review & Pay ni Pay now", () => {
  const { details, breakdown } = letter("READY_FOR_PAYMENT");
  const decision = staffChargeDecision({ itemType: "LETTER", details, consent: consentValid, feeCents: null, breakdown });
  assert.equal(decision.mode, "staff-charge");
  assert.equal(decision.totalCents, 706, "paymentBreakdown.totalCents, sin sumar en la app");
  const stage = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: details, paymentBreakdown: breakdown }, { staffPrepared: true, staffCharge: decision, centerCharges: true });
  assert.equal(stage.title, "Awaiting center charge");
  assert.match(stage.description, /^Your shipment has been prepared\. Your authorized payment method will be charged by our staff/);
  assert.equal(stage.action, null);
  // La hoja: Submit Forwarding Request, nunca Confirm & Pay.
  const sheet = letterSheet();
  assert.ok(sheet.includes("Submit Forwarding Request"));
  assert.ok(!sheet.includes("Confirm & Pay"));
});

test("carta sin consentimiento valido: pago en la app; la hoja ofrece autorizarlo (opcional) antes de pedir", () => {
  const { details, breakdown } = letter("READY_FOR_PAYMENT");
  assert.deepEqual(staffChargeDecision({ itemType: "LETTER", details, consent: consentMissing, breakdown }), { mode: "manual", reason: "NOT_AUTHORIZED" });
  assert.equal(consentMissing.canGrant, true);
  const sheet = letterSheet();
  assert.ok(sheet.includes("<AutoChargeConsentOffer"));
  assert.ok(sheet.includes("Optional. Authorize it now"));
  const source = detail();
  assert.ok(source.includes("There is no active automatic charge authorization for this shipment. Review and pay it in the app."));
});

test("carta por encima del limite autorizado: pago en la app, con el maximo del backend", () => {
  const { details } = letter("READY_FOR_PAYMENT");
  const decision = staffChargeDecision({
    itemType: "LETTER",
    details,
    consent: consentValid,
    breakdown: { ...DEMOG3_BREAKDOWN, shippingAndHandlingCents: 7100, totalCents: 7600 },
  });
  assert.deepEqual(decision, { mode: "manual", reason: "LIMIT_EXCEEDED", totalCents: 7600, maxLabel: "$75.00 USD" });
  assert.ok(detail().includes('"This shipment costs more than your authorized maximum" + (decision.maxLabel ? " of " + decision.maxLabel : "")'));
});

test("carta pendiente de preparacion: sin precio definitivo", () => {
  const stage = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "NOT_STARTED" } }, { staffPrepared: true, centerCharges: true });
  assert.equal(stage.title, "Pending preparation");
  assert.equal(stage.description, "Our staff is preparing and weighing your mail. The final price is not set yet.");
  assert.equal(stage.action, null);
});

test("carta pendiente de cobro por el personal: en curso, solo esperar", () => {
  const { details, breakdown } = letter("PAYMENT_PENDING");
  const decision = staffChargeDecision({ itemType: "LETTER", details, consent: consentValid, breakdown });
  assert.equal(decision.mode, "staff-charge");
  const stage = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: details, paymentBreakdown: breakdown }, { staffPrepared: true, staffCharge: decision, centerCharges: true });
  assert.equal(stage.title, "Charge in progress");
  assert.equal(stage.action, null);
});

test("cobro fallido: aviso claro, Manage Payment Method; sin otra solicitud ni otra autorizacion", () => {
  const { details, breakdown } = letter("FAILED");
  const decision = staffChargeDecision({ itemType: "LETTER", details, consent: consentValid, breakdown });
  assert.equal(decision.mode, "staff-charge");
  const stage = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: details }, { staffPrepared: true, staffCharge: decision, centerCharges: true });
  assert.equal(stage.title, "Payment failed");
  assert.equal(stage.description, STAFF_CHARGE_FAILED_MESSAGE);
  const source = detail();
  const card = source.slice(source.indexOf("  if (centerCharges) {"), source.indexOf("// Por que el pago es manual"));
  assert.ok(card.includes("Manage Payment Method"));
  assert.ok(!/ZohoForwardPaymentCard|Review & Pay|Pay now/.test(card));
});

// ── Cuenta demo de App Review ────────────────────────────────────────────────

test("tarjeta demo: se ve como DEMO, se actualiza en el backend (sin navegador) y Billing se relee", () => {
  const demoBilling = { zoho: { demo: true, cards: [{ brand: "Visa", last4: "4242", status: "declined", demo: true }] } };
  assert.deepEqual(savedCardSummary(demoBilling), { label: "DEMO Visa •••• 4242", declined: true, demo: true });
  const zoho = zohoCard();
  assert.ok(zoho.includes("if (data?.demo === true && data?.simulated === true) return { demo: true, paymentMethod: data.paymentMethod || null };"));
  assert.ok(zoho.includes("queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });"));
  const request = { id: "cmfwd1", type: "FORWARD", appReviewDemo: { actions: { simulatePaymentMethodUpdate: true } } };
  assert.deepEqual(forwardDemoActions(request).map((a) => [a.label, a.path]), [
    ["Update Demo Payment Method", "/client/app-review-demo/forwarding/cmfwd1/simulate-payment-method-update"],
  ]);
});

test("reintento simulado y despacho: solo si el backend los autoriza para esa solicitud", () => {
  const retry = { id: "cmfwd1", type: "FORWARD", appReviewDemo: { actions: { simulateStaffRetry: true, simulateDispatch: false } } };
  assert.deepEqual(forwardDemoActions(retry).map((a) => a.label), ["Simulate Staff Retry"]);
  assert.equal(forwardDemoResultMessage("simulateStaffRetry", { paymentStatus: "PAID" }), "The charge was approved. Your label is ready.");
  assert.match(forwardDemoResultMessage("simulateStaffRetry", { paymentStatus: "FAILED" }), /Update the demo payment method so our staff can retry/);
  const dispatch = { id: "cmfwd1", type: "FORWARD", appReviewDemo: { actions: { simulateDispatch: true } } };
  assert.deepEqual(forwardDemoActions(dispatch).map((a) => a.label), ["Simulate Dispatch Confirmation"]);
  assert.equal(forwardDemoResultMessage("simulateDispatch", { trackingNumber: "DEMO1234567890" }), "Forwarded with tracking DEMO1234567890.");
  const shipped = describeForwardStage({ type: "FORWARD", status: "COMPLETED", forwardDetails: { shipmentStatus: "SHIPPED", trackingNumber: "DEMO1234567890" } }, { centerCharges: true });
  assert.equal(shipped.title, "Dispatched");
});

test("cobro de carta demo: Simulate Successful/Failed Charge, presentados como pasos del personal", () => {
  const request = { id: "cmfwd1", type: "FORWARD", appReviewDemo: { actions: { simulateCenterCharge: true } } };
  assert.deepEqual(forwardDemoActions(request).map((a) => [a.label, a.body]), [
    ["Simulate Successful Charge", { outcome: "APPROVED" }],
    ["Simulate Failed Charge", { outcome: "DECLINED" }],
  ]);
  const card = read("src/components/common/app-review-demo-actions.jsx");
  assert.ok(card.includes("Staff simulation: these buttons simulate what our staff does"));
  assert.ok(card.includes("You are not approving a new payment."));
});

test("aislamiento demo: sin acciones del backend no hay botones; el pago demo no abre formularios comerciales", () => {
  assert.deepEqual(forwardDemoActions(packageRequest()), [], "cliente real: sin appReviewDemo");
  assert.deepEqual(forwardDemoActions({ ...packageRequest(), appReviewDemo: { actions: { simulateDispatch: false } } }), []);
  assert.equal(offerSecurePage({ demo: true, savedCardAllowed: true }), false);
  assert.equal(offerSecurePage({ demo: false, savedCardAllowed: true }), true);
  assert.equal(offerSecurePage({ demo: true, savedCardAllowed: false }), true, "sin tarjeta guardada, la unica salida");
  // La cuenta demo la marca el backend (capacidades, revision o tarjeta), nunca un correo.
  const zoho = zohoCard();
  assert.ok(zoho.includes("const demo = capabilities?.demo?.active === true || invoice?.demo === true || card?.demo === true;"));
  assert.ok(!/\.email\b|mailboxNumber|APP_REVIEW/.test(zoho.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")));
});

test("Billing: tras pagar o actualizar la tarjeta se relee lo que depende del pago", () => {
  const zoho = zohoCard();
  const refresh = zoho.slice(zoho.indexOf("const refreshAfterPayment = useCallback("), zoho.indexOf("const status = usePaymentStatus("));
  for (const key of ["[BILLING_PAYMENT_QUERY_KEY]", '["client-payment-alerts"]', '["client-account-alerts"]', '["client-mail-items"]']) {
    assert.ok(refresh.includes(key), key);
  }
  assert.ok(detail().includes('View invoice in Billing'));
});

// ── The Worx ─────────────────────────────────────────────────────────────────

test("The Worx: Stripe en el mismo checkout, sin textos ni reglas de cobro de HDG", () => {
  const source = detail();
  const pay = source.slice(source.indexOf("function ForwardCheckoutPayment("), source.indexOf("function CheckoutResult("));
  assert.ok(pay.includes("mode === FORWARD_PAYMENT_STRIPE_CHECKOUT ? ("));
  assert.ok(pay.includes("<StripeForwardPayment request={request} mailItemId={mailItemId} capabilities={capabilities} onRefresh={onRefresh} />"));
  // Sin centerCharges (Stripe), los estados de siempre.
  const stage = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "NOT_STARTED" } }, { staffPrepared: true });
  assert.equal(stage.title, "Waiting for staff preparation");
  const failed = describeForwardStage({ type: "FORWARD", status: "OPEN", forwardDetails: { paymentStatus: "FAILED", quotedAmountCents: 900 } });
  assert.equal(failed.title, "Payment declined");
  // Billing de Stripe no tiene zoho.cards: sin tarjeta Zoho que ensenar.
  assert.equal(savedCardSummary({ stripe: { paymentMethods: [] } }), null);
  // El texto del boton para The Worx no cambia.
  assert.ok(source.includes('{stageOptions?.centerCharges ? "Manage Payment Method" : "Review payment method"}'));
});

test("destino del resumen: el que guardo el backend; sin el, el que envio el cliente", () => {
  const snapshot = { destinationAddressSnapshot: { name: "Demo Reviewer", addressLine1: "100 Ocean Dr", cityTown: "Miami", stateProvince: "FL", postalCode: "33139" } };
  assert.deepEqual(destinationLines(snapshot, { recipient: "Other" }), ["Demo Reviewer", "100 Ocean Dr", "Miami, FL 33139"]);
  assert.deepEqual(destinationLines(null, { recipient: "Ana", address1: "1 Main St", city: "Austin", state: "TX", zip: "78701" }), ["Ana", "1 Main St", "Austin, TX 78701"]);
});
