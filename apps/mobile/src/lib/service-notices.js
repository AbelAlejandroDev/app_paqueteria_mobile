export const DEFAULT_BASIC_PLAN_SERVICE_NOTICES = {
  scan: {
    title: "Scan service fee",
    message:
      "Your Basic plan does not include complimentary scanning. Scan requests are billed at $5.00 for up to 10 pages, plus {{fee}} for each additional page.",
    confirmLabel: "Continue to scan request",
    extraPageFeeCents: 50,
  },
  forward: {
    title: "Forwarding service fee",
    message:
      "Your Basic plan does not include complimentary forwarding. Postage, shipping, handling, and applicable service fees will be quoted for approval before dispatch.",
    confirmLabel: "Continue to forward request",
  },
};

function normalizeNotice(source, fallback) {
  return {
    title: source?.title || fallback.title,
    message: source?.message || fallback.message,
    confirmLabel: source?.confirmLabel || fallback.confirmLabel,
    ...(Number.isInteger(fallback.extraPageFeeCents)
      ? {
          extraPageFeeCents: Number.isInteger(source?.extraPageFeeCents)
            ? source.extraPageFeeCents
            : fallback.extraPageFeeCents,
        }
      : {}),
  };
}

export function formatServiceNoticeMessage(notice) {
  const feeCents = Number.isInteger(notice?.extraPageFeeCents) ? notice.extraPageFeeCents : 50;
  const formattedFee = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(feeCents / 100);

  return String(notice?.message || "").replaceAll("{{fee}}", formattedFee);
}

export function normalizeBasicPlanServiceNotices(value) {
  return {
    scan: normalizeNotice(value?.scan, DEFAULT_BASIC_PLAN_SERVICE_NOTICES.scan),
    forward: normalizeNotice(value?.forward, DEFAULT_BASIC_PLAN_SERVICE_NOTICES.forward),
  };
}

const plainNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function formatUsd(cents) {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

/**
 * El aviso antes de pedir un escaneo, con lo que dice el backend y nada mas.
 *
 *   notices  GET /client/service-notices: `servicePlan`,
 *            `basicPlanServiceNoticesApply`, `basicPlanServiceNotices` y
 *            `scanBenefit`.
 *   usage    GET /client/billing/usage: `scanBenefit` y `usage.scanRequests`
 *            (la misma fuente que Billing).
 *
 * Reglas (contrato HDG §A.1-A.3):
 *   - Plan, paginas y tarifa SOLO de `scanBenefit` (calculado en un sitio en el
 *     backend). Si falta un campo, esa linea no sale: nunca un texto por defecto.
 *   - El aviso de cargo de Basic (`chargeNotice: true`) solo si el backend dice
 *     que aplica (`basicPlanServiceNoticesApply === true`) y trae su texto. Un
 *     backend anterior no manda el campo: entonces aplica a un plan BASIC con su
 *     aviso, como siempre (The Worx).
 *   - Con UMS: "Unlimited scanning".
 *   - Backend anterior sin `scanBenefit`: `entitlements.scan` y `usage.scanPages`
 *     de billing/usage, igual de estrictos.
 *
 * @returns {{ title: string, message: string, confirmLabel: string, details: string[], plan: string|null, chargeNotice: boolean }}
 */
export function scanServiceNotice({ notices = null, usage = null } = {}) {
  const benefit = pickScanBenefit(notices?.scanBenefit) || pickScanBenefit(usage?.scanBenefit);
  const plan = String(benefit?.planCode || usage?.plan?.code || notices?.servicePlan || "").toUpperCase() || null;

  const apply = notices?.basicPlanServiceNoticesApply;
  const basicApplies =
    Boolean(notices?.basicPlanServiceNotices?.scan) && (apply === true || (apply === undefined && plan === "BASIC"));
  if (basicApplies) {
    const basic = normalizeBasicPlanServiceNotices(notices.basicPlanServiceNotices).scan;
    return {
      title: basic.title,
      message: formatServiceNoticeMessage(basic),
      confirmLabel: basic.confirmLabel,
      details: [],
      plan,
      chargeNotice: true,
    };
  }

  const inProgress = plainNumber(usage?.usage?.scanRequests?.pendingWithoutPageCount);

  if (benefit) {
    return {
      title: "Request scan",
      message: benefit.description || "",
      confirmLabel: "Request scan",
      details: scanBenefitDetails(benefit, { inProgress }),
      plan,
      chargeNotice: false,
    };
  }

  // Backend anterior (sin scanBenefit): billing/usage.
  const scan = usage?.entitlements?.scan || null;
  const pages = usage?.usage?.scanPages || null;
  if (scan?.unlimited === true) {
    return { title: "Request scan", message: scan.description || "", confirmLabel: "Request scan", details: ["Unlimited scanning"], plan, chargeNotice: false };
  }
  if (scan) {
    const details = [];
    const included = plainNumber(scan.includedPagesPerCycle) ?? plainNumber(pages?.includedPerCycle);
    if (included !== null) details.push("Pages included this cycle: " + included);
    const used = plainNumber(pages?.used);
    if (used !== null) details.push("Pages used: " + used);
    const pending = plainNumber(pages?.pendingInCycle);
    if (pending) details.push("Pages in progress: " + pending);
    const remaining = plainNumber(pages?.remainingInCycle);
    if (remaining !== null) details.push("Pages remaining: " + remaining);
    const extra = plainNumber(scan.extraPageFeeCents);
    if (extra) details.push("Each extra page: " + formatUsd(extra));
    return { title: "Request scan", message: scan.description || "", confirmLabel: "Request scan", details, plan, chargeNotice: false };
  }

  // Sin datos (todavia cargando o sin respuesta): sin importes.
  return { title: "Request scan", message: "Your center will open and scan this item.", confirmLabel: "Request scan", details: [], plan, chargeNotice: false };
}

/** `scanBenefit` (contrato HDG §A.1), o null si no llega. */
export function pickScanBenefit(value) {
  if (!value || typeof value !== "object") return null;
  return {
    planCode: typeof value.planCode === "string" ? value.planCode : null,
    planName: typeof value.planName === "string" ? value.planName : null,
    unlimited: value.unlimited === true,
    umsActive: value.umsActive === true,
    includedPagesPerCycle: plainNumber(value.includedPagesPerCycle),
    usedPagesInCycle: plainNumber(value.usedPagesInCycle),
    remainingPagesInCycle: plainNumber(value.remainingPagesInCycle),
    extraPageFeeCents: plainNumber(value.extraPageFeeCents),
    basicScanFeeCents: plainNumber(value.basicScanFeeCents),
    basicIncludedPages: plainNumber(value.basicIncludedPages),
    label: typeof value.label === "string" && value.label.trim() ? value.label.trim() : null,
    description: typeof value.description === "string" && value.description.trim() ? value.description.trim() : null,
    cycle: value.cycle && typeof value.cycle === "object" ? value.cycle : null,
  };
}

/**
 * Las lineas del beneficio de escaneo, solo con los campos que llegan. Las
 * comparten el aviso del escaneo y Billing.
 */
export function scanBenefitDetails(benefit, { inProgress = null } = {}) {
  if (!benefit) return [];
  if (benefit.unlimited) return [benefit.label || "Unlimited scanning"];
  const details = [];
  if (benefit.basicScanFeeCents !== null && benefit.basicIncludedPages !== null) {
    details.push("Scan fee: " + formatUsd(benefit.basicScanFeeCents) + " for up to " + benefit.basicIncludedPages + " pages");
  }
  if (benefit.includedPagesPerCycle !== null) details.push("Pages included this cycle: " + benefit.includedPagesPerCycle);
  if (benefit.usedPagesInCycle !== null) details.push("Pages used: " + benefit.usedPagesInCycle);
  if (benefit.remainingPagesInCycle !== null) details.push("Pages remaining: " + benefit.remainingPagesInCycle);
  if (inProgress) {
    details.push((inProgress === 1 ? "1 scan" : inProgress + " scans") + " in progress (pages are counted once scanned)");
  }
  if (benefit.extraPageFeeCents) details.push("Each extra page: " + formatUsd(benefit.extraPageFeeCents));
  return details;
}
