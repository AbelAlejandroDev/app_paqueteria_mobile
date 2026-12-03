/**
 * Quien actua en el pago de un reenvio y que puede hacer el cliente, tal como
 * lo dice el backend (contrato movil de HDG v2, §B.3-§B.5). Sin React.
 *
 *   paymentAction   { flow, nextActor, step, clientActions, reason, consent, staffWillRetry }
 *   checkout        lo que devuelven quotes/select y POST /client/service-requests
 *   receipt         paymentBreakdown.receipt (solo con PAID)
 *   forwardingFlow  item.forwardingFlow (como se reenvia la pieza y si se puede cotizar)
 *
 * Regla: la app NUNCA deduce quien cobra de paymentStatus ni comparando el
 * total con el maximo autorizado si paymentAction viene. Un boton de pago solo
 * sale si su clientAction es true. Sin paymentAction (backend anterior o The
 * Worx) quien lo usa sigue con lo de antes.
 */

export const FLOWS = Object.freeze(["CLIENT_CHECKOUT", "STAFF_PREPARED"]);
export const ACTORS = Object.freeze(["CLIENT", "STAFF", "NONE"]);
const CLIENT_ACTION_KEYS = ["pay", "retryPayment", "updatePaymentMethod", "authorizeAutoCharge", "reconfirmPrice"];

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
const cents = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
};

/**
 * paymentAction normalizado, o null si no viene o no tiene la forma del
 * contrato (entonces se usa el fallback anterior). Una clave desconocida no da
 * permisos: cada clientAction es true solo si el backend manda `true`.
 */
export function readPaymentAction(value) {
  if (!value || typeof value !== "object") return null;
  const nextActor = text(value.nextActor);
  const step = text(value.step);
  if (!ACTORS.includes(nextActor) || !step) return null;
  const raw = value.clientActions && typeof value.clientActions === "object" ? value.clientActions : {};
  const clientActions = {};
  for (const key of CLIENT_ACTION_KEYS) clientActions[key] = raw[key] === true;
  // Ningun boton si no actua el cliente, diga lo que diga clientActions.
  if (nextActor !== "CLIENT") for (const key of CLIENT_ACTION_KEYS) clientActions[key] = false;
  const consent = value.consent && typeof value.consent === "object" ? value.consent : null;
  return {
    flow: FLOWS.includes(text(value.flow)) ? text(value.flow) : null,
    nextActor,
    step,
    clientActions,
    reason: text(value.reason),
    staffWillRetry: value.staffWillRetry === true,
    consent: consent
      ? {
          valid: consent.valid === true,
          maxAmountCents: cents(consent.maxAmountCents),
          missing: text(consent.missing),
          coversTotal: consent.coversTotal === true ? true : consent.coversTotal === false ? false : null,
        }
      : null,
  };
}

/** Si el cliente puede pagar (o reintentar, o reconfirmar el precio) segun el backend. */
export function clientCanPay(action) {
  return Boolean(action && action.nextActor === "CLIENT" && (action.clientActions.pay || action.clientActions.retryPayment || action.clientActions.reconfirmPrice));
}

/** Si el cobro le toca al centro ahora: ningun boton de pago. */
export function centerActs(action) {
  return Boolean(action && action.nextActor === "STAFF");
}

/** Pasos en los que el cobro esta en curso: solo consultar el estado, nunca otro pago. */
export function paymentProcessing(action) {
  return Boolean(action && action.step === "PAYMENT_PROCESSING");
}

const usd = (value) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(Number(value) / 100);

/** Por que paga el cliente (paymentAction.reason), en sus palabras. */
export function paymentReasonText(action) {
  const max = action?.consent?.maxAmountCents;
  switch (action?.reason) {
    case "CLIENT_CONSENT":
      return "There is no active automatic charge authorization for this shipment. Review and pay it in the app.";
    case "LIMIT_EXCEEDED":
      return "This shipment costs more than your authorized maximum" + (max ? " of " + usd(max) : "") + ". Review and pay it in the app.";
    case "MAX_NOT_CONFIGURED":
      return "Automatic charges aren't available for this shipment. Review and pay it in the app.";
    case "PAYMENT_DECLINED":
    case "PAYMENT_FAILED":
      return "The last payment attempt was not completed and nothing was charged.";
    default:
      return null;
  }
}

/** Texto del rechazo con la autorizacion vigente (lo pidio HDG; el total lo da el backend). */
export const STAFF_RETRY_DECLINED_MESSAGE =
  "We could not charge your authorized payment method. Please ensure sufficient funds are available or update your payment method. Our staff will retry the payment.";

/**
 * Como se pinta el estado de un reenvio con paymentAction (contrato v2 §3.1).
 * `action`: lo que el cliente puede hacer ("pay", "authenticate",
 * "update-payment", null). null si el paso no tiene texto propio.
 */
export function describePaymentActionStage(request) {
  const action = readPaymentAction(request?.paymentAction);
  if (!action) return null;
  const d = request.forwardDetails || {};
  const breakdown = request.paymentBreakdown || {};
  const receipt = breakdown.receipt && typeof breakdown.receipt === "object" ? breakdown.receipt : null;
  const total = cents(breakdown.totalCents);
  const max = action.consent?.maxAmountCents;
  const tracking = text(receipt?.trackingNumber) || text(d.trackingNumber);
  const service = [text(receipt?.carrier) || text(d.carrier) || text(d.quotedCarrier), text(receipt?.service) || text(d.quotedService)].filter(Boolean).join(" · ");

  switch (action.step) {
    case "AWAITING_PREPARATION":
      return {
        key: "staff-preparation",
        title: "Pending preparation",
        description: "Our staff is preparing and weighing your mail. The final price is not set yet.",
        tone: "sky",
        action: null,
      };
    case "AWAITING_STAFF_CHARGE":
      return {
        key: "staff-charge",
        title: "Awaiting center charge",
        description:
          "Your shipment has been prepared. Your authorized payment method will be charged by our staff" +
          (max ? " (up to " + usd(max) + " per your authorization)" : "") +
          ". You will be notified.",
        tone: "sky",
        action: null,
      };
    case "PAYMENT_DECLINED_UPDATE_METHOD":
      return { key: "payment-declined", title: "Payment failed", description: STAFF_RETRY_DECLINED_MESSAGE, tone: "rose", action: "update-payment" };
    case "AWAITING_STAFF_RETRY":
      return {
        key: "staff-retry",
        title: "Awaiting staff retry",
        description: "Your payment method was updated. Our staff will retry the charge. You will be notified.",
        tone: "sky",
        action: null,
      };
    case "PAYMENT_PROCESSING":
      return {
        key: "payment-processing",
        title: "Payment processing",
        description: "We're waiting for the payment confirmation. Nothing new will be charged.",
        tone: "amber",
        action: null,
      };
    case "PAYMENT_REQUIRED":
      return {
        key: "payment-pending",
        title: "Payment pending",
        description: paymentReasonText(action) || (total !== null ? "Your shipment is priced and ready to pay." : "Your shipment is ready to pay."),
        tone: "amber",
        action: clientCanPay(action) ? "pay" : null,
      };
    case "PAYMENT_FAILED":
      return {
        key: "payment-declined",
        title: "Payment failed",
        description: "The last payment attempt was not completed and nothing was charged. Update your payment method or try again.",
        tone: "rose",
        action: clientCanPay(action) ? "pay" : action.clientActions.updatePaymentMethod ? "update-payment" : null,
      };
    case "AUTHENTICATION_REQUIRED":
      return { key: "authorization-required", title: "Pending your authorization", description: "Your bank asked you to confirm this payment.", tone: "amber", action: "authenticate" };
    case "PRICE_RECONFIRMATION_REQUIRED":
      return { key: "price-changed", title: "The price changed", description: "Review the new total before paying.", tone: "amber", action: "pay" };
    case "SELECT_RATE":
      return { key: "select-rate", title: "Choose a shipping rate", tone: "amber", action: null };
    case "LABEL_PENDING":
      return {
        key: "label-in-preparation",
        title: "Payment successful",
        description: (cents(breakdown.paidCents) > 0 ? "Paid " + usd(breakdown.paidCents) + ". " : "") + "We're preparing your shipping label.",
        tone: "emerald",
        action: null,
      };
    case "LABEL_EXCEPTION":
      return { key: "review", title: "Your center is reviewing this shipment", description: "They will update this request. You don't need to pay again.", tone: "amber", action: null };
    case "AWAITING_DISPATCH":
      return { key: "label-purchased", title: "Label ready", description: "Your shipment is ready to be dispatched.", tone: "emerald", action: null };
    case "SHIPPED":
      return {
        key: "shipped",
        title: "Dispatched",
        description: (tracking ? "Forwarded with tracking " + tracking + "." : "Your center has dispatched this shipment.") + (service ? " Carrier: " + service + "." : ""),
        tone: "emerald",
        action: null,
      };
    case "CANCELLED":
      return { key: "closed", title: "Forward cancelled", tone: "rose", action: null };
    case "REFUNDED":
      return { key: "refunded", title: "Payment refunded", tone: "amber", action: null };
    default:
      return null;
  }
}

// ── checkout ──────────────────────────────────────────────────────────────────

/**
 * `checkout` de quotes/select o de POST /client/service-requests (contrato v2
 * §4 y §5), como una solicitud con la forma de item.serviceRequests[] para
 * poder pintarla antes de que llegue la pieza recien leida.
 */
export function requestFromCheckout(data) {
  const checkout = data?.checkout && typeof data.checkout === "object" ? data.checkout : null;
  const id = text(checkout?.serviceRequestId);
  if (!checkout || !id) return null;
  return {
    id,
    type: "FORWARD",
    status: text(checkout.status) || "OPEN",
    forwardDetails: { paymentStatus: text(checkout.paymentStatus), shipmentStatus: text(checkout.shipmentStatus) },
    paymentBreakdown: checkout.paymentBreakdown && typeof checkout.paymentBreakdown === "object" ? checkout.paymentBreakdown : null,
    paymentAction: checkout.paymentAction && typeof checkout.paymentAction === "object" ? checkout.paymentAction : null,
    fromCheckout: true,
  };
}

// ── comprobante ───────────────────────────────────────────────────────────────

const LABEL_STATUS_TEXT = {
  NOT_CREATED: "Being created",
  PENDING_FULFILLMENT: "Being created",
  CREATING: "Being created",
  CREATED: "Purchased",
  LABEL_PURCHASED: "Purchased",
  SHIPPED: "Shipped",
  DELIVERED: "Delivered",
  EXCEPTION: "Under review by your center",
  VOIDED: "Voided",
};

/**
 * Las lineas del comprobante (paymentBreakdown.receipt, solo con PAID). Todo
 * del backend: importe cobrado (paidCents), fecha, factura, servicio, etiqueta
 * y tracking. null sin comprobante.
 * @returns {{ label: string, value: string }[] | null}
 */
export function receiptLines(breakdown, { formatMoney, formatDate } = {}) {
  if (!breakdown || String(breakdown.status || "") !== "PAID") return null;
  const receipt = breakdown.receipt && typeof breakdown.receipt === "object" ? breakdown.receipt : null;
  if (!receipt) return null;
  const lines = [];
  const paid = cents(breakdown.paidCents);
  if (paid !== null && paid > 0 && typeof formatMoney === "function") lines.push({ label: "Amount charged", value: formatMoney(paid) });
  if (text(receipt.paidAt)) lines.push({ label: "Paid on", value: typeof formatDate === "function" ? formatDate(receipt.paidAt) : receipt.paidAt });
  if (text(receipt.invoiceNumber)) lines.push({ label: "Invoice", value: receipt.invoiceNumber + (receipt.simulated === true ? " (demo)" : "") });
  const service = [text(receipt.carrier), text(receipt.service)].filter(Boolean).join(" · ");
  if (service) lines.push({ label: "Service", value: service });
  const labelStatus = text(receipt.labelStatus);
  lines.push({ label: "Label", value: labelStatus ? LABEL_STATUS_TEXT[labelStatus] || labelStatus.replace(/_/g, " ").toLowerCase() : "Being created" });
  lines.push({ label: "Tracking", value: text(receipt.trackingNumber) || "Available once the label is ready" });
  return lines;
}

// ── la pieza ──────────────────────────────────────────────────────────────────

/** item.forwardingFlow normalizado, o null. */
export function readForwardingFlow(item) {
  const flow = item?.forwardingFlow;
  if (!flow || typeof flow !== "object") return null;
  return {
    flow: FLOWS.includes(text(flow.flow)) ? text(flow.flow) : null,
    readyForQuote: flow.readyForQuote === false ? false : flow.readyForQuote === true ? true : null,
    missingFields: Array.isArray(flow.missingFields) ? flow.missingFields.filter((f) => typeof f === "string") : [],
  };
}

/**
 * El paquete aun no se puede cotizar (faltan peso o medidas): el texto del
 * contrato v2 §3.3 con lo que falta. null si se puede (o si el backend no dice).
 */
export function notReadyForQuoteMessage(missingFields) {
  const fields = Array.isArray(missingFields) ? missingFields : [];
  if (!fields.length) return null;
  const parts = [];
  if (fields.includes("weight")) parts.push("weight");
  if (fields.some((f) => ["length", "width", "height", "dimensions"].includes(f))) parts.push("dimensions");
  const known = new Set(["weight", "length", "width", "height", "dimensions"]);
  for (const f of fields) if (!known.has(f)) parts.push(f.replace(/_/g, " "));
  return (
    "This package can't be quoted yet: your center still needs to record its " +
    parts.join(" and ") +
    ". You'll be notified when it's ready to forward."
  );
}

/** 422 MAIL_ITEM_NOT_READY_FOR_QUOTE (o el 409 con forwardingFlow): el mensaje con lo que falta. */
export function notReadyForQuoteError(error) {
  const data = error?.response?.data;
  if (!data) return null;
  if (data.code === "MAIL_ITEM_NOT_READY_FOR_QUOTE") return notReadyForQuoteMessage(data.missingFields || data.forwardingFlow?.missingFields);
  if (data.forwardingFlow?.readyForQuote === false) return notReadyForQuoteMessage(data.forwardingFlow.missingFields);
  return null;
}

/** 409 FORWARDING_CHARGED_BY_CENTER: el centro cobra; no se paga nada. */
export function isChargedByCenterError(error) {
  return error?.response?.status === 409 && error?.response?.data?.code === "FORWARDING_CHARGED_BY_CENTER";
}

export const CHARGED_BY_CENTER_MESSAGE = "Your center will charge this forwarding with your authorization. No payment is needed from you now.";

/**
 * La decision de cobro del centro a partir de paymentAction, con la forma de
 * staffChargeDecision (lib/auto-charge-consent) para quien ya la usa. Sin
 * comparar nada en la app: lo dice el backend.
 */
export function decisionFromPaymentAction(action, breakdown) {
  if (!action) return null;
  const staffSteps = ["AWAITING_PREPARATION", "AWAITING_STAFF_CHARGE", "AWAITING_STAFF_RETRY", "PAYMENT_DECLINED_UPDATE_METHOD"];
  const max = action.consent?.maxAmountCents ?? null;
  const total = cents(breakdown?.totalCents);
  if (centerActs(action) || staffSteps.includes(action.step)) {
    return {
      mode: "staff-charge",
      step: action.step,
      fromBackend: true,
      totalCents: total,
      maxCents: max,
      maxLabel: max ? usd(max) : null,
      charge: { shippingAndHandling: cents(breakdown?.shippingAndHandlingCents), mailForwardingFee: cents(breakdown?.mailForwardingFeeCents), total },
    };
  }
  return { mode: "manual", reason: action.reason || "CLIENT", step: action.step, fromBackend: true, maxLabel: max ? usd(max) : null, totalCents: total };
}

/** Pasos de un paquete (CLIENT_CHECKOUT) que se retoman en Review & Pay. */
export const RESUMABLE_CHECKOUT_STEPS = Object.freeze([
  "PAYMENT_REQUIRED",
  "PAYMENT_PROCESSING",
  "PAYMENT_FAILED",
  "AUTHENTICATION_REQUIRED",
  "PRICE_RECONFIRMATION_REQUIRED",
]);
