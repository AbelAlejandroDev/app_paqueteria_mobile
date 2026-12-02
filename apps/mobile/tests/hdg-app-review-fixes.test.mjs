/**
 * Correcciones de las pruebas manuales de App Review (rama hdg/app-review-fixes).
 *
 * Solo lo que se puede corregir con el contrato actual del backend (fa2fb98):
 *   - aviso de escaneo con el plan, el beneficio y el uso del backend
 *     (GET /client/service-notices y GET /client/billing/usage), sin el
 *     "Basic $5.00 por 10 paginas" de The Worx en HDG;
 *   - texto de cobro de "Forward Letter" segun la autorizacion real;
 *   - las consultas que se refrescan tras una solicitud.
 * Las respuestas simuladas tienen la forma real de esos endpoints.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { scanServiceNotice } from "../src/lib/service-notices.js";
import { describeConsent, letterChargeExplanation } from "../src/lib/auto-charge-consent.js";
import { REQUEST_RELATED_QUERY_KEYS, invalidateRequestRelatedQueries } from "../src/lib/request-cache.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// GET /client/service-notices de HDG: precio de Basic PENDIENTE -> null.
const HDG_NOTICES = { servicePlan: "PREMIUM", basicPlanServiceNotices: null, basicPlanServiceNoticesStatus: "PENDING" };
// GET /client/billing/usage de un Premium de HDG (50 paginas confirmadas, sin precio extra confirmado).
const HDG_PREMIUM_USAGE = {
  plan: { code: "PREMIUM", name: "Premium" },
  entitlements: {
    scan: {
      label: "Open and scan",
      includedPagesPerCycle: 50,
      includedPagesPerScan: null,
      baseScanFeeCents: null,
      extraPageFeeCents: null,
      description: "Your plan includes 50 scanned page(s) per billing cycle.",
    },
  },
  usage: { scanPages: { used: 12, pendingInCycle: 3, includedPerCycle: 50, remainingInCycle: 38 } },
};

test("escaneo HDG Premium: paginas del backend y sin importes inventados", () => {
  const notice = scanServiceNotice({ notices: HDG_NOTICES, usage: HDG_PREMIUM_USAGE });
  assert.equal(notice.plan, "PREMIUM");
  assert.equal(notice.message, "Your plan includes 50 scanned page(s) per billing cycle.");
  assert.deepEqual(notice.details, [
    "Pages included this cycle: 50",
    "Pages used: 12",
    "Pages in progress: 3",
    "Pages remaining: 38",
  ]);
  const all = [notice.title, notice.message, ...notice.details].join(" ");
  assert.doesNotMatch(all, /Basic|\$5\.00|10 pages/);
});

test("escaneo con UMS vigente: ilimitado, con el texto del backend", () => {
  const usage = {
    plan: { code: "PREMIUM" },
    entitlements: { scan: { unlimited: true, description: "Unlimited mail scanning is included while your add-on is active." } },
  };
  const notice = scanServiceNotice({ notices: HDG_NOTICES, usage });
  assert.equal(notice.message, "Unlimited mail scanning is included while your add-on is active.");
  assert.deepEqual(notice.details, ["Unlimited scanning"]);
});

test("escaneo HDG Basic con precio pendiente: aviso sin importes (antes salian los de The Worx)", () => {
  const notice = scanServiceNotice({ notices: { servicePlan: "BASIC", basicPlanServiceNotices: null }, usage: null });
  assert.doesNotMatch(notice.message, /\$|Basic plan/);
  assert.deepEqual(notice.details, []);
});

test("escaneo The Worx Basic: el aviso confirmado por el backend, como siempre", () => {
  const notices = {
    servicePlan: "BASIC",
    basicPlanServiceNotices: {
      scan: {
        title: "Scan service fee",
        message: "Your Basic plan does not include complimentary scanning. Scan requests are billed at $5.00 for up to 10 pages, plus {{fee}} for each additional page.",
        confirmLabel: "Continue to scan request",
        extraPageFeeCents: 50,
      },
    },
  };
  const notice = scanServiceNotice({ notices, usage: { plan: { code: "BASIC" }, entitlements: { scan: {} } } });
  assert.equal(notice.title, "Scan service fee");
  assert.match(notice.message, /\$5\.00 for up to 10 pages, plus \$0\.50/);
  assert.equal(notice.confirmLabel, "Continue to scan request");
});

test("escaneo The Worx Premium: precio por pagina extra solo porque el backend lo da", () => {
  const usage = {
    plan: { code: "PREMIUM" },
    entitlements: { scan: { includedPagesPerCycle: 50, extraPageFeeCents: 50, description: "Premium includes 50 scanned page(s) per billing cycle. Extra pages are billed at $0.50 each." } },
    usage: { scanPages: { used: 0, remainingInCycle: 50 } },
  };
  const notice = scanServiceNotice({ notices: { servicePlan: "PREMIUM" }, usage });
  assert.ok(notice.details.includes("Each extra page: $0.50"));
});

test("el detalle y la hoja de varias piezas usan el aviso del backend y la consulta de Billing", () => {
  for (const file of ["src/app/(client)/mail-items/[id].jsx", "src/components/common/bulk-request-sheet.jsx"]) {
    const source = read(file);
    assert.match(source, /scanServiceNotice\(\{ notices: [^}]+, usage: [^}]+\}\)/, file);
    assert.match(source, /queryKey: \["client-billing-usage"\]/, file);
    assert.doesNotMatch(source, /normalizeBasicPlanServiceNotices/, file);
  }
});

// --- Forward Letter: texto de cobro ------------------------------------------

test("carta con autorizacion vigente: cobro de la tarjeta guardada hasta el maximo, nada ahora", () => {
  const consent = describeConsent({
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
  const text = letterChargeExplanation(consent);
  assert.match(text, /staff weighs and prepares your shipment/);
  assert.match(text, /charge your saved payment method up to \$75\.00/);
  assert.match(text, /Nothing is charged at this time/);
  assert.doesNotMatch(text, /before you pay/);
});

test("carta sin autorizacion (o sin respuesta): el cliente vera y pagara el total", () => {
  for (const consent of [null, describeConsent(null), describeConsent({ available: true, enabled: false, valid: false, missing: "CLIENT_CONSENT" })]) {
    const text = letterChargeExplanation(consent);
    assert.match(text, /Nothing is charged at this time: you will see the complete total before you pay\./);
    assert.doesNotMatch(text, /saved payment method/);
  }
});

test("la hoja de cartas usa el texto segun la autorizacion", () => {
  const source = read("src/components/common/letter-forward-sheet.jsx");
  assert.match(source, /letterChargeExplanation\(/);
  assert.doesNotMatch(source, /The final price is calculated when staff weighs/);
});

// --- Refresco tras una solicitud ----------------------------------------------

test("tras una solicitud se refrescan panel, buzon, avisos y Billing", async () => {
  const keys = REQUEST_RELATED_QUERY_KEYS.map((k) => k[0]);
  for (const key of ["client-mail-items", "client-notifications", "client-account-alerts", "client-billing-usage", "client-billing-statements"]) {
    assert.ok(keys.includes(key), key);
  }
  const seen = [];
  await invalidateRequestRelatedQueries({ invalidateQueries: ({ queryKey }) => seen.push(queryKey[0]) });
  assert.deepEqual(seen, keys);
  await invalidateRequestRelatedQueries(null);
});

test("detalle, hoja de varias piezas y USPS refrescan lo relacionado", () => {
  for (const file of [
    "src/app/(client)/mail-items/[id].jsx",
    "src/components/common/bulk-request-sheet.jsx",
    "src/app/(client)/usps-verification.jsx",
  ]) {
    assert.match(read(file), /invalidateRequestRelatedQueries\(queryClient\)/, file);
  }
});

test("USPS en revision: muestra lo enviado y no el formulario", () => {
  const source = read("src/app/(client)/usps-verification.jsx");
  assert.match(source, /\{inReview \? <SubmittedDocuments documents=\{documents\} onOpenDocument=\{setOpenDocument\} \/> : null\}/);
});
