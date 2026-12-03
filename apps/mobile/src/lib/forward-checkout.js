/**
 * Checkout del reenvio de un PAQUETE dentro del mismo modal. Sin React, para
 * probarlo.
 *
 * Pasos (todos con datos del backend; la app no calcula importes):
 *   "details"  direccion, telefono, Tracking, Insurance y validacion -> POST /client/forwarding/quotes
 *   "rates"    servicios y precios de la cotizacion -> POST /client/forwarding/quotes/select
 *              (crea la solicitud de reenvio: desde aqui ya no se vuelve atras)
 *   "pay"      Review & Pay: desglose (paymentBreakdown), tarjeta guardada y
 *              "Confirm & Pay $X" -> POST /client/forwarding/:id/prepare-payment
 *   "done"     el backend confirma PAID: etiqueta y tracking cuando lleguen.
 *
 * Las cartas y los sobres grandes NO pasan por aqui: los prepara el centro
 * (lib/forward-form, components/common/letter-forward-sheet).
 */

import { chargeRows, paymentBreakdownRows } from "./price-display.js";
import { readPaymentAction, RESUMABLE_CHECKOUT_STEPS } from "./payment-action.js";

export const CHECKOUT_STEPS = Object.freeze(["details", "rates", "pay", "done"]);

/** Titulo del modal en cada paso. */
export function checkoutTitle(step) {
  switch (step) {
    case "rates":
      return "Select shipping service";
    case "pay":
      return "Review & Pay";
    case "done":
      return "Payment confirmed";
    default:
      return "Shipping details";
  }
}

/**
 * Se puede volver al paso anterior solo antes de crear la solicitud (de
 * "rates" a "details") y sin nada en vuelo. Desde "pay" no: la solicitud ya
 * existe y elegir otra tarifa crearia otra.
 */
export function canGoBack(step, busy = false) {
  return step === "rates" && !busy;
}

/**
 * La solicitud de reenvio que creo POST /client/forwarding/quotes/select.
 * El backend devuelve `serviceRequest.id`; si no llega (respuesta perdida o
 * backend anterior), la mas reciente de la pieza que espera pago.
 */
export function checkoutRequestId(selectResponse, serviceRequests) {
  const fromResponse = selectResponse?.checkout?.serviceRequestId || selectResponse?.serviceRequest?.id || selectResponse?.serviceRequestId;
  if (typeof fromResponse === "string" && fromResponse) return fromResponse;
  const pending = pendingPackageCheckout(serviceRequests);
  return pending?.id || null;
}

const OPEN_STATUSES = ["OPEN", "PROCESSING"];
const RESUMABLE_PAYMENT = ["NOT_STARTED", "READY_FOR_PAYMENT", "PAYMENT_PENDING", "RECONFIRMATION_REQUIRED", "FAILED", "AUTHENTICATION_REQUIRED"];

/**
 * El reenvio de la pieza que se quedo sin pagar (modal cerrado, sin conexion,
 * pago rechazado, autenticacion interrumpida, app cerrada): el que se recupera
 * desde el detalle sin crear otro.
 */
export function pendingPackageCheckout(serviceRequests) {
  const list = (Array.isArray(serviceRequests) ? serviceRequests : []).filter((r) => {
    if (r?.type !== "FORWARD") return false;
    // Contrato v2: el paso del backend manda (paquete pendiente de pago o pagandose).
    const action = readPaymentAction(r?.paymentAction);
    if (action) return action.flow !== "STAFF_PREPARED" && RESUMABLE_CHECKOUT_STEPS.includes(action.step);
    if (!OPEN_STATUSES.includes(r?.status)) return false;
    const payment = r?.forwardDetails?.paymentStatus || "NOT_STARTED";
    return RESUMABLE_PAYMENT.includes(payment) && Number(r?.forwardDetails?.quotedAmountCents || 0) > 0;
  });
  return list.reduce((latest, r) => (!latest || Date.parse(r.createdAt || 0) > Date.parse(latest.createdAt || 0) ? r : latest), null);
}

/** Estado del pago de la solicitud del checkout, SOLO con lo que dice el backend. */
export function checkoutPaymentState(request) {
  const payment = String(request?.forwardDetails?.paymentStatus || request?.paymentBreakdown?.status || "");
  if (payment === "PAID") return "paid";
  if (payment === "FAILED") return "failed";
  if (payment === "AUTHENTICATION_REQUIRED") return "authentication";
  if (payment === "PAYMENT_PENDING") return "processing";
  if (["REFUNDED", "CANCELLED"].includes(payment)) return "closed";
  return "unpaid";
}

const cents = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
};

/**
 * El desglose de Review & Pay.
 *
 * Fuente de verdad: `paymentBreakdown` de la solicitud (contrato HDG §B.3).
 * Si la revision de prepare-payment (lo que la factura va a cobrar) trae otro
 * total, manda la factura y se avisa (`changed`): nunca se paga un importe
 * distinto del que se ve. Sin ninguno de los dos, la cotizacion elegida
 * (tarifa + immediateForwardFeeCents de la misma respuesta del backend).
 *
 * @returns {{ rows: {label:string, cents?:number|null, text?:string, strong?:boolean}[], totalCents: number|null, source: string, changed: boolean }}
 */
export function checkoutBreakdown({ request = null, invoice = null, quoteCharge = null, formatMoney } = {}) {
  const breakdown = request?.paymentBreakdown && typeof request.paymentBreakdown === "object" ? request.paymentBreakdown : null;
  const invoiceTotal = cents(invoice?.total);
  const breakdownTotal = breakdown ? cents(breakdown.totalCents) : null;

  if (breakdown && breakdownTotal !== null && (invoiceTotal === null || invoiceTotal === breakdownTotal)) {
    // Antes de pagar no hay "Paid": paymentBreakdownRows solo lo pone con PAID.
    return { rows: paymentBreakdownRows(breakdown, formatMoney), totalCents: breakdownTotal, source: "paymentBreakdown", changed: false };
  }
  if (invoice && invoiceTotal !== null) {
    return {
      rows: chargeRows(invoice),
      totalCents: invoiceTotal,
      source: "invoice",
      changed: breakdownTotal !== null && breakdownTotal !== invoiceTotal,
    };
  }
  if (quoteCharge && cents(quoteCharge.total) !== null) {
    return { rows: chargeRows(quoteCharge), totalCents: cents(quoteCharge.total), source: "quote", changed: false };
  }
  return { rows: [], totalCents: null, source: "none", changed: false };
}

/** "Confirm & Pay $7.06": el importe del backend o, sin el, sin importe. */
export function confirmPayLabel(totalCents, formatMoney) {
  const value = cents(totalCents);
  return value !== null && value > 0 && typeof formatMoney === "function" ? "Confirm & Pay " + formatMoney(value) : "Confirm & Pay";
}

/** Consentimiento del importe exacto que se va a cobrar. */
export function exactChargeConsent(totalCents, formatMoney, cardLabel) {
  const value = cents(totalCents);
  if (value === null || typeof formatMoney !== "function") return null;
  return (
    "By tapping Confirm & Pay you authorize a one-time charge of " +
    formatMoney(value) +
    (cardLabel ? " to " + cardLabel : " to your saved payment method") +
    " for this shipment. The label is created only after the payment is confirmed."
  );
}

/**
 * La tarjeta guardada de GET /client/billing/payment (paymentMethod o zoho.cards[0]), en
 * palabras del cliente. La de la cuenta demo la marca el backend (`demo`).
 * @returns {{ label: string, declined: boolean, demo: boolean } | null}
 */
export function savedCardSummary(billingPayment) {
  // Contrato v2 §4 paso 3: `paymentMethod`; antes, zoho.cards[0] (la misma tarjeta).
  const direct = billingPayment?.paymentMethod && typeof billingPayment.paymentMethod === "object" ? billingPayment.paymentMethod : null;
  const card = direct || (Array.isArray(billingPayment?.zoho?.cards) ? billingPayment.zoho.cards[0] : null);
  if (!card || typeof card !== "object") return null;
  const last4 = typeof card.last4 === "string" && /^\d{4}$/.test(card.last4) ? card.last4 : null;
  const brand = typeof card.brand === "string" && card.brand.trim() ? card.brand.trim() : "Card";
  const demo = card.demo === true || billingPayment?.zoho?.demo === true;
  return {
    label: (demo ? "DEMO " : "") + brand + (last4 ? " •••• " + last4 : ""),
    declined: String(card.status || "").toLowerCase() === "declined",
    demo,
  };
}

/**
 * Si hay que ofrecer la pagina segura del proveedor. En la cuenta demo no: el
 * pago es simulado y no se abre ningun formulario comercial.
 */
export function offerSecurePage({ demo = false, savedCardAllowed = true } = {}) {
  if (demo && savedCardAllowed) return false;
  return true;
}

const str = (value) => (typeof value === "string" && value.trim() ? value.trim() : "");

/**
 * Las lineas de la direccion de destino: la que guardo el backend en la
 * solicitud (`forwardDetails.destinationAddressSnapshot`, la normalizada de la
 * cotizacion) o, sin ella, la que el cliente envio en este checkout.
 * @returns {string[]}
 */
export function destinationLines(details, form) {
  const snap = details?.destinationAddressSnapshot && typeof details.destinationAddressSnapshot === "object" ? details.destinationAddressSnapshot : null;
  const name = str(snap?.name) || str(details?.destinationName) || str(form?.recipient);
  const line1 = str(snap?.addressLine1) || (snap ? "" : str(form?.address1));
  const line2 = str(snap?.addressLine2) || (snap ? "" : str(form?.address2));
  const city = str(snap?.cityTown) || str(snap?.city) || (snap ? "" : str(form?.city));
  const state = str(snap?.stateProvince) || str(snap?.state) || (snap ? "" : str(form?.state));
  const zip = str(snap?.postalCode) || str(snap?.zip) || (snap ? "" : str(form?.zip));
  const cityLine = [city, [state, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  return [name, line1, line2, cityLine].filter(Boolean);
}
