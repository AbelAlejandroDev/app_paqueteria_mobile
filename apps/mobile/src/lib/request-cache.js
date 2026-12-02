/**
 * Lo que hay que volver a pedir despues de crear o cambiar una solicitud
 * (escaneo, reenvio, recogida, descarte) y despues de cada accion demo de App
 * Review (contrato HDG §0.5). Sin React.
 *
 * Cada pantalla lee su propia consulta: la pieza (`client-mail-item`), el panel
 * y el buzon (`client-mail-items`), los avisos (`client-notifications`,
 * `client-account-alerts`, `client-payment-alerts`), Billing (uso, extracto y
 * pago), las capacidades, el aviso de escaneo, el 1583 y las recogidas demo.
 * Las claves con ambito de sesion ([clave, scope]) se marcan por su prefijo. Antes una solicitud
 * solo recargaba la pieza, y Billing o el panel seguian con los datos de antes
 * hasta cerrar sesion o tirar para recargar. Todo sale del backend: aqui solo
 * se marca como viejo, nunca se escribe un estado a mano.
 */
export const REQUEST_RELATED_QUERY_KEYS = Object.freeze([
  ["client-mail-item"],
  ["client-mail-items"],
  ["client-notifications"],
  ["client-account-alerts"],
  ["client-payment-alerts"],
  ["client-billing-usage"],
  ["client-billing-statements"],
  ["client-billing-payment"],
  ["client-capabilities"],
  ["client-service-notices"],
  ["client-usps-compliance"],
  ["client-app-review-demo-pickups"],
]);

/** Marca como viejas las consultas afectadas por una solicitud. */
export function invalidateRequestRelatedQueries(queryClient) {
  if (!queryClient) return Promise.resolve();
  return Promise.all(REQUEST_RELATED_QUERY_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}
