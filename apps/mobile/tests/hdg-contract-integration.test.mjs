/**
 * Integracion del contrato movil de HDG (CONTRATO-MOVIL-HDG.md, backend
 * work/hdg-review-final). Las respuestas simuladas tienen la forma del contrato.
 *
 * Reglas que se prueban:
 *   - escaneo: plan, paginas y tarifa solo de `scanBenefit`;
 *   - un boton demo solo si el backend lo autoriza para ese objeto;
 *   - desglose del reenvio de `paymentBreakdown`, sin calculos propios;
 *   - seguro de paquetes solo con `capabilities.forwarding.insurance.parcels`;
 *   - 1583: `reviewInProgress`, 409 FORM_1583_UNDER_REVIEW y bloque demo;
 *   - The Worx sin cambios (Basic, Stripe, textos de siempre).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pickScanBenefit, scanBenefitDetails, scanServiceNotice } from "../src/lib/service-notices.js";
import {
  apiRelativePath,
  demoActionErrorMessage,
  forwardDemoActions,
  forwardDemoResultMessage,
  pickupDemoActionFor,
  scanDemoAction,
  scanDemoResultMessage,
  uspsDemo,
} from "../src/lib/app-review-demo.js";
import { paymentBreakdownRows } from "../src/lib/price-display.js";
import { pickInsurance } from "../src/lib/capabilities.js";
import { buildShippingOptions, insuranceAvailableFor, shippingOptionsProblem } from "../src/lib/forwarding-options.js";
import { describeConsent, letterChargeExplanation } from "../src/lib/auto-charge-consent.js";
import { describeForwardStage } from "../src/lib/forward-stage.js";
import { canShowUploadForm, handleSubmitError, isInReview, resolveUspsView, submittedDocuments } from "../src/lib/usps-compliance-state.js";
import { REQUEST_RELATED_QUERY_KEYS } from "../src/lib/request-cache.js";
import { forwardFieldsFromAddress } from "../src/lib/forwarding-addresses.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const usd = (cents) => "$" + (cents / 100).toFixed(2);

// ── A. scanBenefit ──────────────────────────────────────────────────────────

// Google (A-9002): Premium con 50 paginas y $0.50 por pagina extra.
const GOOGLE_BENEFIT = {
  planCode: "PREMIUM",
  planName: "Premium",
  unlimited: false,
  umsActive: false,
  cycle: { startAt: "2026-12-01T00:00:00.000Z", endAt: "2027-01-01T00:00:00.000Z" },
  includedPagesPerCycle: 50,
  usedPagesInCycle: 12,
  remainingPagesInCycle: 38,
  extraPageFeeCents: 50,
  basicScanFeeCents: null,
  basicIncludedPages: null,
  label: "50 pages per billing cycle",
  description: "Your Premium plan includes 50 scanned pages per billing cycle (38 left). Extra pages are $0.50 each.",
};
// Apple (A-9001): Premium con UMS.
const APPLE_BENEFIT = {
  planCode: "PREMIUM",
  planName: "Premium",
  unlimited: true,
  umsActive: true,
  includedPagesPerCycle: null,
  remainingPagesInCycle: null,
  usedPagesInCycle: 0,
  extraPageFeeCents: 0,
  label: "Unlimited scanning",
  description: "Unlimited Mail Scanning is active.",
};
const hdgNotices = (scanBenefit) => ({
  servicePlan: "PREMIUM",
  basicPlanServiceNoticesApply: false,
  basicPlanServiceNotices: null,
  basicPlanServiceNoticesStatus: "CONFIRMED",
  scanBenefit,
});

test("escaneo Google (Premium 50): paginas y tarifa de scanBenefit, sin aviso de cargo de Basic", () => {
  const usage = { scanBenefit: GOOGLE_BENEFIT, usage: { scanRequests: { active: 1, pendingWithoutPageCount: 1 }, scanPages: { pendingInCycle: 0 } } };
  const notice = scanServiceNotice({ notices: hdgNotices(GOOGLE_BENEFIT), usage });
  assert.equal(notice.chargeNotice, false);
  assert.equal(notice.message, GOOGLE_BENEFIT.description);
  assert.deepEqual(notice.details, [
    "Pages included this cycle: 50",
    "Pages used: 12",
    "Pages remaining: 38",
    "1 scan in progress (pages are counted once scanned)",
    "Each extra page: $0.50",
  ]);
  assert.doesNotMatch([notice.title, notice.message, ...notice.details].join(" "), /Basic|\$5\.00|10 pages/);
});

test("escaneo Apple (UMS): ilimitado, sin cupo ni tarifa", () => {
  const notice = scanServiceNotice({ notices: hdgNotices(APPLE_BENEFIT), usage: null });
  assert.deepEqual(notice.details, ["Unlimited scanning"]);
  assert.equal(notice.chargeNotice, false);
});

test("aviso de cargo de Basic: solo si basicPlanServiceNoticesApply === true y trae scan", () => {
  const basic = { scan: { title: "Scan service fee", message: "Billed at $5.00 for up to 10 pages, plus {{fee}} each.", confirmLabel: "Continue", extraPageFeeCents: 50 } };
  // El backend nuevo dice que no aplica: aunque llegara el texto, no se ensena.
  const no = scanServiceNotice({ notices: { ...hdgNotices(GOOGLE_BENEFIT), basicPlanServiceNotices: basic, basicPlanServiceNoticesApply: false } });
  assert.equal(no.chargeNotice, false);
  assert.doesNotMatch(no.message, /\$5\.00/);
  // The Worx Basic con el backend nuevo.
  const worx = scanServiceNotice({ notices: { servicePlan: "BASIC", basicPlanServiceNoticesApply: true, basicPlanServiceNotices: basic } });
  assert.equal(worx.chargeNotice, true);
  assert.match(worx.message, /\$5\.00 for up to 10 pages, plus \$0\.50/);
  // The Worx Basic con el backend anterior (sin el campo): como siempre.
  const legacy = scanServiceNotice({ notices: { servicePlan: "BASIC", basicPlanServiceNotices: basic } });
  assert.equal(legacy.chargeNotice, true);
  // Apply true sin texto: no se inventa uno.
  assert.equal(scanServiceNotice({ notices: { servicePlan: "BASIC", basicPlanServiceNoticesApply: true, basicPlanServiceNotices: null } }).chargeNotice, false);
});

test("scanBenefit: un campo que falta no se rellena con nada", () => {
  const benefit = pickScanBenefit({ planCode: "PREMIUM", includedPagesPerCycle: 50 });
  assert.deepEqual(scanBenefitDetails(benefit), ["Pages included this cycle: 50"]);
  assert.equal(pickScanBenefit(null), null);
  const basic = pickScanBenefit({ planCode: "BASIC", basicScanFeeCents: 500, basicIncludedPages: 10, extraPageFeeCents: 50 });
  assert.deepEqual(scanBenefitDetails(basic), ["Scan fee: $5.00 for up to 10 pages", "Each extra page: $0.50"]);
});

test("Billing usa scanBenefit y cuenta los escaneos sin paginas aun", () => {
  const billing = read("src/app/(client)/billing.jsx");
  assert.match(billing, /const benefit = pickScanBenefit\(data\?\.scanBenefit\);/);
  assert.match(billing, /pendingWithoutPageCount/);
  assert.match(billing, /scanBenefitDetails\(benefit, \{ inProgress: scansWithoutPages \}\)/);
});

// ── Acciones demo: solo si el backend las autoriza ──────────────────────────

test("rutas del backend: solo de la API de cliente, sin host ni trucos", () => {
  assert.equal(apiRelativePath("/api/v1/client/app-review-demo/usps-1583/submit"), "/client/app-review-demo/usps-1583/submit");
  assert.equal(apiRelativePath("/client/app-review-demo/service-requests/cm1/complete-scan"), "/client/app-review-demo/service-requests/cm1/complete-scan");
  for (const bad of ["https://evil.test/client/x", "//evil.test/client/x", "/client/../admin", "/admin/users", "/client/x?y=1", "client/x", null, 42]) {
    assert.equal(apiRelativePath(bad), null, String(bad));
  }
  assert.equal(apiRelativePath("/client/billing/payment", { prefix: "/client/app-review-demo/" }), null);
});

test("Simulate Scan Completion: solo con availableActions.demo de la pieza", () => {
  const action = scanDemoAction({
    canRequestScan: false,
    demo: { simulateScanCompletion: { serviceRequestId: "cmscan1", endpoint: "/client/app-review-demo/service-requests/cmscan1/complete-scan" } },
  });
  assert.deepEqual(action, { serviceRequestId: "cmscan1", path: "/client/app-review-demo/service-requests/cmscan1/complete-scan" });
  // Cliente real: sin `demo`, sin boton.
  assert.equal(scanDemoAction({ canRequestScan: true }), null);
  assert.equal(scanDemoAction(null), null);
  // Una ruta que no es la del contrato no se llama.
  assert.equal(scanDemoAction({ demo: { simulateScanCompletion: { serviceRequestId: "x", endpoint: "/client/service-requests/x/cancel" } } }), null);
  assert.match(scanDemoResultMessage({ completed: true, scan: { pageCount: 1, charge: "NONE" } }), /sample scan is ready/);
  assert.match(scanDemoResultMessage({ scan: { pageCount: 3, extraPages: 2, amountCents: 100, charge: "SIMULATED" } }), /demo invoice/);
  assert.match(scanDemoResultMessage({ alreadyCompleted: true }), /already completed/);
});

test("reenvio demo: solo las acciones a true de ESA solicitud, con las rutas del contrato", () => {
  const request = {
    id: "cmfwd1",
    type: "FORWARD",
    appReviewDemo: {
      chargeState: "PENDING",
      actions: { simulateCenterCharge: true, simulatePaymentMethodUpdate: false, simulateStaffRetry: false, simulateDispatch: false },
    },
  };
  const actions = forwardDemoActions(request);
  assert.deepEqual(actions.map((a) => [a.label, a.path, a.body]), [
    ["Simulate Successful Charge", "/client/app-review-demo/forwarding/cmfwd1/simulate-center-charge", { outcome: "APPROVED" }],
    ["Simulate Failed Charge", "/client/app-review-demo/forwarding/cmfwd1/simulate-center-charge", { outcome: "DECLINED" }],
  ]);
  const declined = { ...request, appReviewDemo: { actions: { simulatePaymentMethodUpdate: true, simulateStaffRetry: true } } };
  assert.deepEqual(forwardDemoActions(declined).map((a) => a.path.split("/").pop()), ["simulate-payment-method-update", "simulate-staff-retry"]);
  assert.deepEqual(forwardDemoActions(declined).map((a) => a.label), ["Update Demo Payment Method", "Simulate Staff Retry"]);
  const paid = { ...request, appReviewDemo: { actions: { simulateDispatch: true } } };
  assert.deepEqual(forwardDemoActions(paid).map((a) => a.label), ["Simulate Dispatch Confirmation"]);
  // Cliente real o solicitud que no es de reenvio: nada.
  assert.deepEqual(forwardDemoActions({ id: "cm2", type: "FORWARD" }), []);
  assert.deepEqual(forwardDemoActions({ ...paid, type: "SCAN" }), []);
  assert.deepEqual(forwardDemoActions({ ...paid, id: "../x" }), []);
  // Mensajes con lo que devolvio el backend.
  assert.match(forwardDemoResultMessage("simulateDispatch", { trackingNumber: "DEMO1234567890" }), /DEMO1234567890/);
  assert.match(forwardDemoResultMessage("simulateCenterCharge", { charged: false, paymentStatus: "FAILED", failureCode: "ZOHO_PAYMENT_DECLINED" }), /declined and nothing was charged/);
  assert.match(forwardDemoResultMessage("simulateStaffRetry", { payment: { paymentStatus: "PAID" } }), /approved/);
});

test("recogida demo: el boton sale en las piezas de esa recogida, si el backend la marca disponible", () => {
  const response = {
    pickups: [
      {
        serviceRequestId: "cmpick1",
        status: "IN_PROGRESS",
        mailItemIds: ["item-a", "item-b"],
        action: { available: true, method: "POST", path: "/api/v1/client/app-review-demo/pickups/cmpick1/confirm", label: "Simulate Pickup Confirmation" },
      },
      { serviceRequestId: "cmpick2", mailItemIds: ["item-c"], action: { available: false, method: "POST", path: "/api/v1/client/app-review-demo/pickups/cmpick2/confirm" } },
    ],
  };
  assert.deepEqual(pickupDemoActionFor(response, "item-b"), {
    serviceRequestId: "cmpick1",
    path: "/client/app-review-demo/pickups/cmpick1/confirm",
    label: "Simulate Pickup Confirmation",
  });
  assert.equal(pickupDemoActionFor(response, "item-c"), null);
  assert.equal(pickupDemoActionFor(response, "item-z"), null);
  assert.equal(pickupDemoActionFor(null, "item-a"), null);
});

test("la tarjeta demo del detalle: recogidas solo con capabilities.demo, y todo se refresca", () => {
  const card = read("src/components/common/app-review-demo-actions.jsx");
  assert.match(card, /enabled: Boolean\(demoActive\)/);
  assert.match(card, /scanDemoAction\(availableActions\)/);
  assert.match(card, /forwardDemoActions\(request\)/);
  assert.match(card, /await invalidateRequestRelatedQueries\(queryClient\);/);
  const detail = read("src/app/(client)/mail-items/[id].jsx");
  assert.match(detail, /<AppReviewDemoActions/);
  assert.match(detail, /demoActive=\{screenCapabilities\.demo\?\.active === true\}/);
  assert.match(demoActionErrorMessage({ response: { status: 404, data: { code: "NOT_FOUND" } } }), /not available for this account/);
  assert.match(demoActionErrorMessage({ response: { status: 409, data: { code: "APP_REVIEW_DEMO_ACTION_NOT_AVAILABLE" } } }), /refresh/);
});

test("ninguna decision demo por correo, buzon o variable local", () => {
  const files = [
    "src/lib/app-review-demo.js",
    "src/components/common/app-review-demo-actions.jsx",
    "src/app/(client)/usps-verification.jsx",
    "src/app/(client)/billing.jsx",
    "src/app/(client)/mail-items/[id].jsx",
  ];
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /appreview-|A-900[12]|EXPO_PUBLIC_.*DEMO|isDemoAccount/i, file);
  }
});

// ── B. Reenvio: desglose, seguro, textos ────────────────────────────────────

test("paymentBreakdown: Shipping & Handling, Mail Forwarding Fee, Insurance, Total y Paid tal cual", () => {
  const rows = paymentBreakdownRows(
    {
      status: "PAID",
      currency: "USD",
      shippingAndHandlingCents: 201,
      mailForwardingFeeCents: 500,
      insurance: { requested: true, insuredValueCents: 30000, includedInShippingAndHandling: true },
      totalCents: 701,
      paidCents: 701,
    },
    usd
  );
  assert.deepEqual(rows, [
    { label: "Shipping & Handling", cents: 201 },
    { label: "Mail Forwarding Fee", cents: 500 },
    { label: "Insurance", text: "Included (declared value $300.00)" },
    { label: "Total", cents: 701, strong: true },
    { label: "Paid", cents: 701 },
  ]);
  // Sin precio todavia: total pendiente, sin Fee a 0 ni Paid.
  assert.deepEqual(paymentBreakdownRows({ status: "PENDING_QUOTE", shippingAndHandlingCents: null, mailForwardingFeeCents: 0, totalCents: null, paidCents: 0 }), [
    { label: "Shipping & Handling", cents: null },
    { label: "Total", cents: null, strong: true },
  ]);
  // Backend anterior: null, y la pantalla usa lo de siempre.
  assert.equal(paymentBreakdownRows(undefined), null);
  assert.match(read("src/app/(client)/mail-items/[id].jsx"), /paymentBreakdownRows\(request\.paymentBreakdown, formatMoneyFromCents\)/);
});

test("seguro de paquetes: solo si capabilities.forwarding.insurance.parcels es true (demo)", () => {
  const real = pickInsurance({ letters: true, parcels: false, minInsuredValueCents: 10000, maxInsuredValueCents: 500000 });
  const demo = pickInsurance({ letters: true, parcels: true, minInsuredValueCents: 10000, maxInsuredValueCents: 500000 });
  assert.equal(insuranceAvailableFor("PACKAGE", real), false);
  assert.equal(insuranceAvailableFor("LARGE_ENVELOPE", real), false);
  assert.equal(insuranceAvailableFor("PACKAGE", demo), true);
  assert.equal(insuranceAvailableFor("LARGE_ENVELOPE", demo), true);
  assert.equal(insuranceAvailableFor("LETTER", demo), true);
  assert.equal(insuranceAvailableFor("LETTER", { letters: false }), false);
  // Sin el campo (backend anterior): solo cartas, como antes.
  assert.equal(insuranceAvailableFor("PACKAGE", pickInsurance(undefined)), false);

  const input = { itemType: "PACKAGE", trackingRequested: true, insuranceRequested: true, insuredValue: "300" };
  assert.equal(shippingOptionsProblem({ ...input, insurance: real }).code, "INSURANCE_NOT_AVAILABLE_FOR_PACKAGES");
  assert.deepEqual(buildShippingOptions({ ...input, insurance: real }), { trackingRequested: true, insuranceRequested: false });
  assert.equal(shippingOptionsProblem({ ...input, insurance: demo }), null);
  assert.deepEqual(buildShippingOptions({ ...input, insurance: demo }), { trackingRequested: true, insuranceRequested: true, insuredValueCents: 30000 });
});

test("dirección demo completa: 'Use this address' copia también el teléfono", () => {
  const fields = forwardFieldsFromAddress({
    recipient: "App Review",
    company: "My HDG Mail",
    addressLine1: "1 Demo Way",
    addressLine2: "Suite 2",
    city: "Hollywood",
    state: "FL",
    zip: "33020",
    country: "US",
    phone: "+19545550100",
  });
  assert.equal(fields.recipient, "App Review");
  assert.equal(fields.phone, "+19545550100");
  assert.equal(fields.zip, "33020");
});

const AUTHORIZED = describeConsent({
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

test("Forward Letter: los textos del contrato segun la autorizacion; The Worx como siempre", () => {
  assert.match(letterChargeExplanation(AUTHORIZED), /With the payment authorization you gave, we will charge your saved payment method up to \$75\.00 .*per shipment and notify you\. Nothing is charged at this time\./);
  const without = letterChargeExplanation(null, { authorizationAvailable: true });
  assert.match(without, /If you authorize automatic forwarding payments, we will charge your saved payment method within that limit; otherwise you will pay the total in the app before it ships\. Nothing is charged at this time\./);
  assert.doesNotMatch(without, /you will see the complete total before you pay/);
  // Centro sin cobro automatico (The Worx).
  assert.match(letterChargeExplanation(null), /Nothing is charged at this time: you will see the complete total before you pay\./);
});

test("estados del reenvio con cobro del centro: textos del contrato; sin la opcion, los de siempre", () => {
  const forward = (status, details, extra = {}) => ({ type: "FORWARD", status, forwardDetails: details, ...extra });
  const opts = { staffPrepared: true, centerCharges: true };
  assert.equal(
    describeForwardStage(forward("OPEN", { paymentStatus: "NOT_STARTED" }), opts).description,
    "Our staff is preparing and weighing your mail. The final price is not set yet."
  );
  assert.equal(
    describeForwardStage(forward("OPEN", { paymentStatus: "READY_FOR_PAYMENT", quotedAmountCents: 201 }), { ...opts, staffCharge: { mode: "staff-charge", maxLabel: "$75.00" } }).description,
    "Your shipment has been prepared. Your authorized payment method will be charged by our staff (up to $75.00 per your authorization). You will be notified."
  );
  assert.match(
    describeForwardStage(forward("OPEN", { paymentStatus: "FAILED", quotedAmountCents: 201 }), opts).description,
    /The last payment attempt was not completed and nothing was charged\./
  );
  assert.equal(
    describeForwardStage(forward("PROCESSING", { paymentStatus: "PAID" }, { paymentBreakdown: { paidCents: 701 } }), opts).description,
    "Paid $7.01. Your center is preparing your shipment."
  );
  assert.equal(describeForwardStage(forward("PROCESSING", { paymentStatus: "PAID" }), opts).title, "Payment successful");
  // Rechazado con autorizacion que lo cubre: el personal reintenta, sin otra solicitud ni otra autorizacion.
  const retry = describeForwardStage(forward("OPEN", { paymentStatus: "FAILED", quotedAmountCents: 201 }), { ...opts, staffCharge: { mode: "staff-charge", maxLabel: "$75.00" } });
  assert.equal(retry.title, "Payment failed");
  assert.equal(
    retry.description,
    "We could not charge your authorized payment method. Please ensure sufficient funds are available or update your payment method. Our staff will retry the payment."
  );
  assert.equal(retry.action, "update-payment");
  const label = describeForwardStage(forward("READY_TO_SHIP", { paymentStatus: "PAID", shipmentStatus: "LABEL_PURCHASED", trackingNumber: "DEMO1" }), opts);
  assert.deepEqual([label.title, label.description], ["Label ready", "Your shipment is ready to be dispatched."]);
  assert.equal(
    describeForwardStage(forward("COMPLETED", { shipmentStatus: "SHIPPED", trackingNumber: "DEMO1234567890" }), opts).description,
    "Forwarded with tracking DEMO1234567890."
  );
  const dispatched = describeForwardStage(forward("COMPLETED", { shipmentStatus: "SHIPPED", trackingNumber: "DEMO1", quotedCarrier: "USPS", quotedService: "Ground Advantage" }), opts);
  assert.deepEqual([dispatched.title, dispatched.description], ["Dispatched", "Forwarded with tracking DEMO1. Carrier: USPS · Ground Advantage."]);
  // The Worx (Stripe, sin centerCharges): como antes.
  assert.equal(describeForwardStage(forward("READY_TO_SHIP", { shipmentStatus: "LABEL_PURCHASED" })).title, "Label purchased");
  assert.match(read("src/app/(client)/mail-items/[id].jsx"), /centerCharges: forwardPaymentMode\(screenCapabilities\) === FORWARD_PAYMENT_ZOHO_HOSTED,/);
});

// ── C. USPS 1583 ────────────────────────────────────────────────────────────

const IN_REVIEW = {
  record: {
    id: "r1",
    status: "SUBMITTED",
    uploadsAllowed: false,
    reviewInProgress: true,
    documents: [{ id: "USPS Form 1583", label: "USPS Form 1583", mimeType: "application/pdf", signedUrl: "https://storage.test/f.pdf?sig=1" }],
  },
  verification: { status: "SUBMITTED", approvedAt: null, uploadsAllowed: false, additionalDocumentsRequired: false, reviewInProgress: true, reviewReason: null },
};

test("1583 en revision (todos los clientes): sin formulario, con los documentos del backend", () => {
  const view = resolveUspsView(IN_REVIEW);
  assert.equal(view.reviewInProgress, true);
  assert.equal(isInReview(view), true);
  assert.equal(canShowUploadForm(view), false);
  const [doc] = submittedDocuments(IN_REVIEW);
  assert.equal(doc.signedUrl, "https://storage.test/f.pdf?sig=1");
  assert.equal(doc.mimeType, "application/pdf");
});

test("409 FORM_1583_UNDER_REVIEW: se recarga el estado, sin error que explicar", () => {
  const calls = [];
  const outcome = handleSubmitError(
    { response: { status: 409, data: { code: "FORM_1583_UNDER_REVIEW" } } },
    { refetch: () => calls.push("refetch"), clearSelection: () => calls.push("clear"), showError: () => calls.push("error") }
  );
  assert.equal(outcome, "under-review");
  assert.deepEqual(calls, ["clear", "refetch"]);
});

test("1583 demo: documentos de muestra y acciones solo si el backend las marca disponibles", () => {
  const response = {
    record: null,
    verification: { status: "NOT_SUBMITTED", uploadsAllowed: true, reviewInProgress: false },
    demo: {
      sampleData: true,
      notice: "Demo account: the documents below are fictitious samples provided by My HDG Mail. No camera or personal files are needed.",
      sampleDocuments: [
        { field: "form1583", label: "USPS Form 1583 (SAMPLE)", documentType: "USPS Form 1583", fileName: "sample-usps-form-1583.pdf", mimeType: "application/pdf", url: "/api/v1/client/app-review-demo/usps-1583/sample/form1583" },
        { field: "evil", label: "x", url: "https://evil.test/x.pdf" },
      ],
      actions: {
        submit: { available: true, method: "POST", path: "/api/v1/client/app-review-demo/usps-1583/submit" },
        simulateApproval: { available: false, method: "POST", path: "/api/v1/client/app-review-demo/usps-1583/approve", label: "Simulate Approval" },
      },
    },
  };
  const demo = uspsDemo(response);
  assert.equal(demo.sampleDocuments.length, 1);
  assert.equal(demo.sampleDocuments[0].path, "/client/app-review-demo/usps-1583/sample/form1583");
  assert.deepEqual(demo.submit, { path: "/client/app-review-demo/usps-1583/submit", label: null });
  assert.equal(demo.simulateApproval, null);
  const approvable = uspsDemo({ demo: { actions: { simulateApproval: { available: true, method: "POST", path: "/api/v1/client/app-review-demo/usps-1583/approve", label: "Simulate Approval" } } } });
  assert.deepEqual(approvable.simulateApproval, { path: "/client/app-review-demo/usps-1583/approve", label: "Simulate Approval" });
  // Cliente real: sin bloque demo.
  assert.equal(uspsDemo(IN_REVIEW), null);

  const screen = read("src/app/(client)/usps-verification.jsx");
  // En demo no se monta el formulario real (ni camara ni archivos).
  assert.match(screen, /const showForm = canShowUploadForm\(view\) && !demo;/);
  assert.match(screen, /demo\.simulateApproval \?/);
});

// ── Billing demo y refresco ─────────────────────────────────────────────────

test("Billing demo: tarjeta ficticia, sin navegador; facturas SAMPLE con PDF por la API", () => {
  const billing = read("src/app/(client)/billing.jsx");
  assert.match(billing, /api\.post\("\/client\/app-review-demo\/billing\/payment-method", \{\}\)/);
  assert.match(billing, /if \(data\?\.demo === true && data\?\.simulated === true\) return;/);
  assert.match(billing, /apiRelativePath\(invoice\.pdfPath, \{ prefix: "\/client\/app-review-demo\/billing\/invoices\/" \}\)/);
  assert.match(billing, /const demo = zoho\?\.demo === true;/);
  // Pagar una factura demo no se ofrece (payInvoices false en demo, payable false del backend).
  assert.match(billing, /payInvoices: false, updateCard: zoho\?\.actions\?\.updateCard === true/);
  const viewer = read("src/components/common/pdf-viewer.jsx");
  assert.ok(viewer.includes('api.get(apiPath, { responseType: "arraybuffer", headers: { Accept: "application/pdf" } })'));
});

test("tras cada accion se refrescan pieza, buzon, avisos, Billing (uso, extracto, pago), capacidades y 1583", () => {
  const keys = REQUEST_RELATED_QUERY_KEYS.map((key) => key[0]);
  for (const key of [
    "client-mail-item",
    "client-mail-items",
    "client-notifications",
    "client-account-alerts",
    "client-billing-usage",
    "client-billing-statements",
    "client-billing-payment",
    "client-capabilities",
    "client-usps-compliance",
    "client-app-review-demo-pickups",
  ]) {
    assert.ok(keys.includes(key), key);
  }
});

// ── Ultimos detalles: modo demo, etiqueta de muestra, PDF con sesion ────────

test("modo demo: la señal es capabilities.demo.active; notice es solo informativo", async () => {
  const { pickDemo, deriveCapabilities } = await import("../src/lib/capabilities.js");
  assert.deepEqual(pickDemo({ active: true }), { active: true, payments: null, labels: null, notice: null });
  assert.equal(pickDemo({ active: false, notice: "x" }), null);
  assert.equal(pickDemo({ notice: "Demo" }), null);
  const caps = deriveCapabilities({ capabilities: { contractVersion: 1, tenant: { slug: "hdg" }, demo: { active: true } }, expectedTenantSlug: "hdg" });
  assert.equal(caps.demo.active, true);
  // Aun con la cuenta demo, cada boton necesita la accion del backend para ese objeto.
  assert.deepEqual(forwardDemoActions({ id: "cm1", type: "FORWARD", appReviewDemo: { actions: {} } }), []);
  assert.equal(scanDemoAction({}), null);
});

test("etiqueta de muestra: la ruta del contrato desde payment-status, solo con la etiqueta comprada", async () => {
  const { demoLabelRequest, demoLabelPathFrom } = await import("../src/lib/app-review-demo.js");
  const labelled = { id: "cmfwd1", type: "FORWARD", createdAt: "2026-12-02T10:00:00Z", appReviewDemo: { actions: {} }, forwardDetails: { shipmentStatus: "LABEL_PURCHASED" } };
  assert.equal(demoLabelRequest([labelled]).id, "cmfwd1");
  // Despachada: el backend ya no da la etiqueta. Cliente real (sin appReviewDemo): nada.
  assert.equal(demoLabelRequest([{ ...labelled, forwardDetails: { shipmentStatus: "SHIPPED" } }]), null);
  assert.equal(demoLabelRequest([{ ...labelled, appReviewDemo: undefined }]), null);
  // payment-status demo (backend appReviewDemoMode.demoPaymentStatus) y respuesta de accion.
  assert.equal(demoLabelPathFrom({ demo: true, demoLabelPath: "/api/v1/client/forwarding/cmfwd1/demo-label" }), "/client/forwarding/cmfwd1/demo-label");
  assert.equal(demoLabelPathFrom({ payment: { demoLabelPath: "/api/v1/client/forwarding/cmfwd1/demo-label" } }), "/client/forwarding/cmfwd1/demo-label");
  for (const bad of [null, "/api/v1/client/forwarding/cmfwd1/payment-status", "https://evil.test/client/forwarding/x/demo-label", "/client/forwarding/../demo-label"]) {
    assert.equal(demoLabelPathFrom({ demoLabelPath: bad }), null, String(bad));
  }
  const card = read("src/components/common/app-review-demo-actions.jsx");
  assert.match(card, /api\.get\(paymentStatusPath\(labelRequest\.id\)\)/);
  assert.match(card, /apiPath: labelPath/);
});

test("PDF con sesion: Bearer por el cliente de la API, nunca en la URL; solo se guarda un PDF de verdad", async () => {
  const { looksLikePdf } = await import("../src/lib/private-files.js");
  assert.equal(looksLikePdf(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])), true);
  assert.equal(looksLikePdf(new TextEncoder().encode('{"error":"Not found"}')), false);
  assert.equal(looksLikePdf(new TextEncoder().encode("<html>")), false);
  assert.equal(looksLikePdf(null), false);
  const viewer = read("src/components/common/pdf-viewer.jsx");
  assert.match(viewer, /if \(!looksLikePdf\(bytes\)\) throw new Error\("NOT_A_PDF"\);/);
  // Temporal .part, se borra si falla; la carpeta se vacia al cambiar de sesion (lib/private-files).
  assert.match(viewer, /if \(partial\.exists\) partial\.delete\(\);/);
  for (const file of ["src/components/common/pdf-viewer.jsx", "src/app/(client)/billing.jsx", "src/app/(client)/usps-verification.jsx", "src/components/common/app-review-demo-actions.jsx"]) {
    assert.doesNotMatch(read(file), /access_?token=|[?&]token=|Bearer \$\{|"Bearer "/i, file);
  }
});
