/**
 * Acciones de la cuenta demo de App Review (contrato CONTRATO-MOVIL-HDG.md).
 * Sin React, para probarlo.
 *
 * La app NUNCA decide quien es demo: ni por correo, ni por buzon, ni por una
 * variable propia. Un boton demo sale solo si el backend lo marca disponible
 * para ESE objeto:
 *   - escaneo:  availableActions.demo.simulateScanCompletion (detalle de pieza)
 *   - reenvio:  serviceRequests[].appReviewDemo.actions
 *   - 1583:     demo.actions de GET /client/usps-compliance
 *   - recogida: GET /client/app-review-demo/pickups (solo si capabilities.demo)
 * Cada accion es un POST al backend, que hace la simulacion y devuelve el
 * estado real; la app solo vuelve a pedir los datos. Ningun estado se pinta a
 * mano. Para cualquier otra cuenta esas rutas dan 404.
 */

export const DEMO_PATH_PREFIX = "/client/app-review-demo/";
export const DEMO_PICKUPS_PATH = "/client/app-review-demo/pickups";
export const DEMO_PICKUPS_QUERY_KEY = "client-app-review-demo-pickups";

/**
 * Una ruta que el backend da en una respuesta, en la forma que espera el
 * cliente de la API (relativa a /api/v1). El backend la da a veces desde el
 * host ("/api/v1/client/...") y a veces desde la base ("/client/...").
 *
 * Solo se aceptan rutas de la propia API de cliente: nada con esquema, host,
 * "..", barras invertidas ni consulta. `prefix` limita aun mas (las acciones
 * demo tienen que estar bajo /client/app-review-demo/).
 * @returns {string|null}
 */
export function apiRelativePath(path, { prefix = "/client/" } = {}) {
  if (typeof path !== "string") return null;
  let value = path.trim();
  if (!value.startsWith("/")) return null;
  if (value.startsWith("/api/v1/")) value = value.slice("/api/v1".length);
  if (!value.startsWith(prefix)) return null;
  if (/[\\?#\s]|\/\/|\.\.|:/.test(value)) return null;
  return value;
}

/** Un id de backend que se puede poner en una ruta (cuid, uuid...). */
export function safePathId(value) {
  const id = value === null || value === undefined ? "" : String(value);
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
}

// ── Escaneo ─────────────────────────────────────────────────────────────────

/**
 * "Simulate Scan Completion" de una pieza, o null.
 * @returns {{ serviceRequestId: string, path: string } | null}
 */
export function scanDemoAction(availableActions) {
  const action = availableActions?.demo?.simulateScanCompletion;
  if (!action || typeof action !== "object") return null;
  const path = apiRelativePath(action.endpoint, { prefix: DEMO_PATH_PREFIX });
  const serviceRequestId = safePathId(action.serviceRequestId);
  if (!path || !serviceRequestId || !path.endsWith("/complete-scan")) return null;
  return { serviceRequestId, path };
}

/** Lo que dice la app cuando el backend completa el escaneo demo. */
export function scanDemoResultMessage(data) {
  if (data?.alreadyCompleted) return "This scan was already completed.";
  const scan = data?.scan || {};
  const pages = Number(scan.pageCount);
  const parts = ["The sample scan is ready on this item."];
  if (Number.isFinite(pages) && pages > 0) parts.push(pages === 1 ? "1 page." : pages + " pages.");
  if (scan.charge === "SIMULATED" && Number(scan.amountCents) > 0) {
    parts.push("Extra pages were billed as a demo invoice (no real charge).");
  }
  return parts.join(" ");
}

// ── Reenvio ─────────────────────────────────────────────────────────────────

/**
 * Las acciones demo de una solicitud de reenvio, en el orden del recorrido.
 * Rutas del contrato §B.5; se construyen con el id de la solicitud.
 */
const FORWARD_ACTIONS = [
  {
    key: "simulateCenterCharge",
    route: "simulate-center-charge",
    variants: [
      { id: "charge-approved", label: "Simulate Successful Charge", body: { outcome: "APPROVED" } },
      { id: "charge-declined", label: "Simulate Failed Charge", body: { outcome: "DECLINED" } },
    ],
  },
  { key: "simulatePaymentMethodUpdate", route: "simulate-payment-method-update", variants: [{ id: "update-card", label: "Update Demo Payment Method", body: {} }] },
  { key: "simulateStaffRetry", route: "simulate-staff-retry", variants: [{ id: "staff-retry", label: "Simulate Staff Retry", body: {} }] },
  { key: "simulateDispatch", route: "simulate-dispatch", variants: [{ id: "dispatch", label: "Simulate Dispatch Confirmation", body: {} }] },
];

/**
 * Botones demo de una solicitud de reenvio: solo los que el backend pone a
 * `true` en `appReviewDemo.actions` de ESA solicitud.
 * @returns {{ id: string, key: string, label: string, path: string, body: object }[]}
 */
export function forwardDemoActions(request) {
  const actions = request?.appReviewDemo?.actions;
  const id = safePathId(request?.id);
  if (!actions || typeof actions !== "object" || !id || request?.type !== "FORWARD") return [];
  const out = [];
  for (const action of FORWARD_ACTIONS) {
    if (actions[action.key] !== true) continue;
    for (const variant of action.variants) {
      out.push({
        id: variant.id,
        key: action.key,
        label: variant.label,
        path: DEMO_PATH_PREFIX + "forwarding/" + id + "/" + action.route,
        body: variant.body,
      });
    }
  }
  return out;
}

/** Acciones demo que simulan un paso del PERSONAL (no una aprobacion del cliente). */
export const STAFF_SIMULATION_KEYS = Object.freeze(["simulateCenterCharge", "simulatePaymentMethodUpdate", "simulateStaffRetry", "simulateDispatch"]);

/** El texto tras una accion demo de reenvio, con lo que devolvio el backend. */
export function forwardDemoResultMessage(actionKey, data) {
  if (actionKey === "simulateDispatch") {
    if (data?.alreadyDispatched) return "This shipment was already dispatched.";
    return data?.trackingNumber ? "Forwarded with tracking " + data.trackingNumber + "." : "Your shipment was dispatched.";
  }
  if (actionKey === "simulatePaymentMethodUpdate") return "The demo payment method was updated. Our staff can now retry the charge.";
  const status = data?.paymentStatus || data?.payment?.paymentStatus;
  if (status === "PAID") return data?.alreadyPaid ? "This shipment was already paid." : "The charge was approved. Your label is ready.";
  if (status === "FAILED") return "The staff charge was declined and nothing was charged. Update the demo payment method so our staff can retry.";
  return "Done.";
}

// ── Recogida ────────────────────────────────────────────────────────────────

/**
 * "Simulate Pickup Confirmation" para una pieza, de GET
 * /client/app-review-demo/pickups: la recogida que incluye esa pieza y cuya
 * accion el backend marca disponible.
 * @returns {{ serviceRequestId: string, path: string, label: string } | null}
 */
export function pickupDemoActionFor(response, mailItemId) {
  const pickups = Array.isArray(response?.pickups) ? response.pickups : [];
  const id = String(mailItemId ?? "");
  if (!id) return null;
  for (const pickup of pickups) {
    const ids = Array.isArray(pickup?.mailItemIds) ? pickup.mailItemIds.map(String) : [];
    if (!ids.includes(id)) continue;
    const action = pickup.action;
    if (!action || action.available !== true || String(action.method || "POST").toUpperCase() !== "POST") continue;
    const path = apiRelativePath(action.path, { prefix: DEMO_PATH_PREFIX });
    const serviceRequestId = safePathId(pickup.serviceRequestId);
    if (!path || !serviceRequestId || !path.endsWith("/confirm")) continue;
    return { serviceRequestId, path, label: typeof action.label === "string" && action.label.trim() ? action.label.trim() : "Simulate Pickup Confirmation" };
  }
  return null;
}

// ── USPS Form 1583 ──────────────────────────────────────────────────────────

function demoAction(action, suffix) {
  if (!action || typeof action !== "object" || action.available !== true) return null;
  if (String(action.method || "POST").toUpperCase() !== "POST") return null;
  const path = apiRelativePath(action.path, { prefix: DEMO_PATH_PREFIX });
  if (!path || !path.endsWith(suffix)) return null;
  return { path, label: typeof action.label === "string" && action.label.trim() ? action.label.trim() : null };
}

/**
 * El bloque `demo` de GET /client/usps-compliance, o null (cualquier cuenta
 * que no sea demo no lo recibe).
 */
export function uspsDemo(response) {
  const demo = response?.demo;
  if (!demo || typeof demo !== "object") return null;
  const documents = (Array.isArray(demo.sampleDocuments) ? demo.sampleDocuments : [])
    .map((doc) => {
      const url = apiRelativePath(doc?.url, { prefix: DEMO_PATH_PREFIX });
      if (!url) return null;
      return {
        field: String(doc.field || ""),
        label: String(doc.label || "Sample document"),
        documentType: doc.documentType ? String(doc.documentType) : null,
        fileName: doc.fileName ? String(doc.fileName) : null,
        mimeType: doc.mimeType ? String(doc.mimeType) : "application/pdf",
        path: url,
      };
    })
    .filter(Boolean);
  const actions = demo.actions || {};
  return {
    sampleData: demo.sampleData === true,
    notice: typeof demo.notice === "string" && demo.notice.trim() ? demo.notice.trim() : null,
    sampleDocuments: documents,
    submit: demoAction(actions.submit, "/submit"),
    simulateApproval: demoAction(actions.simulateApproval, "/approve"),
  };
}

// ── Errores ─────────────────────────────────────────────────────────────────

const DEMO_ERRORS = {
  APP_REVIEW_DEMO_ACTION_NOT_AVAILABLE: "This step is not available right now. Pull down to refresh.",
  FORWARDING_AUTO_CHARGE_NOT_AUTHORIZED: "The authorization doesn't cover this total, so it has to be paid in the app.",
  FORWARD_ALREADY_DISPATCHED: "This shipment was already dispatched.",
  SCAN_NOT_COMPLETABLE: "This scan request is no longer open. Pull down to refresh.",
  STORAGE_UNAVAILABLE: "Nothing was changed. Please try again in a moment.",
  PICKUP_NOT_READY: "This pickup is not ready yet. Pull down to refresh.",
  MAIL_ITEM_NOT_AVAILABLE: "This item is no longer available for pickup. Pull down to refresh.",
  FORM_1583_NOT_SUBMITTED: "Submit the sample documents first.",
  FORM_1583_ALREADY_APPROVED: "This form is already approved.",
};

/** Mensaje de un fallo de accion demo (los 404 dicen que ya no esta disponible). */
export function demoActionErrorMessage(error) {
  if (!error?.response) return "We couldn't reach the server. Check your connection and try again.";
  const code = error.response.data?.code;
  if (code && DEMO_ERRORS[code]) return DEMO_ERRORS[code];
  if (error.response.status === 404) return "This action is not available for this account.";
  return "The action could not be completed. Please try again.";
}

// ── Etiqueta de muestra ─────────────────────────────────────────────────────

/**
 * La solicitud de reenvio demo cuya etiqueta de MUESTRA se puede ver: la mas
 * reciente marcada demo por el backend (`appReviewDemo`) con la etiqueta
 * comprada (LABEL_PURCHASED). El backend solo da `demoLabelPath` en ese estado;
 * despachado (SHIPPED) ya no la ofrece, igual que un cliente real no reimprime
 * la etiqueta desde la app.
 */
export function demoLabelRequest(serviceRequests) {
  const list = (Array.isArray(serviceRequests) ? serviceRequests : []).filter(
    (r) =>
      r?.type === "FORWARD" &&
      r.appReviewDemo &&
      typeof r.appReviewDemo === "object" &&
      r.forwardDetails?.shipmentStatus === "LABEL_PURCHASED" &&
      safePathId(r.id)
  );
  return list.reduce((latest, r) => (!latest || Date.parse(r.createdAt || 0) > Date.parse(latest.createdAt || 0) ? r : latest), null);
}

/**
 * `demoLabelPath` de GET /client/forwarding/:id/payment-status (o de la
 * respuesta de una accion demo, en `payment`), como ruta de la API. Solo la
 * forma del contrato: /client/forwarding/<id>/demo-label.
 */
export function demoLabelPathFrom(data) {
  const raw = data?.demoLabelPath ?? data?.payment?.demoLabelPath;
  const path = apiRelativePath(raw, { prefix: "/client/forwarding/" });
  if (!path || !/^\/client\/forwarding\/[A-Za-z0-9_-]{1,64}\/demo-label$/.test(path)) return null;
  return path;
}
