import { useCallback, useState } from "react";
import { Alert, Text, View } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAuth } from "@/context/AuthContext";
import { api } from "@/lib/api";
import { notifyCapabilitiesStale } from "@/lib/capabilities-events";
import { demoNotice, paymentStatusMinPollMs, savedCardAllowed, zohoBillingActions } from "@/lib/capabilities";
import {
  confirmRepricedRatePath,
  createSingleFlight,
  forwardPaymentError,
  isQuoteBlocked,
  paymentRateKey,
  preparePaymentPath,
  QUOTE_INVALID_PAYMENT_MESSAGE,
} from "@/lib/forward-payment";
import { formatMoneyFromCents } from "@/lib/mail-item-detail";
import { sessionScope } from "@/lib/session-scope";
import { BILLING_PAYMENT_QUERY_KEY, billingPaymentQueryOptions } from "@/lib/use-capabilities";
import { usePaymentStatus } from "@/lib/use-payment-status";
import { ZOHO_ADD_PAYMENT_METHOD_PATH, ZOHO_UPDATE_CARD_PATH, zohoBillingErrorMessage, zohoPageUrl } from "@/lib/zoho-billing";
import { interpretPrepareResponse, isPaymentLinkExpired, REVIEW_BODY, SAVED_CARD_BODY } from "@/lib/zoho-forward-payment";
import { checkoutBreakdown, confirmPayLabel, exactChargeConsent, offerSecurePage, savedCardSummary } from "@/lib/forward-checkout";
import { COLLECT_PENDING_REASONS } from "@/lib/auto-charge-consent";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/modal";

function Line({ label, value, strong }) {
  if (value === null || value === undefined) return null;
  return (
    <View className="flex-row items-center justify-between gap-3 py-0.5">
      <Text className={(strong ? "font-brand-semibold text-ink" : "font-brand text-ink/70") + " text-[14px]"}>{label}</Text>
      <Text className={(strong ? "font-brand-bold text-ink" : "font-brand text-ink/80") + " text-[14px]"}>{value}</Text>
    </View>
  );
}

/**
 * Pago de un reenvio con Zoho (lib/zoho-forward-payment; lo comun con Stripe en
 * lib/forward-payment y lib/use-payment-status).
 *
 * Pasos, todos por decision del cliente:
 *   1. "Review & Pay": POST prepare-payment {} (emite la factura en Zoho) y
 *      enseña el desglose. Nada se llama al abrir la pieza. En el checkout del
 *      modal (`checkout`) no hace falta: el desglose ya lo da el backend en la
 *      solicitud (`paymentBreakdown`) y se ensena sin llamar a nada.
 *   2. "Confirm & Pay $X": prepare-payment { useSavedCard: true } (el backend
 *      emite la factura y cobra la tarjeta guardada en la misma llamada), con
 *      el importe exacto, la tarjeta guardada y el consentimiento a la vista.
 *      autoCharge.reason decide que ofrecer si no cobro.
 *   3. "Pay on the secure page": abre paymentUrl (si caduco, otra revision
 *      primero). Al volver, payment-status cada >= 15 s, unas pocas veces, y
 *      "Check again". Solo PAID del backend da el pago por hecho.
 *
 * Un candado (createSingleFlight) impide que una doble pulsacion mande dos POST.
 *
 * Cobro iniciado por el centro (cartas y sobres grandes de HDG; quien la monta
 * decide, para PACKAGE no se pasa nada y todo sigue igual):
 *   - `processing`: PAYMENT_PENDING. Se ensena "Payment processing" y "Check
 *     payment status", y Review payment sigue: el backend pone PAYMENT_PENDING
 *     en cuanto emite la factura (reserveCharge, CREATE), tambien si el cliente
 *     solo reviso o abrio la pagina sin pagar. Revisar otra vez reutiliza la
 *     MISMA factura (REUSE) y Zoho no cobra dos veces una factura; si el centro
 *     tiene un collect vivo, el backend responde sin pagina (collect-pending) o
 *     con 409/503 y entonces si se bloquea.
 *   - `declinedByCenter`: FAILED. Se ofrecen las dos salidas: actualizar la
 *     tarjeta (el centro vuelve a cobrar la misma factura) o pagar en la app.
 *   - prepare-payment con `paymentUrl: null` y COLLECT_IN_PROGRESS /
 *     COLLECT_UNCONFIRMED (kind "collect-pending"): igual que `processing`.
 */
export default function ZohoForwardPaymentCard({
  request,
  capabilities,
  onRefresh,
  processing = false,
  declinedByCenter = false,
  checkout = false,
  quoteCharge = null,
  // false cuando el backend no deja pagar (paymentAction): solo consultar el estado.
  payAllowed = true,
}) {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const scope = sessionScope(user);
  const [lock] = useState(createSingleFlight);

  const [invoice, setInvoice] = useState(null); // interpretPrepareResponse(...) de kind "invoice"
  const [notice, setNotice] = useState(null);
  const [savedCardBlockedUntil, setSavedCardBlockedUntil] = useState(0);
  const [noSavedCard, setNoSavedCard] = useState(false);
  const [declined, setDeclined] = useState(Boolean(declinedByCenter));
  // Un collect del centro en curso o sin confirmar: solo se consulta el estado.
  // Solo lo pone el backend (collect-pending o 409 COLLECT_*), nunca el estado.
  const [collectPending, setCollectPending] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  // 409 de cotizacion invalida: se descarta la factura revisada y no se ofrece
  // pagar hasta que la solicitud traiga otra tarifa (lib/forward-payment).
  const [invalidQuoteKey, setInvalidQuoteKey] = useState(null);
  const quoteBlocked = isQuoteBlocked(invalidQuoteKey, request);

  const zohoActions = zohoBillingActions(capabilities);
  const allowSavedCard = savedCardAllowed(capabilities) && !noSavedCard && nowMs >= savedCardBlockedUntil;

  // Tarjeta guardada (last4) solo en revision: billing/payment lee Zoho.
  const billingQuery = useQuery(billingPaymentQueryOptions(scope, { enabled: Boolean(invoice) || checkout }));
  const card = savedCardSummary(billingQuery.data);
  // Cuenta demo de App Review: lo dice el backend (capacidades o la propia revision).
  const demo = capabilities?.demo?.active === true || invoice?.demo === true || card?.demo === true;
  // billing/payment leido y sin ninguna tarjeta: la tarjeta guardada no se ofrece.
  const noCardOnFile = billingQuery.isSuccess && !card;

  const refreshAfterPayment = useCallback(async () => {
    notifyCapabilitiesStale("payment");
    queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });
    queryClient.invalidateQueries({ queryKey: ["client-payment-alerts"] });
    queryClient.invalidateQueries({ queryKey: ["client-account-alerts"] });
    queryClient.invalidateQueries({ queryKey: ["client-mail-items"] });
    await onRefresh?.();
  }, [onRefresh, queryClient]);

  const status = usePaymentStatus({
    serviceRequestId: request.id,
    minPollMs: paymentStatusMinPollMs(capabilities),
    onResult: ({ reading }) => {
      if (!reading) return;
      if (reading.state === "paid") refreshAfterPayment();
      // La pagina caduco o el pago fallo: la proxima vez, factura/URL nuevas.
      if (reading.state === "link-expired" || reading.state === "failed") setInvoice(null);
      // Solo un FAILED dice que el collect del centro termino sin pago. Una
      // pagina caducada no: payment-status no trae autoCharge.reason, y el
      // collect puede seguir vivo. Con link-expired se sigue bloqueado.
      if (reading.state === "failed") {
        setCollectPending(false);
        setDeclined(true);
      }
    },
  });

  const guarded = (mutation, variables) => lock.run(() => (quoteBlocked ? Promise.resolve() : mutation.mutateAsync(variables).catch(() => {})));
  // Un intento de pago (no abrir la pagina de la tarjeta): con un collect del
  // centro sin resolver no sale, aunque una pulsacion llegue antes del re-render.
  const guardedPayment = (mutation, variables) => (collectPending ? null : guarded(mutation, variables));

  // ── prepare-payment ──
  const handlePrepareError = (error) => {
    const outcome = forwardPaymentError(error);
    if (outcome.kind === "quote-invalid") {
      // Sin reintento: fuera la factura y la tarifa; se recarga la solicitud.
      setInvalidQuoteKey(paymentRateKey(request));
      setInvoice(null);
      setNotice(null);
      onRefresh?.();
      return;
    }
    if (outcome.kind === "paid") {
      setNotice({ tone: "emerald", text: "This shipment is already paid." });
      refreshAfterPayment();
      return;
    }
    if (outcome.kind === "charged-by-center") {
      // 409 FORWARDING_CHARGED_BY_CENTER: no se cobro nada; lo cobra el centro.
      // Se refresca la solicitud y su paymentAction quita los botones de pago.
      setInvoice(null);
      setNotice({ tone: "sky", text: outcome.message });
      queryClient.invalidateQueries({ queryKey: ["client-mail-items"] });
      onRefresh?.();
      return;
    }
    if (outcome.kind === "reprice" && outcome.currentAmount === null) {
      // Sin el importe nuevo no se puede aceptar a ciegas.
      setNotice({ tone: "amber", text: "The shipping price changed. Pull down to refresh, then try again." });
      onRefresh?.();
      return;
    }
    if (outcome.kind === "reprice") {
      Alert.alert(
        "The price changed",
        "The new total is " + formatMoneyFromCents(outcome.currentAmount) + ". Do you accept the new price?",
        [
          { text: "Not now", style: "cancel" },
          { text: "Accept new price", onPress: () => guardedPayment(confirmReprice) },
        ]
      );
      return;
    }
    if (outcome.checkStatus) status.start();
    // Cobro del centro en curso o sin confirmar: fuera los botones de pago
    // hasta saber el resultado. Solo estos dos codigos: el resto (PACKAGE
    // incluido) sigue como estaba.
    if (COLLECT_PENDING_REASONS.includes(error?.response?.data?.code)) setCollectPending(true);
    if (outcome.kind === "unavailable") notifyCapabilitiesStale("payment-unavailable");
    setNotice({ tone: "amber", text: outcome.message });
  };

  // prepare-payment sin pagina porque el centro tiene un collect vivo: no se
  // ofrece otro intento, solo consultar el estado.
  const enterCollectPending = () => {
    setInvoice(null);
    setCollectPending(true);
    setNotice({ tone: "amber", text: "Your center's charge is still being confirmed. Nothing new was charged. Check the status in a moment." });
    status.start();
  };

  const review = useMutation({
    mutationFn: async () => (await api.post(preparePaymentPath(request.id), REVIEW_BODY)).data,
    onSuccess: (data) => {
      const result = interpretPrepareResponse(data);
      if (result.kind === "paid") {
        setNotice({ tone: "emerald", text: "This shipment is already paid." });
        refreshAfterPayment();
        return;
      }
      if (result.kind === "collect-pending") {
        enterCollectPending();
        return;
      }
      if (result.kind !== "invoice") {
        setNotice({ tone: "amber", text: "We couldn't open the secure payment page. Please try again." });
        return;
      }
      setNotice(null);
      status.setReading(null);
      setInvoice(result);
    },
    onError: handlePrepareError,
  });

  const confirmReprice = useMutation({
    mutationFn: async () => (await api.post(confirmRepricedRatePath(request.id))).data,
    // Precio aceptado: se vuelve a revisar con el importe nuevo. Revisar no
    // cobra; pagar sigue necesitando otra pulsacion.
    onSuccess: () => {
      setInvoice(null);
      setNotice({ tone: "emerald", text: "New price confirmed. Review the payment to continue." });
    },
    onError: handlePrepareError,
  });

  const payWithSavedCard = useMutation({
    mutationFn: async () => (await api.post(preparePaymentPath(request.id), SAVED_CARD_BODY)).data,
    onSuccess: (data) => {
      const result = interpretPrepareResponse(data);
      if (result.kind === "paid") {
        setInvoice(null);
        setNotice({ tone: "emerald", text: "Payment received. We're preparing your label." });
        refreshAfterPayment();
        return;
      }
      if (result.kind === "collect-pending") {
        enterCollectPending();
        return;
      }
      if (result.kind === "invoice") setInvoice(result);
      const outcome = result.autoCharge;
      if (outcome?.reason === "NO_SAVED_CARD") setNoSavedCard(true);
      if (outcome?.reason === "DECLINED") {
        setDeclined(true);
        queryClient.invalidateQueries({ queryKey: ["client-mail-items"] });
        // El estado de la tarjeta (declined) lo da billing/payment.
        queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });
      }
      if (outcome?.holdMs) {
        setSavedCardBlockedUntil(Date.now() + outcome.holdMs);
        status.start();
      }
      setNotice({ tone: "amber", text: outcome?.message || "Your saved card was not charged." });
    },
    onError: handlePrepareError,
  });

  const openSecurePage = useMutation({
    mutationFn: async () => {
      let current = invoice;
      // Una pagina caducada (o a punto) se regenera antes: misma factura, URL nueva.
      if (!current || isPaymentLinkExpired(current.expiresAt)) {
        const result = interpretPrepareResponse((await api.post(preparePaymentPath(request.id), REVIEW_BODY)).data);
        if (result.kind === "paid") return { paid: true };
        if (result.kind === "collect-pending") return { collectPending: true };
        if (result.kind !== "invoice") throw new Error("INVALID_PAYMENT_URL");
        current = result;
        setInvoice(result);
      }
      await WebBrowser.openBrowserAsync(current.paymentUrl);
      return { paid: false };
    },
    onSuccess: ({ paid, collectPending: centerCollecting }) => {
      if (centerCollecting) {
        enterCollectPending();
        return;
      }
      if (paid) {
        setNotice({ tone: "emerald", text: "This shipment is already paid." });
        refreshAfterPayment();
        return;
      }
      // De vuelta del navegador: la pagina no confirma nada; se pregunta al backend.
      setNotice(null);
      status.start();
    },
    onError: (error) => {
      if (error?.message === "INVALID_PAYMENT_URL") {
        setNotice({ tone: "amber", text: "We couldn't open the secure payment page. Please try again." });
        return;
      }
      handlePrepareError(error);
    },
  });

  const openZohoPage = useMutation({
    mutationFn: async (path) => {
      const data = (await api.post(path)).data;
      // Cuenta demo: el backend actualiza la tarjeta demo sin pagina (url null).
      if (data?.demo === true && data?.simulated === true) return { demo: true, paymentMethod: data.paymentMethod || null };
      const url = zohoPageUrl(data);
      if (!url) throw new Error("INVALID_PAYMENT_URL");
      await WebBrowser.openBrowserAsync(url);
      return { demo: false };
    },
    onSuccess: (result) => {
      if (result?.demo) {
        const pm = result.paymentMethod;
        setNotice({
          tone: "emerald",
          text: "Demo card updated" + (pm?.last4 ? " (" + (pm.brand ? pm.brand + " " : "") + "ending in " + pm.last4 + ")" : "") + ". Nothing was charged.",
        });
        queryClient.invalidateQueries({ queryKey: ["client-mail-items"] });
        onRefresh?.();
      }
      // La tarjeta pudo cambiar: se relee, y la siguiente revision la usa.
      setNoSavedCard(false);
      setDeclined(false);
      queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });
      notifyCapabilitiesStale("payment-method");
    },
    onError: (error) => Alert.alert("Could not open the page", zohoBillingErrorMessage(error)),
  });

  const busy =
    review.isPending || confirmReprice.isPending || payWithSavedCard.isPending || openSecurePage.isPending || openZohoPage.isPending;

  const checkAgain = () => {
    setNowMs(Date.now());
    const wait = status.checkNow();
    if (wait > 0) setNotice({ tone: "amber", text: "Checking again in " + Math.ceil(wait / 1000) + " seconds." });
  };

  const reading = status.reading;
  // Desglose: paymentBreakdown del backend; si la factura trae otro total, manda la factura.
  const summary = checkoutBreakdown({ request, invoice: invoice?.breakdown || null, quoteCharge, formatMoney: formatMoneyFromCents });
  const payLabel = confirmPayLabel(summary.totalCents, formatMoneyFromCents);
  const consentText = exactChargeConsent(summary.totalCents, formatMoneyFromCents, card?.label || null);
  const canConfirmSavedCard = allowSavedCard && !noCardOnFile && summary.totalCents !== null;
  // La pagina segura queda como alternativa; en demo solo si no hay otra salida.
  const showSecurePage = offerSecurePage({ demo, savedCardAllowed: canConfirmSavedCard });

  if (reading?.state === "paid") {
    return (
      <Notice tone="emerald" className="mt-2">
        {reading.message}
      </Notice>
    );
  }

  const blocked = !payAllowed || quoteBlocked || collectPending || ["review", "cancelled", "refunded"].includes(reading?.state);

  return (
    <View className="mt-2 gap-2">
      {/* Cuenta de App Review: el servidor avisa de que el pago es simulado. */}
      {demoNotice(capabilities) ? <Notice tone="sky">{demoNotice(capabilities)}</Notice> : null}
      {quoteBlocked ? <Notice tone="amber">{QUOTE_INVALID_PAYMENT_MESSAGE}</Notice> : null}
      {notice ? <Notice tone={notice.tone}>{notice.text}</Notice> : null}
      {reading && reading.state !== "pending" ? <Notice tone="amber">{reading.message}</Notice> : null}

      {/* Pago en curso: consultar siempre se puede. Con un collect del centro
          vivo (collectPending) es lo UNICO que se ofrece. */}
      {(collectPending || processing) && !status.waiting && reading?.state !== "pending" ? (
        <View className="gap-2">
          {notice ? null : collectPending ? (
            <Notice tone="amber">{"Payment processing. Your center's charge is being confirmed. Nothing new will be charged."}</Notice>
          ) : (
            <Notice tone="amber">Payment processing. If you already paid, check the status before paying again.</Notice>
          )}
          <Button variant="outline" disabled={busy} onPress={checkAgain}>
            Check payment status
          </Button>
        </View>
      ) : null}

      {blocked ? null : !invoice && !checkout ? (
        <>
          <Button loading={review.isPending || confirmReprice.isPending} disabled={busy || status.waiting} onPress={() => guardedPayment(review)}>
            {declinedByCenter ? "Pay in the app" : "Review & Pay"}
          </Button>
          <Text className="font-brand text-[12px] leading-4 text-ink/60">You will see the exact total before anything is charged.</Text>
          {/* Rechazada en el cobro del centro: la otra salida es cambiar la tarjeta. */}
          {declinedByCenter && declined && zohoActions.updateCard ? (
            <Button variant="outline" disabled={busy} onPress={() => guarded(openZohoPage, ZOHO_UPDATE_CARD_PATH)}>
              Update your card
            </Button>
          ) : null}
        </>
      ) : (
        <View className="gap-2 rounded-lg border border-border bg-background p-3" accessibilityLabel="Review and pay">
          {/* Desglose del backend (lib/forward-checkout): paymentBreakdown, o la
              factura si su total es otro. La gestion interna va dentro de
              Shipping & Handling y nunca se ensena sola. */}
          {summary.rows.map((row) => (
            <Line
              key={row.label}
              label={row.label}
              value={row.text || (row.cents != null ? formatMoneyFromCents(row.cents) : "Pending")}
              strong={row.strong}
            />
          ))}
          <Line label="Invoice" value={invoice?.breakdown?.invoiceNumber || null} />
          {summary.changed ? (
            <Notice tone="amber">The total was updated by your center. This is the amount that will be charged.</Notice>
          ) : null}

          {/* Metodo de pago guardado (GET /client/billing/payment). */}
          {card ? (
            <View className="mt-1 gap-1 rounded-md border border-border bg-card p-2.5">
              <Line label="Payment method" value={card.label} />
              {card.declined ? <Notice tone="rose">This card was declined. Update it before paying.</Notice> : null}
            </View>
          ) : billingQuery.isLoading ? (
            <Text className="font-brand text-[12px] leading-4 text-ink/60">Loading your saved payment method…</Text>
          ) : null}

          {canConfirmSavedCard && consentText ? (
            <Text className="font-brand text-[12px] leading-4 text-ink/70">{consentText}</Text>
          ) : (
            <Text className="font-brand text-[12px] leading-4 text-ink/60">
              By paying you approve this amount. The label is created only after the payment is confirmed.
            </Text>
          )}

          {canConfirmSavedCard ? (
            <Button
              loading={payWithSavedCard.isPending}
              disabled={busy || status.waiting || card?.declined === true}
              onPress={() => guardedPayment(payWithSavedCard)}
              accessibilityLabel={payLabel}
            >
              {payLabel}
            </Button>
          ) : null}
          {showSecurePage ? (
            <Button
              variant={canConfirmSavedCard ? "outline" : "default"}
              loading={openSecurePage.isPending}
              disabled={busy || status.waiting}
              onPress={() => guardedPayment(openSecurePage)}
            >
              {canConfirmSavedCard ? "Pay on the secure page" : payLabel.replace("Confirm & Pay", "Pay") + " on the secure page"}
            </Button>
          ) : null}

          {noSavedCard && zohoActions.addPaymentMethod ? (
            <Button variant="outline" disabled={busy} onPress={() => guarded(openZohoPage, ZOHO_ADD_PAYMENT_METHOD_PATH)}>
              Add a payment method
            </Button>
          ) : null}
          {(declined || card?.declined) && zohoActions.updateCard ? (
            <Button variant="outline" disabled={busy} onPress={() => guarded(openZohoPage, ZOHO_UPDATE_CARD_PATH)}>
              {demo ? "Update demo payment method" : "Update your card"}
            </Button>
          ) : null}
        </View>
      )}

      {status.waiting || reading?.state === "pending" ? (
        <View className="gap-2">
          <Text className="font-brand text-[13px] leading-5 text-ink/70">
            {reading?.message || "We don't have a confirmation yet. It can take a minute."}
          </Text>
          <Button variant="outline" disabled={busy} onPress={checkAgain}>
            Check again
          </Button>
        </View>
      ) : null}
    </View>
  );
}
