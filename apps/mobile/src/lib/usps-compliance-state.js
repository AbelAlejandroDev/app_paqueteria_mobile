/**
 * Que puede hacer el cliente con su USPS Form 1583, segun el backend.
 *
 * La respuesta de GET /client/usps-compliance trae `verification` con lo que la
 * pantalla necesita decidir: estado, si puede subir, por que se rechazo y cuando
 * se aprobo. La app no recalcula esas reglas; solo las lee.
 *
 * `record` se mira unicamente como respaldo defensivo, por si alguna respuesta
 * llega sin `verification`.
 */

export const FORM_1583_ALREADY_APPROVED = "FORM_1583_ALREADY_APPROVED";
export const FORM_1583_UNDER_REVIEW = "FORM_1583_UNDER_REVIEW";

export function resolveUspsView(response) {
  const verification = response?.verification || null;
  const record = response?.record || null;

  const status = verification?.status || record?.status || "NOT_SUBMITTED";
  const approved = status === "APPROVED";

  // El backend es quien dice si se puede subir. Aun asi, un aprobado nunca
  // permite subir aunque un campo llegue mal: enviar de nuevo reemplaza la
  // documentacion y la devolveria a revision.
  const uploadsAllowed = approved ? false : verification ? verification.uploadsAllowed !== false : true;

  return {
    status,
    approved,
    uploadsAllowed,
    additionalDocumentsRequired: approved
      ? false
      : verification?.additionalDocumentsRequired ?? true,
    // approvedAt es la fecha de aprobacion. reviewedAt queda solo como respaldo
    // por compatibilidad con respuestas antiguas.
    approvedAt: approved ? verification?.approvedAt || record?.approvedAt || record?.reviewedAt || null : null,
    reviewReason: verification?.reviewReason ?? record?.reviewNotes ?? null,
    currentPlan: verification?.currentPlan || null,
    // Campo nuevo (contrato HDG §C.1): el envio esta en revision.
    reviewInProgress: !approved && verification?.reviewInProgress === true,
    welcomeMessage: verification?.welcomeMessage || null,
  };
}

/** Estados en los que el centro tiene los documentos y esta revisandolos. */
export const IN_REVIEW_STATUSES = Object.freeze(["SUBMITTED", "UNDER_REVIEW"]);

export function isInReview(view) {
  return Boolean(view && (view.reviewInProgress === true || IN_REVIEW_STATUSES.includes(view.status)));
}

/**
 * El formulario --y con el, la camara y los selectores de archivo-- solo se
 * monta si se puede subir.
 *
 * En revision tampoco: el backend lo permite (sustituye lo enviado), pero la app
 * no lo ofrece para no invitar a mandar los documentos otra vez mientras el
 * centro los revisa. Se muestra lo enviado. Rechazado o caducado (renovacion):
 * si, porque el backend pide documentos nuevos.
 */
export function canShowUploadForm(view) {
  return Boolean(view && view.uploadsAllowed && !view.approved && !isInReview(view));
}

/**
 * Los documentos que el backend dice que se enviaron (record.documents), con su
 * tipo cuando lo hay. Nunca se reconstruyen en la app.
 * @returns {{ id: string, label: string, fileName: string|null, type: string|null }[]}
 */
export function submittedDocuments(response) {
  const record = response?.record || null;
  const list = Array.isArray(record?.documents) ? record.documents : [];
  const typeFor = (label) =>
    label === "Government photo ID" ? record.photoIdType || null : label === "Address verification ID" ? record.addressIdType || null : null;
  return list
    .filter((doc) => doc && (doc.label || doc.fileName))
    .map((doc) => ({
      id: String(doc.id || doc.label || doc.fileName),
      label: String(doc.label || "Document"),
      fileName: doc.fileName ? String(doc.fileName) : null,
      type: typeFor(doc.label),
      mimeType: doc.mimeType ? String(doc.mimeType) : null,
      signedUrl: typeof doc.signedUrl === "string" && doc.signedUrl.startsWith("https://") ? doc.signedUrl : null,
    }));
}

export function canStartPicker(view) {
  return canShowUploadForm(view);
}

export function isAlreadyApprovedError(error) {
  const data = error?.response?.data || {};
  return data.code === FORM_1583_ALREADY_APPROVED || data.error === FORM_1583_ALREADY_APPROVED;
}

/**
 * Que hacer cuando falla un envio.
 *
 * Si el 1583 se aprobo mientras el cliente preparaba los archivos, no es un
 * error que explicar: se descartan los archivos elegidos, se recarga el estado
 * real y la pantalla pasa sola a aprobado. Cualquier otro fallo se avisa.
 */
export function isUnderReviewError(error) {
  const data = error?.response?.data || {};
  return error?.response?.status === 409 && (data.code === FORM_1583_UNDER_REVIEW || data.error === FORM_1583_UNDER_REVIEW);
}

export function handleSubmitError(error, { refetch, clearSelection, showError }) {
  if (isAlreadyApprovedError(error)) {
    clearSelection?.();
    refetch?.();
    return "approved";
  }
  // 409 FORM_1583_UNDER_REVIEW (contrato HDG §C.1): ya hay un envio en revision.
  // Se vuelve a pedir el estado y la pantalla pasa sola a "en revision".
  if (isUnderReviewError(error)) {
    clearSelection?.();
    refetch?.();
    return "under-review";
  }

  showError?.(error);
  return "error";
}
