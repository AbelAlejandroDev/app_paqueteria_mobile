import { useState } from "react";
import { Alert, Pressable, Text, useWindowDimensions, View } from "react-native";
import { router } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Mail, Plus, Scale, ShieldCheck, Truck } from "lucide-react-native";

import { api } from "@/lib/api";
import { formatErrorMessage } from "@/lib/utils";
import { formatMoneyFromCents } from "@/lib/mail-item-detail";
import { US_STATES } from "@/lib/us-states";
import {
  buildShippingOptions,
  describeForwardingOptionsError,
  INSURED_VALUE_MAX_USD,
  INSURED_VALUE_MIN_USD,
  insuranceAvailableFor,
  insuranceUnavailableMessage,
  insuredValueProblem,
  shippingOptionsProblem,
} from "@/lib/forwarding-options";
import {
  addressErrorMessage,
  describeAddressVerification,
  forwardDestinationFields,
  isAddressUsableForForwarding,
  isVerifiedCheck,
  sameAddress,
  serverVerifiesAddresses,
  verifyPayload,
} from "@/lib/address-verification";
import { hasForwardFormChanges, isQuoteRequiredError, isStaffPreparedForward } from "@/lib/forward-form";
import { MAIL_FORWARDING_FEE_LABEL, SHIPPING_AND_HANDLING_LABEL, TOTAL_LABEL } from "@/lib/price-display";
import { consentErrorOutcome, describeConsent, isOfferAccepted, letterChargeExplanation } from "@/lib/auto-charge-consent";
import { useAutoChargeConsent } from "@/lib/use-auto-charge-consent";
import { useCapabilities } from "@/lib/use-capabilities";
import { classifyForwardSubmitError, verifyForwardCreated } from "@/lib/forward-submit";
import { createSingleFlight } from "@/lib/forward-payment";
import AddressVerificationBadge from "@/components/common/address-verification-badge";
import AutoChargeConsentOffer from "@/components/common/auto-charge-consent-offer";
import { readPaymentAction } from "@/lib/payment-action";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { confirmDiscard, Modal, Notice } from "@/components/ui/modal";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * Pedir el reenvio de una o varias cartas, igual que en el portal web
 * (ClientLetterForwardDialog).
 *
 * El cliente no tiene el sobre, asi que no puede saber lo que pesa: no cotiza
 * ni elige transportista. Pide el reenvio y el centro, que lo tiene en la mano,
 * lo pesa y confirma el franqueo.
 *
 * Dos pasos porque son dos decisiones distintas: primero si sigue adelante
 * sabiendo el recargo --lo unico que se conoce de antemano y lo que sorprende si
 * no se dice--, y despues a donde va.
 *
 * El estado vive aqui y se reinicia al abrir porque quien lo usa lo monta con una
 * `key` nueva cada vez: sin efectos que reseteen y sin arrastrar lo de la vez
 * anterior.
 */

const EMPTY_ADDRESS = {
  label: "",
  recipient: "",
  company: "",
  addressLine1: "",
  addressLine2: "",
  city: "",
  state: "",
  zip: "",
  phone: "",
};

// El telefono es obligatorio: va impreso en la etiqueta y el transportista lo exige.
const REQUIRED_FIELDS = ["recipient", "addressLine1", "city", "state", "zip", "phone"];

/** La direccion escrita como se lee en un sobre, no repartida en campos. */
function addressLines(address) {
  if (!address) return [];
  return [
    address.recipient,
    address.company,
    address.addressLine1,
    address.addressLine2,
    [address.city, address.state, address.zip].filter(Boolean).join(", "),
    address.phone,
  ].filter((line) => String(line || "").trim());
}

/** Vacio -> undefined: el backend valida longitudes minimas en lo que llega. */
function optional(value) {
  const trimmed = String(value || "").trim();
  return trimmed || undefined;
}

function Radio({ checked }) {
  return (
    <View
      className={
        checked
          ? "mt-0.5 h-5 w-5 items-center justify-center rounded-full border-2 border-foreground"
          : "mt-0.5 h-5 w-5 items-center justify-center rounded-full border-2 border-slate-300"
      }
    >
      {checked ? <View className="h-2.5 w-2.5 rounded-full bg-foreground" /> : null}
    </View>
  );
}

function CheckBox({ checked }) {
  return (
    <View
      className={
        checked
          ? "h-5 w-5 items-center justify-center rounded border-2 border-foreground bg-foreground"
          : "h-5 w-5 items-center justify-center rounded border-2 border-slate-300 bg-card"
      }
    >
      {checked ? <Check size={14} color="#ffffff" strokeWidth={3} /> : null}
    </View>
  );
}

/** Tarjeta con casilla, como los <label> con checkbox del portal. */
function CheckCard({ checked, onToggle, icon: Icon, label, description, children }) {
  return (
    <View className="rounded-lg border border-border bg-card">
      <Pressable
        onPress={onToggle}
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        className="flex-row items-center gap-3 p-4"
      >
        <CheckBox checked={checked} />
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-2">
            {Icon ? <Icon size={18} color="#0f172a" /> : null}
            <Text className="text-base font-semibold text-foreground">{label}</Text>
          </View>
          {description ? <Text className="mt-0.5 text-xs text-muted-foreground">{description}</Text> : null}
        </View>
      </Pressable>
      {children ? <View className="gap-1.5 px-4 pb-4">{children}</View> : null}
    </View>
  );
}

/**
 * Los dos botones del pie. Lado a lado como en el portal cuando caben; en un
 * telefono de 360 dp, y mas con la letra del sistema agrandada, "Request
 * forward" no cabe en media fila, asi que se apilan con la accion principal
 * arriba.
 */
function SheetActions({ children }) {
  const compact = useWindowDimensions().width < 400;
  const [secondary, primary] = children;

  if (compact) {
    return (
      <View className="gap-2">
        {primary}
        {secondary}
      </View>
    );
  }

  return <View className="flex-row gap-3">{children}</View>;
}

function RequiredLabel({ children }) {
  return (
    <>
      {children}
      <Text className="text-destructive"> *</Text>
    </>
  );
}

export default function LetterForwardSheet({ visible, onClose, mailItems, onCompleted, onQuoteRequired }) {
  const queryClient = useQueryClient();
  // Cartas y sobres grandes: los prepara el centro (lib/forward-form). Un sobre
  // grande va solo; varias piezas juntas son siempre cartas (el backend exige
  // MULTI_FORWARD_LETTERS_ONLY y la seleccion multiple solo deja cartas).
  const items = (mailItems || []).filter((item) => isStaffPreparedForward(item?.type));
  const allLetters = items.length > 0 && items.every((item) => item.type === "LETTER");
  // Seguro adicional: cartas, y sobres grandes solo si el backend lo autoriza
  // (capabilities.forwarding.insurance.parcels; hoy solo la cuenta demo).
  const capabilities = useCapabilities();
  const insuranceCaps = capabilities.forwarding?.insurance || null;
  const insuranceAllowed = allLetters || (items.length === 1 && insuranceAvailableFor(items[0]?.type, insuranceCaps));

  /**
   * Lo que se valida y se manda como shippingOptions: cartas con su formulario
   * (letterForward); un sobre grande por su tipo, sin seguro (lib/forwarding-options).
   */
  function currentOptionsInput() {
    return allLetters
      ? { letterForward: true, trackingRequested, insuranceRequested, insuredValue }
      : insuranceAllowed
        ? { itemType: items[0]?.type || "LARGE_ENVELOPE", trackingRequested, insuranceRequested, insuredValue, insurance: insuranceCaps }
        : { itemType: items[0]?.type || "LARGE_ENVELOPE", trackingRequested, insuranceRequested: false, insuredValue: "" };
  }

  const [step, setStep] = useState("fee");
  const [selectedAddressId, setSelectedAddressId] = useState("");
  const [destinationPhone, setDestinationPhone] = useState("");
  const [addingAddress, setAddingAddress] = useState(false);
  const [draft, setDraft] = useState(EMPTY_ADDRESS);
  const [saveForLater, setSaveForLater] = useState(true);
  const [trackingRequested, setTrackingRequested] = useState(false);
  const [insuranceRequested, setInsuranceRequested] = useState(false);
  const [insuredValue, setInsuredValue] = useState("");
  const [addressCheck, setAddressCheck] = useState(null);
  // Cobro automatico (HDG). Con la autorizacion vigente, una linea con su
  // maximo. Sin ella (o vencida, o de otro centro), la oferta del backend con su
  // texto completo y una casilla OPCIONAL: si el cliente la marca, se guarda
  // (PUT) antes de pedir el reenvio. Sin marcarla, el reenvio se pide igual y el
  // cliente revisara y pagara el total en la app. Se retira en Settings.
  const autoCharge = useAutoChargeConsent({ enabled: visible });
  const consent = autoCharge.consent;
  const consentOffer = autoCharge.enabled && autoCharge.query.isSuccess && consent.canGrant ? consent.offer : null;
  const [acceptedOfferKey, setAcceptedOfferKey] = useState(null);
  const consentChecked = isOfferAccepted(acceptedOfferKey, consentOffer);
  // Lo que paso con el envio si no llego un 201 (lib/forward-submit):
  //   { kind: "error", message, reference }   no se creo; se puede corregir.
  //   { kind: "uncertain" | "checking" }      no se sabe; no se deja pedir otra vez.
  const [submitIssue, setSubmitIssue] = useState(null);
  // La direccion nueva ya guardada en un intento anterior: reintentar no la
  // guarda dos veces.
  const [savedDestination, setSavedDestination] = useState(null);
  // Contra la doble pulsacion: dos toques en el mismo fotograma mandarian dos POST.
  const [submitLock] = useState(createSingleFlight);

  const previewQuery = useQuery({
    queryKey: ["client-forward-immediate-preview"],
    queryFn: async () => (await api.get("/client/forwarding/immediate-preview")).data,
    enabled: visible,
  });

  const preview = previewQuery.data;
  const addresses = preview?.addresses || [];
  // El cargo de reenvio (Mail Forwarding Fee). La gestion interna del franqueo
  // (postageHandlingFeeCents) no se ensena: va dentro de Shipping & Handling,
  // que calcula el centro al pesar el sobre (lib/price-display).
  const feeCents = preview?.immediateForwardFeeCents ?? null;
  // Sin direcciones guardadas no hay nada que elegir: el formulario va abierto.
  const noSavedAddresses = previewQuery.isSuccess && addresses.length === 0;
  const addingNew = addingAddress || noSavedAddresses;

  // La predeterminada viene elegida: es la que usa casi todo el mundo. Se deriva
  // en vez de copiarla al estado, asi no hace falta un efecto que la sincronice.
  const effectiveAddressId = selectedAddressId || preview?.defaultAddressId || addresses[0]?.id || "";
  const selectedAddress = addresses.find((address) => address.id === effectiveAddressId) || null;

  const draftIsComplete = REQUIRED_FIELDS.every((field) => String(draft[field] || "").trim());

  // Sin direccion verificada no sale ningun reenvio: Pitney Bowes rechaza al
  // comprar la etiqueta la que no reconoce, con la solicitud ya creada.
  // El servidor vuelve a verificar al crear el reenvio; esto solo avisa antes.
  const draftVerified = isVerifiedCheck(addressCheck);
  const destinationVerified = addingNew ? draftVerified : isAddressUsableForForwarding(selectedAddress);
  // Guardar una direccion sin telefono es valido; reenviar sin el, no: lo lleva la
  // etiqueta. Se pide aqui y viaja con esta peticion, sin tocar la guardada.
  const selectedNeedsPhone = !addingNew && Boolean(selectedAddress) && !String(selectedAddress.phone || "").trim();

  // Hay algo que perder si la hoja se cierra sin querer (lib/forward-form).
  const dirty =
    step === "details" &&
    hasForwardFormChanges({
      draft,
      emptyDraft: EMPTY_ADDRESS,
      destinationPhone,
      trackingRequested,
      insuranceRequested,
      insuredValue,
      pickedAddress: Boolean(selectedAddressId) || addingAddress,
    });

  const setDraftField = (field) => (value) => {
    // Cambiar la direccion invalida lo que dijo el transportista de la anterior,
    // y la que se guardo en un intento anterior ya no es esta.
    setAddressCheck(null);
    setSavedDestination(null);
    setDraft((current) => ({ ...current, [field]: value }));
  };

  /**
   * Lo que dice el transportista de la direccion escrita. Se pregunta antes
   * porque el rechazo, si no, llega al comprar la etiqueta, con el envio ya
   * pedido.
   */
  const verifyAddress = useMutation({
    mutationFn: async () =>
      (
        await api.post("/client/forwarding-addresses/verify", verifyPayload(draft))
      ).data,
    onSuccess: (data) => setAddressCheck(data),
    onError: (error) => {
      setAddressCheck(null);
      Alert.alert("Could not check the address", addressErrorMessage(error, "The address could not be checked right now."));
    },
  });

  /**
   * Re-verificar una guardada (las anteriores a la verificacion quedaron sin
   * verificar). El resultado lo guarda el servidor: no hay que repetirlo en la
   * siguiente sesion.
   */
  const verifySaved = useMutation({
    mutationFn: async (address) => (await api.post("/client/addresses/" + address.id + "/verify")).data,
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ["client-forward-immediate-preview"] });
      const meta = describeAddressVerification(data?.address?.verification);
      if (meta.status !== "VERIFIED") {
        Alert.alert("Address not verified", meta.message ? meta.hint + " (" + meta.message + ")" : meta.hint);
      }
    },
    onError: (error) => {
      Alert.alert("Could not check the address", addressErrorMessage(error, "The address could not be checked right now."));
    },
  });

  /**
   * La version que propone el transportista. Si se usa, es la que el mismo
   * reconoce, asi que cuenta como verificada.
   */
  const useSuggestedAddress = () => {
    const suggested = addressCheck?.suggested;
    if (!suggested) return;

    setDraft((current) => ({
      ...current,
      recipient: suggested.recipient || current.recipient,
      company: suggested.company || current.company,
      addressLine1: suggested.addressLine1 || current.addressLine1,
      addressLine2: suggested.addressLine2 || "",
      city: suggested.city || current.city,
      state: suggested.state || current.state,
      zip: suggested.zip || current.zip,
    }));
    setAddressCheck({ ...addressCheck, suggested: null });
    setSavedDestination(null);
  };

  const requestForward = useMutation({
    mutationFn: async () => {
      // Autorizacion marcada en este formulario: se guarda antes y solo vale si
      // el backend la confirma. Si no, no se pide el reenvio (el cliente decide).
      if (consentChecked && consentOffer) {
        let granted;
        try {
          granted = describeConsent(await autoCharge.grant.mutateAsync(consentOffer));
        } catch (error) {
          setAcceptedOfferKey(null);
          throw Object.assign(new Error("CONSENT_NOT_SAVED"), { consentMessage: consentErrorOutcome(error).message });
        }
        if (!granted.valid) {
          setAcceptedOfferKey(null);
          throw Object.assign(new Error("CONSENT_NOT_SAVED"), {
            consentMessage: "Your center didn't confirm the authorization. Review the current text and try again, or continue without it.",
          });
        }
      }

      let destination = selectedAddress;

      // Una direccion nueva se guarda antes de usarla, para que la proxima vez
      // este en la lista y no haya que volver a escribirla. El servidor la
      // verifica al guardarla y guarda la version normalizada. Si un intento
      // anterior ya la guardo, se reutiliza.
      if (addingNew) {
        if (saveForLater && savedDestination) {
          destination = savedDestination;
        } else if (saveForLater) {
          const saved = await api.post("/client/addresses", {
            label: optional(draft.label),
            recipient: draft.recipient.trim(),
            company: optional(draft.company),
            addressLine1: draft.addressLine1.trim(),
            addressLine2: optional(draft.addressLine2),
            city: draft.city.trim(),
            state: draft.state,
            zip: draft.zip.trim(),
            phone: optional(draft.phone),
          });
          destination = saved.data?.address;
          if (destination?.id) setSavedDestination(destination);
        } else {
          destination = { ...draft };
        }
      }

      // Las cartas elegidas viajan juntas en un sobre: una sola peticion, un
      // solo envio y una sola etiqueta.
      const response = await api.post("/client/service-requests", {
        mailItemId: items[0].id,
        mailItemIds: items.map((item) => item.id),
        type: "FORWARD",
        // Una guardada viaja por su id: el servidor usa la que tiene verificada.
        ...forwardDestinationFields(destination),
        ...(selectedNeedsPhone ? { phone: destinationPhone.trim() } : {}),
        // Exactamente lo elegido; sin seguro no viaja insuredValueCents.
        shippingOptions: buildShippingOptions(currentOptionsInput()),
      });
      return response.data;
    },
    // 201 { created, checkout }: checkout.paymentAction dice ya quien actua (contrato v2 §5).
    onSuccess: (data) => finishCreated({ message: createdMessage(data) }),
    onError: (error) => {
      // La autorizacion no se guardo: no se pidio nada. Todo lo escrito se conserva.
      if (error?.message === "CONSENT_NOT_SAVED") {
        setSubmitIssue({ kind: "error", message: error.consentMessage, reference: null, title: "Your authorization was not saved" });
        return;
      }
      // Si la direccion se guardo pero la peticion fallo, la lista ya la trae.
      queryClient.invalidateQueries({ queryKey: ["client-forward-immediate-preview"] });

      // Lo que dijo (o no dijo) el servidor (lib/forward-submit).
      const result = classifyForwardSubmitError(error);
      if (result.outcome === "already-requested") {
        // Ya hay un reenvio activo de la pieza: no es un fallo, es lo que el
        // cliente queria. Se ensena su estado, sin ofrecer pedirlo otra vez.
        finishCreated({
          title: "Forward already requested",
          message: result.message
            ? result.message + ". Your center is preparing it."
            : "This mail already has a forwarding request. Your center is preparing it.",
        });
        return;
      }
      if (result.outcome === "uncertain") {
        // Sin respuesta (timeout, sin red) o un 502/503/504: el servidor pudo
        // crearlo. Se comprueba antes de dejar pedirlo otra vez.
        checkIfCreated();
        return;
      }

      // 422/409 de opciones (seguro sin seguimiento, sin servicio compatible...)
      // con su explicacion; los de direccion, como hasta ahora.
      // Un backend que aun exige cotizacion para este tipo (f7c677a: solo cartas
      // sin quote) responde FORWARDING_QUOTE_REQUIRED. No se pierde nada: se
      // ofrece seguir con las tarifas, con la direccion y Tracking ya puestos.
      if (isQuoteRequiredError(error) && onQuoteRequired) {
        Alert.alert(
          "Rates needed for this item",
          "Your center needs you to choose a shipping rate for this item. Your address and options are kept.",
          [
            { text: "Not now", style: "cancel" },
            { text: "Get rates", onPress: () => onQuoteRequired(quotePrefill()) },
          ]
        );
        return;
      }
      // El servidor respondio que no: no se creo. Se dice dentro del formulario,
      // con lo que respondio (HTTP y codigo), y todo lo escrito se conserva.
      const outcome = describeForwardingOptionsError(error, formatErrorMessage(error, "The forward could not be requested."));
      setSubmitIssue({
        kind: "error",
        message: addressErrorMessage(error, outcome.message),
        reference: result.reference,
      });
    },
  });

  /** Creado (201, o ya habia uno activo): se cierra y se ensena su estado. */
  async function finishCreated({ title = "Forwarding requested", message = createdMessage() } = {}) {
    setSubmitIssue(null);
    onClose();
    queryClient.invalidateQueries({ queryKey: ["client-forward-immediate-preview"] });
    queryClient.invalidateQueries({ queryKey: ["client-mail-items"] });
    await onCompleted?.();
    // Despues de cerrar la hoja: en iOS una alerta abierta sobre un Modal que
    // se esta cerrando puede perderse.
    setTimeout(() => Alert.alert(title, message), 350);
  }

  /**
   * Resultado desconocido: se lee la pieza (solo GET). Si ya tiene un reenvio
   * activo, se creo. Si no, se deja pedirlo otra vez. Si tampoco se puede leer,
   * se sigue sin dejar pedirlo y se ofrece volver a comprobar.
   */
  async function checkIfCreated() {
    setSubmitIssue({ kind: "checking" });
    try {
      const { created } = await verifyForwardCreated({
        fetchMailItem: async (id) => (await api.get("/client/mail-items/" + encodeURIComponent(String(id)))).data,
        mailItemIds: items.map((item) => item.id),
      });
      if (created) {
        finishCreated();
        return;
      }
      setSubmitIssue({
        kind: "error",
        message: "We couldn't reach the server and your forward was not created. Your address and options are kept: you can try again.",
        reference: null,
      });
    } catch {
      setSubmitIssue({ kind: "uncertain" });
    }
  }

  /** Lo que pasa ahora, segun la autorizacion que el backend tiene (o acaba de confirmar). */
  function createdMessage(data) {
    const action = readPaymentAction(data?.checkout?.paymentAction);
    const authorized = action?.consent ? action.consent.valid === true : consent.valid || consentChecked;
    return authorized
      ? "Pending preparation. Our staff will weigh and prepare your mail. Once the price is set, your authorized payment method will be charged within your authorization limit. Nothing has been charged now."
      : "Pending preparation. Our staff will weigh and prepare your mail. Once the price is set, you will review and pay the total in the app. Nothing has been charged now.";
  }

  /** Settings → Automatic Forwarding Charges. Cierra la hoja (avisa si hay cambios). */
  const openChargeSettings = () => {
    const go = () => {
      onClose();
      router.push("/settings/forwarding-charges");
    };
    if (dirty) confirmDiscard(go, { title: "Leave this form?", message: "What you entered for this forward will be lost." });
    else go();
  };

  const submit = () =>
    submitLock.run(() => {
      if (submitIssue?.kind === "uncertain" || submitIssue?.kind === "checking") return null;
      setSubmitIssue(null);
      return requestForward.mutateAsync().catch(() => {});
    });

  /**
   * Lo escrito, para el formulario de tarifas si el backend las exige: la
   * direccion (guardada o nueva), el telefono y Tracking. El seguro no pasa: un
   * sobre grande no lo admite.
   */
  function quotePrefill() {
    const destination = addingNew ? draft : selectedAddress || {};
    return {
      recipient: destination.recipient || destination.name || "",
      address1: destination.addressLine1 || "",
      address2: destination.addressLine2 || "",
      city: destination.city || "",
      state: destination.state || "",
      zip: destination.zip || "",
      phone: (selectedNeedsPhone ? destinationPhone : destination.phone) || "",
      trackingRequested,
    };
  }

  // Enviando, comprobando o sin saber si se creo: nada se puede volver a mandar
  // ni cerrar a medias.
  const unresolved = submitIssue?.kind === "uncertain" || submitIssue?.kind === "checking";
  const pending = requestForward.isPending || submitIssue?.kind === "checking";
  // Con seguro, el valor va de $100 a $5,000: la peticion no sale hasta que se
  // corrija (lib/forwarding-options). Seguro sin Tracking es valido (V2).
  const optionsProblem = shippingOptionsProblem(currentOptionsInput());
  const showValueProblem = insuranceRequested && String(insuredValue).trim() !== "" && insuredValueProblem(insuredValue);
  const canSubmit =
    (addingNew ? draftIsComplete : Boolean(selectedAddress) && (!selectedNeedsPhone || destinationPhone.trim())) && destinationVerified && !optionsProblem && !pending;

  if (step === "fee") {
    return (
      <Modal
        visible={visible}
        onClose={onClose}
        title="Forward this mail now?"
        description="Your center weighs and packs the envelope before shipping it."
        footer={
          <SheetActions>
            <Button variant="outline" className="flex-1" onPress={onClose}>
              Not now
            </Button>
            <Button
              className="flex-1"
              loading={previewQuery.isLoading}
              disabled={previewQuery.isError || previewQuery.isLoading}
              onPress={() => setStep("details")}
            >
              Continue
            </Button>
          </SheetActions>
        }
      >
        {previewQuery.isLoading ? <Skeleton className="h-36 w-full" /> : null}

        {previewQuery.isSuccess ? <PendingPriceSummary feeCents={feeCents} /> : null}

        <View className="flex-row items-start gap-3 rounded-xl border border-border bg-muted p-4">
          <Scale size={18} color="#334155" style={{ marginTop: 2 }} />
          <Text className="min-w-0 flex-1 font-brand text-sm leading-5 text-foreground">
            {letterChargeExplanation(autoCharge.enabled && autoCharge.query.isSuccess ? consent : null, {
              authorizationAvailable: autoCharge.enabled && autoCharge.query.isSuccess && consent?.canGrant === true,
            })}
          </Text>
        </View>

        <Text className="font-brand text-sm leading-5 text-muted-foreground">
          If you would rather wait, your mail stays in your mailbox at no extra cost.
        </Text>

        {previewQuery.isError ? (
          <View className="gap-2">
            <Notice tone="rose">{formatErrorMessage(previewQuery.error, "Unable to load forwarding details.")}</Notice>
            <Button variant="outline" size="sm" onPress={() => previewQuery.refetch()}>
              Retry
            </Button>
          </View>
        ) : null}
      </Modal>
    );
  }

  return (
    <Modal
      visible={visible}
      onClose={onClose}
      dirty={dirty}
      busy={pending}
      title="Where should we send it?"
      description={
        items.length === 1
          ? "Your center will weigh, pack and ship this " + (allLetters ? "letter" : "large envelope") + "."
          : "Your center will weigh, pack and ship these " + items.length + " letters."
      }
      footer={
        <SheetActions>
          <Button variant="outline" className="flex-1" disabled={pending || unresolved} onPress={() => setStep("fee")}>
            Back
          </Button>
          <Button className="flex-1" loading={pending} disabled={!canSubmit || unresolved} onPress={submit}>
            Submit Forwarding Request
          </Button>
        </SheetActions>
      }
    >
      <View className="flex-row flex-wrap gap-2">
        {items.map((item) => (
          <View key={item.id} className="flex-row items-center gap-1.5 rounded-full bg-muted px-3 py-1">
            <Mail size={14} color="#334155" />
            <Text className="text-xs font-medium text-slate-700">{item.itemCode || item.id}</Text>
          </View>
        ))}
      </View>

      {/* Las guardadas se quedan siempre a la vista, con la predeterminada
          arriba. "Change Address" ("Set Address" sin guardadas) es una opcion mas: al
          elegirla se abre el formulario debajo, y volver a una guardada es
          tocarla. Antes el formulario sustituia a la lista y, para volver a la
          Default, habia que cerrar la hoja. */}
      <View className="gap-3">
        {previewQuery.isLoading ? <Skeleton className="h-32 w-full" /> : null}

        {addresses.map((address) => {
          const checked = !addingNew && effectiveAddressId === address.id;
          const verifies = serverVerifiesAddresses(address);
          const meta = describeAddressVerification(address.verification);
          const verifyingThis = verifySaved.isPending && verifySaved.variables?.id === address.id;

          return (
            <View
              key={address.id}
              className={
                checked
                  ? "gap-3 rounded-lg border border-foreground bg-card p-4"
                  : "gap-3 rounded-lg border border-border bg-card p-4"
              }
            >
              <Pressable
                onPress={() => {
                  setSelectedAddressId(address.id);
                  setAddingAddress(false);
                }}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                className="flex-row items-start gap-3"
              >
                <Radio checked={checked} />
                <View className="min-w-0 flex-1">
                  {/* Arriba: Default (o su nombre) a la izquierda y el estado de
                      verificacion en la esquina. */}
                  <View className="mb-1 flex-row flex-wrap items-center justify-between gap-2">
                    <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {address.isDefault ? "Default" : address.label || "Saved address"}
                    </Text>
                    {verifies ? <AddressVerificationBadge verification={address.verification} /> : null}
                  </View>
                  {addressLines(address).map((line, index) => (
                    <Text key={index} className="text-sm leading-6 text-foreground">
                      {line}
                    </Text>
                  ))}
                </View>
              </Pressable>

              {/* Check Address tambien para la guardada elegida (validacion del
                  backend: POST /client/addresses/:id/verify). Una sin verificar
                  no se puede elegir como destino, pero se verifica aqui mismo. */}
              {checked && verifies ? (
                <View className="gap-2 border-t border-border pt-3">
                  {verifyingThis ? (
                    <Text className="text-sm leading-5 text-muted-foreground">Validating address…</Text>
                  ) : meta.status === "VERIFIED" ? (
                    <Text className="text-sm font-semibold leading-5 text-emerald-800">Address validated.</Text>
                  ) : (
                    <>
                      <Text
                        className={
                          meta.status === "INVALID"
                            ? "text-sm font-semibold leading-5 text-rose-900"
                            : "text-sm leading-5 text-amber-900"
                        }
                      >
                        {meta.hint}
                        {meta.message ? " (" + meta.message + ")" : ""}
                      </Text>
                      <Text className="text-sm leading-5 text-muted-foreground">
                        Mail can only be forwarded to an address the carrier recognises.
                      </Text>
                    </>
                  )}
                  <Button
                    variant="outline"
                    loading={verifyingThis}
                    disabled={verifySaved.isPending || pending}
                    onPress={() => verifySaved.mutate(address)}
                  >
                    Check Address
                  </Button>
                </View>
              ) : null}
            </View>
          );
        })}

        {selectedNeedsPhone && destinationVerified ? (
          <Field label="Recipient phone">
            <Input value={destinationPhone} onChangeText={setDestinationPhone} keyboardType="phone-pad" autoComplete="tel" />
            <Text className="mt-1 text-xs leading-4 text-muted-foreground">
              This address has no phone number, and the carrier needs one for the label.
            </Text>
          </Field>
        ) : null}

        {noSavedAddresses ? (
          <View className="rounded-lg border border-border bg-muted p-4">
            <Text className="text-sm leading-5 text-muted-foreground">
              You have no saved addresses yet. Set the address you want this mail sent to.
            </Text>
          </View>
        ) : null}

        <View
          className={
            addingNew
              ? "gap-4 rounded-lg border border-foreground bg-card p-4"
              : "gap-4 rounded-lg border border-border bg-card p-4"
          }
        >
          <Pressable
            onPress={() => setAddingAddress(true)}
            disabled={noSavedAddresses}
            accessibilityRole="radio"
            accessibilityState={{ checked: addingNew }}
            className="flex-row items-center gap-3"
          >
            <Radio checked={addingNew} />
            <Plus size={18} color="#0f172a" />
            <Text className="min-w-0 flex-1 text-base font-semibold text-foreground">
              {addressOptionLabel(addresses.length)}
            </Text>
          </Pressable>

          {addingNew ? (
            <View className="gap-3">
              <Field label="Name this address">
                <Input value={draft.label} placeholder="Home, Office" onChangeText={setDraftField("label")} />
              </Field>
              <Field label={<RequiredLabel>Recipient</RequiredLabel>}>
                <Input value={draft.recipient} onChangeText={setDraftField("recipient")} autoComplete="name" />
              </Field>
              <Field label="Company">
                <Input value={draft.company} onChangeText={setDraftField("company")} />
              </Field>
              <Field label={<RequiredLabel>Address line 1</RequiredLabel>}>
                <Input value={draft.addressLine1} onChangeText={setDraftField("addressLine1")} autoComplete="street-address" />
              </Field>
              <Field label="Address line 2">
                <Input value={draft.addressLine2} onChangeText={setDraftField("addressLine2")} />
              </Field>
              <Field label={<RequiredLabel>City</RequiredLabel>}>
                <Input value={draft.city} onChangeText={setDraftField("city")} />
              </Field>
              <Field label={<RequiredLabel>State</RequiredLabel>}>
                <Select
                  value={draft.state}
                  onValueChange={setDraftField("state")}
                  options={US_STATES}
                  placeholder="Select state"
                  title="State"
                />
              </Field>
              <Field label={<RequiredLabel>ZIP</RequiredLabel>}>
                <Input value={draft.zip} onChangeText={setDraftField("zip")} keyboardType="number-pad" maxLength={10} />
              </Field>
              <Field label={<RequiredLabel>Phone</RequiredLabel>}>
                <Input value={draft.phone} onChangeText={setDraftField("phone")} keyboardType="phone-pad" autoComplete="tel" />
                <Text className="text-xs text-muted-foreground">The carrier prints it on the label.</Text>
              </Field>

              <View className="gap-3 rounded-lg border border-border bg-card p-4">
                <Text className="text-sm leading-5 text-muted-foreground">
                  Check the address with the carrier. It is required before requesting the forward.
                </Text>
                <Button
                  variant="outline"
                  loading={verifyAddress.isPending}
                  disabled={!draftIsComplete || verifyAddress.isPending || pending}
                  onPress={() => verifyAddress.mutate()}
                >
                  Check Address
                </Button>

                {verifyAddress.isPending ? (
                  <Text className="text-sm leading-5 text-muted-foreground">Validating address…</Text>
                ) : null}

                {draftVerified ? <Notice tone="emerald">Address validated. The carrier recognises it.</Notice> : null}

                {/* Lo que propone el transportista, si difiere: suele corregir el ZIP
                    o la abreviatura. Usarla evita el rechazo al comprar la etiqueta. */}
                {draftVerified && addressCheck?.suggested && !sameAddress(addressCheck.suggested, draft) ? (
                  <View className="gap-2 rounded-lg border border-sky-200 bg-sky-50 p-4">
                    <Text className="text-sm font-semibold text-sky-900">The carrier suggests</Text>
                    {addressLines(addressCheck.suggested).map((line, index) => (
                      <Text key={index} className="text-sm leading-5 text-sky-900">
                        {line}
                      </Text>
                    ))}
                    <Button variant="outline" size="sm" onPress={useSuggestedAddress}>
                      Use suggested address
                    </Button>
                  </View>
                ) : null}

                {addressCheck && !draftVerified ? (
                  <View className="rounded-lg border border-rose-200 bg-rose-50 p-4">
                    <Text className="text-sm font-semibold leading-5 text-rose-900">
                      {addressCheck.reason || "The carrier does not recognise this address."}
                    </Text>
                    <Text className="mt-1 text-sm leading-5 text-rose-900">
                      Correct it before forwarding: the carrier will refuse to print a label for it and the forward
                      will not go out.
                    </Text>
                  </View>
                ) : null}
              </View>

              <CheckCard
                checked={saveForLater}
                onToggle={() => setSaveForLater((value) => !value)}
                label="Save this address"
                description="Keep it in your profile so you can pick it next time."
              />

            </View>
          ) : null}
        </View>
      </View>

      {/* Las dos empiezan apagadas y solo las cambia el cliente. */}
      <CheckCard
        checked={trackingRequested}
        onToggle={() => setTrackingRequested((value) => !value)}
        icon={Truck}
        label="Add tracking"
        description="Your center will ship it with a service that includes tracking."
      />

      {/* Sobre grande: el seguro adicional no se contrata (regla V2 del backend,
          422 INSURANCE_NOT_AVAILABLE_FOR_PACKAGES). Se ve, pero no se puede pedir. */}
      {insuranceAllowed ? null : (
        <View className="rounded-lg border border-border bg-muted p-4" accessibilityState={{ disabled: true }}>
          <View className="flex-row items-center gap-2">
            <ShieldCheck size={18} color="#64748b" />
            <Text className="text-base font-semibold text-muted-foreground">Add insurance</Text>
          </View>
          <Text className="mt-0.5 text-xs text-muted-foreground">{insuranceUnavailableMessage("LARGE_ENVELOPE")}</Text>
        </View>
      )}

      {insuranceAllowed ? (
      <CheckCard
        checked={insuranceRequested}
        onToggle={() => setInsuranceRequested((value) => !value)}
        icon={ShieldCheck}
        label="Add insurance"
        description="Adds insurance for the declared value. Your center ships it with a service that accepts insurance."
      >
        {insuranceRequested ? (
          <>
            <Field label={<RequiredLabel>Declared value (USD)</RequiredLabel>}>
              <Input
                value={insuredValue}
                onChangeText={setInsuredValue}
                keyboardType="decimal-pad"
                placeholder="100.00"
              />
              <Text className={showValueProblem ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                Between ${INSURED_VALUE_MIN_USD} and ${INSURED_VALUE_MAX_USD.toLocaleString("en-US")}.
              </Text>
            </Field>
          </>
        ) : null}
      </CheckCard>
      ) : null}

      {previewQuery.isSuccess ? <PendingPriceSummary feeCents={feeCents} /> : null}

      {/* Cobro automatico: una linea y el enlace a Settings, donde se acepta,
          se lee entero y se retira. Aqui no se acepta nada. */}
      {consentOffer ? (
        // Opcional: sin marcarla el reenvio se pide igual (pago manual despues).
        <AutoChargeConsentOffer
          offer={consentOffer}
          checked={consentChecked}
          disabled={pending}
          onToggle={() => setAcceptedOfferKey(consentChecked ? null : consentOffer.key)}
          notice="Optional. Authorize it now so our staff can charge the final price when your shipment is ready, or leave it unchecked to review and pay it yourself."
        />
      ) : autoCharge.enabled && autoCharge.query.isSuccess ? (
        <AutoChargeHint consent={consent} disabled={pending} onOpenSettings={openChargeSettings} />
      ) : null}

      {/* Lo que paso con el envio, junto al boton y dentro del formulario. */}
      <SubmitIssue issue={submitIssue} onCheckAgain={checkIfCreated} />
    </Modal>
  );
}

/**
 * Contexto del cobro automatico en una linea (HDG). Con autorizacion valida, su
 * maximo; sin ella, que el cliente aprobara y pagara el total. Y el enlace a
 * Settings. Ni casilla ni texto legal: eso vive en Settings.
 */
function AutoChargeHint({ consent, disabled, onOpenSettings }) {
  const text = consent.valid
    ? "Automatic charges are on, up to " + consent.effectiveMaxLabel + " per shipment."
    : "You'll approve and pay the total once your center prepares it.";
  return (
    <View className="flex-row flex-wrap items-center gap-x-1 px-1">
      <Text className="font-brand text-xs leading-5 text-muted-foreground">{text}</Text>
      <Pressable
        onPress={onOpenSettings}
        disabled={disabled}
        accessibilityRole="link"
        hitSlop={8}
      >
        <Text className="font-brand-semibold text-xs leading-5 text-foreground underline">Automatic charges in Settings</Text>
      </Pressable>
    </View>
  );
}

/**
 * El resultado del envio cuando no es un 201, dentro del formulario:
 *   error      no se creo: el motivo y lo que respondio el servidor (HTTP y codigo).
 *   checking   comprobando si se creo.
 *   uncertain  no se pudo comprobar: no se deja pedirlo otra vez; "Check again".
 */
function SubmitIssue({ issue, onCheckAgain }) {
  if (!issue) return null;
  if (issue.kind === "checking") {
    return <Notice tone="amber">{"We didn't get an answer from the server. Checking whether your forward was created…"}</Notice>;
  }
  if (issue.kind === "uncertain") {
    return (
      <View className="gap-2">
        <Notice tone="amber">
          {"We couldn't confirm whether your forward was created. To avoid a duplicate request, it can't be sent again until we check."}
        </Notice>
        <Button variant="outline" onPress={onCheckAgain}>
          Check again
        </Button>
      </View>
    );
  }
  return (
    <View className="gap-1 rounded-lg border border-rose-200 bg-rose-50 p-3" accessibilityLiveRegion="polite">
      <Text className="font-brand-semibold text-sm leading-5 text-rose-900">{issue.title || "Your forward was not requested"}</Text>
      <Text className="font-brand text-sm leading-5 text-rose-900">{issue.message}</Text>
      {issue.reference ? <Text className="font-brand text-xs leading-4 text-rose-900/70">{issue.reference}</Text> : null}
    </View>
  );
}

/** "Set Address" sin guardadas; con guardadas, la opcion de escribir otra. */
export function addressOptionLabel(savedCount) {
  return Number(savedCount) > 0 ? "Change Address" : "Set Address";
}

/**
 * Lo que se sabe del precio antes de que el centro prepare el envio: el cargo de
 * reenvio, y que Shipping & Handling (y por tanto el total) esta pendiente. Nunca
 * un importe parcial con aspecto de precio final (lib/price-display).
 */
function PendingPriceSummary({ feeCents }) {
  return (
    <View className="gap-2 rounded-xl border border-border bg-card p-4">
      <Text className="font-brand-semibold text-sm text-foreground">Price</Text>
      <View className="flex-row justify-between gap-4">
        <Text className="min-w-0 flex-1 font-brand text-sm text-muted-foreground">{SHIPPING_AND_HANDLING_LABEL}</Text>
        <Text className="font-brand-medium text-sm text-foreground">Calculated by staff</Text>
      </View>
      {feeCents > 0 ? (
        <View className="flex-row justify-between gap-4">
          <Text className="min-w-0 flex-1 font-brand text-sm text-muted-foreground">{MAIL_FORWARDING_FEE_LABEL}</Text>
          <Text className="font-brand-semibold text-sm text-foreground">{formatMoneyFromCents(feeCents)}</Text>
        </View>
      ) : null}
      <View className="flex-row justify-between gap-4 border-t border-border pt-2">
        <Text className="min-w-0 flex-1 font-brand-semibold text-sm text-foreground">{TOTAL_LABEL}</Text>
        <Text className="font-brand-semibold text-sm text-foreground">Pending preparation</Text>
      </View>
    </View>
  );
}
