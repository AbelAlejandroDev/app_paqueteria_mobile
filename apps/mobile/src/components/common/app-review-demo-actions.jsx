import { useRef, useState } from "react";
import { Alert, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api } from "@/lib/api";
import {
  DEMO_PICKUPS_PATH,
  DEMO_PICKUPS_QUERY_KEY,
  demoActionErrorMessage,
  demoLabelPathFrom,
  demoLabelRequest,
  forwardDemoActions,
  forwardDemoResultMessage,
  pickupDemoActionFor,
  scanDemoAction,
  scanDemoResultMessage,
} from "@/lib/app-review-demo";
import { paymentStatusPath } from "@/lib/forward-payment";
import { invalidateRequestRelatedQueries } from "@/lib/request-cache";
import { CardHeading, CardSubheading, DetailCard } from "@/components/common/mail-item-detail-ui";
import { PdfViewer } from "@/components/common/pdf-viewer";
import { Button } from "@/components/ui/button";

/**
 * Los pasos simulados de la cuenta demo de App Review para esta pieza
 * (contrato HDG; lib/app-review-demo).
 *
 * Cada boton sale solo si el backend autoriza esa accion para ESTE objeto:
 *   - escaneo:  availableActions.demo.simulateScanCompletion de la pieza;
 *   - reenvio:  appReviewDemo.actions de cada solicitud de reenvio;
 *   - recogida: GET /client/app-review-demo/pickups, que solo se pide si
 *               /client/capabilities marca la cuenta como demo (para cualquier
 *               otra daria 404).
 * Y la etiqueta de MUESTRA de un reenvio demo con la etiqueta comprada: su ruta
 * (`demoLabelPath`) la da GET /client/forwarding/:id/payment-status, el mismo
 * endpoint del pago, asi que tambien se puede abrir al volver a la pieza. Se ve
 * con el visor de PDF y la sesion (Bearer en la cabecera, nunca en la URL).
 * La simulacion la hace el backend; aqui solo se llama y se vuelve a pedir todo
 * (pieza, buzon, avisos, Billing, capacidades). Nada se pinta a mano.
 */
export default function AppReviewDemoActions({ item, availableActions, serviceRequests, demoActive, notice, onRefresh }) {
  const queryClient = useQueryClient();
  // Contra la doble pulsacion en el mismo fotograma (el backend ademas es idempotente).
  const inFlight = useRef(false);

  const pickupsQuery = useQuery({
    queryKey: [DEMO_PICKUPS_QUERY_KEY],
    queryFn: async () => (await api.get(DEMO_PICKUPS_PATH)).data,
    enabled: Boolean(demoActive),
    retry: false,
  });

  // Etiqueta de muestra: solo en la cuenta demo y para la solicitud que el
  // backend marca demo con la etiqueta comprada.
  const labelRequest = demoActive ? demoLabelRequest(serviceRequests) : null;
  const labelQuery = useQuery({
    queryKey: ["forward-demo-label", labelRequest?.id || null],
    queryFn: async () => (await api.get(paymentStatusPath(labelRequest.id))).data,
    enabled: Boolean(labelRequest),
    retry: false,
  });
  const labelPath = labelRequest ? demoLabelPathFrom(labelQuery.data) : null;
  const [labelOpen, setLabelOpen] = useState(false);

  const run = useMutation({
    mutationFn: async ({ path, body }) => (await api.post(path, body)).data,
    onSuccess: (data, action) => {
      Alert.alert(action.successTitle, action.describe(data));
    },
    onError: (error) => {
      Alert.alert("Could not complete the step", demoActionErrorMessage(error));
    },
    onSettled: async () => {
      inFlight.current = false;
      await invalidateRequestRelatedQueries(queryClient);
      await onRefresh?.();
    },
  });

  const actions = [];

  const scan = scanDemoAction(availableActions);
  if (scan) {
    actions.push({
      id: "scan:" + scan.serviceRequestId,
      label: "Simulate Scan Completion",
      path: scan.path,
      body: undefined,
      successTitle: "Scan completed",
      describe: scanDemoResultMessage,
    });
  }

  let staffSimulation = false;
  for (const request of serviceRequests || []) {
    for (const action of forwardDemoActions(request)) {
      staffSimulation = true;
      actions.push({
        id: "forward:" + request.id + ":" + action.id,
        label: action.label,
        path: action.path,
        body: action.body,
        successTitle: action.key === "simulateDispatch" ? "Shipment dispatched" : "Demo step completed",
        describe: (data) => forwardDemoResultMessage(action.key, data),
      });
    }
  }

  const pickup = demoActive ? pickupDemoActionFor(pickupsQuery.data, item?.id) : null;
  if (pickup) {
    actions.push({
      id: "pickup:" + pickup.serviceRequestId,
      label: pickup.label,
      path: pickup.path,
      body: undefined,
      successTitle: "Pickup confirmed",
      describe: (data) => (data?.alreadyCompleted ? "This pickup was already completed." : "Your mail was marked as picked up."),
    });
  }

  if (!actions.length && !labelPath) return null;

  const press = (action) => {
    if (inFlight.current || run.isPending) return;
    inFlight.current = true;
    run.mutate(action);
  };

  return (
    <DetailCard className="gap-3 border-sky-200 bg-sky-50 p-5" accessibilityLabel="App Review demo steps">
      <View>
        <CardHeading className="text-[16px]">Demo steps</CardHeading>
        <CardSubheading>
          {notice || "Demo account: these steps simulate what your center does. Nothing real is charged, shipped or picked up."}
        </CardSubheading>
      </View>
      {staffSimulation ? (
        // El revisor no aprueba otra vez el cobro: simula lo que haria el personal.
        <CardSubheading>
          Staff simulation: these buttons simulate what our staff does with your forwarding request (charging your authorized payment
          method, retrying it and dispatching). You are not approving a new payment.
        </CardSubheading>
      ) : null}
      {actions.map((action) => (
        <Button
          key={action.id}
          variant="outline"
          loading={run.isPending && run.variables?.id === action.id}
          disabled={run.isPending}
          onPress={() => press(action)}
        >
          {action.label}
        </Button>
      ))}
      {labelPath ? (
        <Button variant="outline" disabled={run.isPending} onPress={() => setLabelOpen(true)}>
          View sample label
        </Button>
      ) : null}
      <PdfViewer
        key={labelPath || "demo-label"}
        media={labelOpen && labelPath ? { id: "demo-label-" + labelRequest.id, apiPath: labelPath, mimeType: "application/pdf" } : null}
        title="Sample label"
        fileName="sample-label.pdf"
        onClose={() => setLabelOpen(false)}
      />
    </DetailCard>
  );
}
