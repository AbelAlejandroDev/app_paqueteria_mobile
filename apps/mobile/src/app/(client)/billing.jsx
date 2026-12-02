import { useCallback, useMemo, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CalendarClock,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  FileText,
  ScanLine,
  Truck,
  WalletCards,
} from "lucide-react-native";

import { useAuth } from "@/context/AuthContext";
import { api } from "@/lib/api";
import { apiRelativePath } from "@/lib/app-review-demo";
import { invalidateRequestRelatedQueries } from "@/lib/request-cache";
import { pickScanBenefit, scanBenefitDetails } from "@/lib/service-notices";
import { brand } from "@/lib/brand";
import {
  BILLING_PAYMENT_QUERY_KEY,
  BILLING_VIEW_STRIPE,
  BILLING_VIEW_ZOHO,
  billingView,
  zohoBillingActions,
} from "@/lib/capabilities";
import { notifyCapabilitiesStale } from "@/lib/capabilities-events";
import { sessionScope } from "@/lib/session-scope";
import { billingPaymentQueryOptions, useCapabilities } from "@/lib/use-capabilities";
import {
  canPayZohoInvoice,
  sortZohoInvoices,
  ZOHO_ADD_PAYMENT_METHOD_PATH,
  ZOHO_UPDATE_CARD_PATH,
  zohoBillingErrorMessage,
  zohoInvoiceKindLabel,
  zohoInvoicePayPath,
  zohoInvoiceStatus,
  zohoPageUrl,
} from "@/lib/zoho-billing";
import {
  formatCycle,
  formatDateOnly,
  formatMoneyCents,
  getStatusColor,
  getUsagePercent,
  hasIncludedQuota,
  labelWithPrefix,
  titleCase,
} from "@/lib/billing";
import { overWhite } from "@/lib/colors";
import { stripeReturnBody } from "@/lib/stripe-return";
import { formatErrorMessage } from "@/lib/utils";
import EmptyState from "@/components/common/empty-state";
import { PdfViewer } from "@/components/common/pdf-viewer";
import FeeScheduleView, { FEE_SCHEDULE_QUERY_KEY } from "@/components/common/fee-schedule";
import { ActionButton, CardHeading, CardSubheading, DetailCard, MailboxChip } from "@/components/common/mail-item-detail-ui";
import MembershipCancellation from "@/components/common/membership-cancellation";
import { Badge } from "@/components/ui/badge";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";

const TABS = [
  { value: "usage", label: "Usage" },
  { value: "statement", label: "Statement" },
  { value: "payment", label: "Payment" },
  // La tabla de tarifas que publica el centro (la mencionan los terminos).
  { value: "fees", label: "Fee Schedule" },
];

const { palette } = brand;

/** Caja interior de una tarjeta: fondo de lienzo y borde de tinta suave. */
const INSET = "rounded-xl border border-ink/[0.08] bg-canvas p-4";

/** Verde oscuro de la tarjeta de pago, el mismo de la bienvenida del panel. */
const CARD_FROM = brand.palette.heroFrom;
const CARD_TO = brand.palette.heroTo;

/** Tarjeta con titulo y descripcion arriba, separados del contenido por una linea. */
function Section({ title, description, icon: Icon, children }) {
  return (
    <DetailCard>
      <View className="gap-1 border-b border-ink/[0.08] px-5 pb-4 pt-5">
        <View className="flex-row items-center gap-2">
          {Icon ? <Icon size={20} color={palette.glyph} /> : null}
          <CardHeading>{title}</CardHeading>
        </View>
        {description ? <CardSubheading>{description}</CardSubheading> : null}
      </View>
      <View className="gap-3 p-4">{children}</View>
    </DetailCard>
  );
}

function StatTile({ label, value, description, icon: Icon }) {
  return (
    <DetailCard className="min-w-[47%] flex-1 p-4">
      <View className="flex-row items-start justify-between gap-2">
        <Text className="min-w-0 flex-1 font-brand-bold text-[11px] uppercase tracking-widest text-ink/55">
          {label}
        </Text>
        <View
          className="h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
          style={{ backgroundColor: overWhite(palette.tint, 0.4) }}
        >
          <Icon size={18} color={palette.glyph} />
        </View>
      </View>
      <Text className="mt-2 font-brand-bold text-[20px] tracking-tight text-ink">{value}</Text>
      {description ? (
        <Text className="mt-1.5 font-brand text-[12px] leading-4 text-ink/60">{description}</Text>
      ) : null}
    </DetailCard>
  );
}

function StatGrid({ children }) {
  return <View className="flex-row flex-wrap gap-3">{children}</View>;
}

function UsageBar({ label, description, used, included, remaining }) {
  const hasIncluded = hasIncludedQuota(included);
  const percent = getUsagePercent(used, included);

  return (
    <View className={INSET}>
      <View className="items-start gap-2">
        <Text className="font-brand-bold text-[16px] text-ink">{label}</Text>
        <Text className="font-brand text-[14px] leading-5 text-ink/60">{description}</Text>
        <MailboxChip>{hasIncluded ? used + " / " + included + " included" : used + " used"}</MailboxChip>
      </View>

      {/* Sin cupo mensual no hay nada que llenar: la web pinta la barra al
          100% igualmente, y eso se lee como "límite agotado". */}
      {hasIncluded ? (
        <View
          className="mt-4 h-2.5 overflow-hidden rounded-full"
          style={{ backgroundColor: overWhite(palette.ink, 0.08) }}
        >
          <View className="h-full rounded-full bg-primary" style={{ width: percent + "%" }} />
        </View>
      ) : null}

      <View className="mt-3 flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1 font-brand text-[12px] text-ink/60">
          {hasIncluded && remaining != null
            ? remaining + " remaining in cycle"
            : "Billed from approved usage and quotes"}
        </Text>
        <Text className="font-brand-semibold text-[12px] text-ink">
          {hasIncluded ? percent + "% used" : "Usage tracked"}
        </Text>
      </View>
    </View>
  );
}

function RequestTile({ icon: Icon, label, total, active }) {
  return (
    <View className={"min-w-[47%] flex-1 " + INSET}>
      <View className="flex-row items-center gap-2">
        <Icon size={16} color={palette.glyph} />
        <Text className="font-brand-bold text-[14px] text-ink">{label}</Text>
      </View>
      <Text className="mt-2 font-brand-bold text-[26px] tracking-tight text-ink">{total || 0}</Text>
      <Text className="mt-0.5 font-brand text-[12px] text-ink/60">{(active || 0) + " active request(s)"}</Text>
    </View>
  );
}

function LoadingTiles({ count = 4 }) {
  return (
    <View className="flex-row flex-wrap gap-3">
      {Array.from({ length: count }).map((_, index) => (
        <Skeleton key={index} className="h-28 min-w-[47%] flex-1 rounded-xl" />
      ))}
    </View>
  );
}

function UsageTab({ data, isLoading, isError, error }) {
  if (isLoading) {
    return (
      <View className="gap-4">
        <LoadingTiles />
        <Skeleton className="h-56 w-full rounded-xl" />
      </View>
    );
  }

  if (isError) {
    return <EmptyState title="Unable to load billing" description={formatErrorMessage(error)} />;
  }

  const plan = data?.plan || {};
  const scan = data?.usage?.scanPages || {};
  const scanRequests = data?.usage?.scanRequests || {};
  const forwardRequests = data?.usage?.forwardRequests || {};
  const charges = data?.usage?.charges || {};
  const entitlements = data?.entitlements || {};
  const pendingForward = data?.pendingApprovals?.forward || [];
  // Fuente unica del escaneo (contrato HDG §A.1). Sin ella (backend anterior), lo de siempre.
  const benefit = pickScanBenefit(data?.scanBenefit);
  const scansWithoutPages = Number(scanRequests.pendingWithoutPageCount) || 0;

  const planDescription =
    [labelWithPrefix("Subscription", plan.subscriptionStatus), labelWithPrefix("Payment", plan.paymentStatus)]
      .filter(Boolean)
      .join(" · ") || "Active client billing plan";

  return (
    <View className="gap-5">
      <StatGrid>
        <StatTile
          label="Current Plan"
          value={plan.name || titleCase(plan.code) || "Plan"}
          description={planDescription}
          icon={CheckCircle2}
        />
        <StatTile
          label="Billing Cycle"
          value={formatCycle(data?.billingCycle)}
          description={titleCase(data?.billingCycle?.source || "current cycle")}
          icon={CalendarClock}
        />
        <StatTile
          label="Open & Scan"
          value={scanRequests.total || 0}
          description={
            benefit
              ? benefit.unlimited
                ? (benefit.label || "Unlimited scanning") + (scansWithoutPages ? ", " + scansWithoutPages + " in progress" : "")
                : (benefit.usedPagesInCycle ?? 0) + " page(s) used" + (scansWithoutPages ? ", " + scansWithoutPages + " scan(s) in progress" : "")
              : (scan.completedInCycle || 0) + " completed page(s), " + (scan.pendingInCycle || 0) + " pending page(s)"
          }
          icon={ScanLine}
        />
        <StatTile
          label="Cycle Charges"
          value={formatMoneyCents(charges.totalAmountCents, charges.currency)}
          description="Approved service and storage charges"
          icon={FileText}
        />
      </StatGrid>

      <Section
        title="Usage"
        description={benefit?.description || entitlements.scan?.description || "Current billing usage for this cycle."}
      >
        {benefit ? (
          <>
            <UsageBar
              label={benefit.unlimited ? benefit.label || "Unlimited scanning" : "Scan pages"}
              description={scansWithoutPages ? "Pages are counted once each scan is completed." : "Pages scanned in this billing cycle."}
              used={benefit.usedPagesInCycle ?? 0}
              included={benefit.unlimited ? null : benefit.includedPagesPerCycle}
              remaining={benefit.remainingPagesInCycle}
            />
            {scanBenefitDetails(benefit, { inProgress: scansWithoutPages }).length ? (
              <View className={INSET + " gap-1"}>
                {scanBenefitDetails(benefit, { inProgress: scansWithoutPages }).map((line) => (
                  <Text key={line} className="font-brand text-[13px] leading-5 text-ink/70">
                    {line}
                  </Text>
                ))}
              </View>
            ) : null}
          </>
        ) : (
          <UsageBar
            label="Scan pages"
            description="Pages processed through approved scan work."
            used={scan.used || 0}
            included={scan.monthlyIncluded}
            remaining={scan.remainingMonthly}
          />
        )}
        <UsageBar
          label="Open and scan requests"
          description="Client requests to open mail and create digital scan work."
          used={scanRequests.total || 0}
          included={null}
          remaining={null}
        />
      </Section>

      <Section title="Requests" description="Scan and forwarding activity in the current cycle.">
        <View className="flex-row flex-wrap gap-3">
          <RequestTile icon={ScanLine} label="Scans" total={scanRequests.total} active={scanRequests.active} />
          <RequestTile icon={Truck} label="Forwarding" total={forwardRequests.total} active={forwardRequests.active} />
        </View>
      </Section>

      <Section title="Pending Approval" description="Quotes waiting for you in this cycle.">
        {pendingForward.length === 0 ? (
          <Text className={INSET + " font-brand text-[14px] text-ink/60"}>No pending approvals.</Text>
        ) : (
          pendingForward.map((item) => (
            <View key={item.id} className={INSET}>
              <Text className="font-brand-bold text-[16px] text-ink">Forwarding quote</Text>
              <Text className="mt-1 font-brand text-[14px] text-ink/60">
                {[item.quotedCarrier, item.quotedService].filter(Boolean).join(" · ") || "Carrier pending"}
              </Text>
              <Text className="mt-2 font-brand-bold text-[16px] text-ink">{formatMoneyCents(item.quotedAmountCents)}</Text>
            </View>
          ))
        )}
      </Section>
    </View>
  );
}

/**
 * Una fila del extracto. La web usa una tabla de cinco columnas; en un móvil
 * eso obliga a scroll horizontal, así que cada cargo se apila: concepto e
 * importe arriba, y el resto de metadatos debajo.
 */
function StatementRow({ row }) {
  const statusColor = getStatusColor(row.status);
  const mailItemCode = row.serviceRequest?.mailItem?.itemCode || row.mailItem?.itemCode || null;

  return (
    <View className={"gap-2 " + INSET}>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1">
          <Text className="font-brand-bold text-[14px] text-ink">{row.description}</Text>
          {mailItemCode ? (
            <Text className="mt-1 font-brand text-[12px] text-ink/60">{"Mail item " + mailItemCode}</Text>
          ) : null}
        </View>
        <Text className="shrink-0 font-brand-bold text-[16px] text-ink">
          {formatMoneyCents(row.totalAmountCents, row.currency)}
        </Text>
      </View>

      <View className="flex-row flex-wrap items-center gap-2">
        <Badge variant="outline" className={statusColor.container} labelClassName={statusColor.label}>
          {titleCase(row.status)}
        </Badge>
        <Text className="font-brand text-[12px] text-ink/60">{titleCase(row.type)}</Text>
        <Text className="font-brand text-[12px] text-ink/60">·</Text>
        <Text className="font-brand text-[12px] text-ink/60">{formatDateOnly(row.createdAt)}</Text>
      </View>
    </View>
  );
}

function StatementTab({ data, isLoading, isError, error }) {
  if (isLoading) {
    return (
      <View className="gap-4">
        <LoadingTiles count={3} />
        <Skeleton className="h-64 w-full rounded-xl" />
      </View>
    );
  }

  if (isError) {
    return <EmptyState title="Unable to load statement" description={formatErrorMessage(error)} />;
  }

  const rows = data?.items || [];
  const summary = data?.summary || {};

  return (
    <View className="gap-5">
      <StatGrid>
        <StatTile
          label="Statement Total"
          value={formatMoneyCents(summary.totalAmountCents, summary.currency)}
          description="Current cycle charges recorded by billing"
          icon={FileText}
        />
        <StatTile
          label="Cycle Ends"
          value={formatDateOnly(data?.billingCycle?.endAt)}
          description={formatCycle(data?.billingCycle)}
          icon={CalendarClock}
        />
        <StatTile
          label="Line Items"
          value={data?.total || 0}
          description="Charges and credits in this statement"
          icon={CheckCircle2}
        />
      </StatGrid>

      <Section title="Statement" description="Approved service charges for the current billing cycle.">
        {rows.length === 0 ? (
          <Text className={INSET + " text-center font-brand text-[14px] text-ink/60"}>
            No statement items for this cycle.
          </Text>
        ) : (
          rows.map((row) => <StatementRow key={row.id} row={row} />)
        )}
      </Section>
    </View>
  );
}

/** Una factura de Zoho: numero, tipo, fechas, importe, estado y, si se puede, "Pay". */
function ZohoInvoiceRow({ invoice, canPay, paying, disabled, onPay, onOpenPdf }) {
  const status = zohoInvoiceStatus(invoice.status);
  const lines = Array.isArray(invoice.lines) ? invoice.lines.filter((line) => line && line.description) : [];
  // PDF de muestra de la cuenta demo: lo sirve la API con la sesion (contrato HDG §A.5).
  const pdfPath = apiRelativePath(invoice.pdfPath, { prefix: "/client/app-review-demo/billing/invoices/" });
  return (
    <View className={INSET}>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1">
          <Text className="font-brand-bold text-[14px] text-ink">
            {(invoice.number || "Invoice") + (invoice.sample === true ? " · SAMPLE" : "")}
          </Text>
          <Text className="mt-0.5 font-brand text-[13px] text-ink/60">
            {zohoInvoiceKindLabel(invoice.kind) + (invoice.dueDate ? " · Due " + invoice.dueDate : invoice.date ? " · " + invoice.date : "")}
          </Text>
        </View>
        <Badge variant="outline" className={status.tone.container} labelClassName={status.tone.label}>
          {status.label}
        </Badge>
      </View>
      <View className="mt-3 flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1 font-brand text-[13px] text-ink/60">
          {"Total " + formatMoneyCents(invoice.totalCents, invoice.currency) +
            (Number(invoice.balanceCents) > 0 ? " · Balance " + formatMoneyCents(invoice.balanceCents, invoice.currency) : "")}
        </Text>
        {canPay ? (
          <ActionButton variant="primary" icon={ExternalLink} loading={paying} disabled={disabled} onPress={onPay}>
            Pay
          </ActionButton>
        ) : null}
      </View>
      {lines.length ? (
        <View className="mt-3 gap-1 border-t border-ink/[0.08] pt-3">
          {lines.map((line, index) => (
            <View key={line.description + index} className="flex-row items-start justify-between gap-3">
              <Text className="min-w-0 flex-1 font-brand text-[13px] text-ink/70">{line.description}</Text>
              <Text className="font-brand text-[13px] text-ink">{formatMoneyCents(line.amountCents, invoice.currency)}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {pdfPath && onOpenPdf ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={"Open invoice " + (invoice.number || "")}
          // El estado va en la clave de la cache: una factura que pasa a pagada no se ve con el PDF anterior.
          onPress={() => onOpenPdf({ id: "invoice-" + (invoice.invoiceId || invoice.number) + "-" + String(invoice.status || ""), apiPath: pdfPath, number: invoice.number })}
          className="mt-3 flex-row items-center gap-2 active:opacity-70"
        >
          <FileText size={16} color={palette.glyph} />
          <Text className="font-brand-semibold text-[14px] text-ink">View invoice PDF</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/**
 * Facturacion de un centro que cobra con Zoho (lo dice /client/capabilities).
 *
 * Datos: GET /client/billing/payment (zoho.cards, invoices, payments; lee Zoho en
 * el momento). Acciones: las paginas seguras de Zoho (lib/zoho-billing), solo si
 * capabilities.billing.zoho las permite. Al volver del navegador se relee
 * billing/payment: la vuelta no confirma nada.
 */
function ZohoPaymentTab({ data, capabilities, onOpenZohoPage, openingPath, onUpdateDemoCard, updatingDemoCard, onOpenPdf }) {
  const zoho = data?.zoho || null;
  const unavailable = data?.zohoUnavailable || (!zoho ? capabilities.zoho?.unavailableReason || "ZOHO_UNAVAILABLE" : null);
  // Cuenta demo (zoho.demo, contrato HDG §A.5): tarjeta ficticia y acciones
  // simuladas por el backend. Ninguna pagina de Zoho ni navegador.
  const demo = zoho?.demo === true;
  const actions = demo
    ? { available: true, unavailableReason: null, payInvoices: false, updateCard: zoho?.actions?.updateCard === true, addPaymentMethod: false }
    : zohoBillingActions(capabilities);
  const plan = data?.plan || {};
  const cards = Array.isArray(zoho?.cards) ? zoho.cards : [];
  const invoices = sortZohoInvoices(zoho?.invoices);
  const payments = Array.isArray(zoho?.payments) ? zoho.payments : [];
  const busy = Boolean(openingPath);

  return (
    <View className="gap-5">
      <Section title="Payment Method" icon={WalletCards} description="Card your center has on file for this account.">
        {unavailable ? (
          <View className={INSET}>
            <Text className="font-brand text-[14px] leading-5 text-ink/70">
              We could not load your payment details right now. Pull down to try again.
            </Text>
          </View>
        ) : cards.length ? (
          cards.map((card, index) => (
            <View key={(card.last4 || "card") + "-" + index} className={INSET}>
              <View className="flex-row items-center justify-between gap-3">
                <Text className="font-brand-semibold text-[16px] tracking-widest text-ink">
                  {(card.brand ? card.brand + " " : "") + "•••• " + (card.last4 || "----")}
                </Text>
                <CreditCard size={18} color={palette.glyph} />
              </View>
              <Text className="mt-1.5 font-brand text-[13px] text-ink/60">
                {"Expires " + String(card.expMonth || "--").padStart(2, "0") + "/" + String(card.expYear || "--").slice(-2)}
              </Text>
              {card.label ? <Text className="mt-1 font-brand text-[13px] text-ink/60">{card.label}</Text> : null}
              {String(card.status || "").toLowerCase() === "declined" ? (
                <Text className="mt-1 font-brand-semibold text-[13px] text-rose-700">
                  The last charge on this card was declined. Update it so your center can try again.
                </Text>
              ) : null}
            </View>
          ))
        ) : (
          <View className={INSET}>
            <Text className="font-brand text-[14px] leading-5 text-ink/70">No card on file.</Text>
          </View>
        )}

        {demo && actions.updateCard ? (
          <ActionButton variant="primary" icon={CreditCard} loading={updatingDemoCard} disabled={updatingDemoCard} onPress={onUpdateDemoCard}>
            Update demo card
          </ActionButton>
        ) : null}
        {!demo && actions.updateCard && cards.length ? (
          <ActionButton
            variant="primary"
            icon={ExternalLink}
            loading={openingPath === ZOHO_UPDATE_CARD_PATH}
            disabled={busy}
            onPress={() => onOpenZohoPage(ZOHO_UPDATE_CARD_PATH)}
          >
            Update card
          </ActionButton>
        ) : null}
        {actions.addPaymentMethod ? (
          <ActionButton
            variant={cards.length ? "secondary" : "primary"}
            icon={ExternalLink}
            loading={openingPath === ZOHO_ADD_PAYMENT_METHOD_PATH}
            disabled={busy}
            onPress={() => onOpenZohoPage(ZOHO_ADD_PAYMENT_METHOD_PATH)}
          >
            Add payment method
          </ActionButton>
        ) : null}

        <Text className="font-brand text-[14px] leading-5 text-ink/60">
          {demo
            ? "Demo account: this card and these invoices are samples. Nothing is charged."
            : actions.available
            ? "Card changes and payments open a secure page. Come back to the app when you are done; it can take a moment to update here."
            : (data?.billingPortal?.unavailableReason || "Billing is managed by your center.") + " Contact your center if you need help."}
        </Text>
      </Section>

      <Section title="Invoices" icon={FileText} description="Your invoices from your center.">
        {invoices.length ? (
          invoices.map((invoice) => (
            <ZohoInvoiceRow
              key={invoice.invoiceId || invoice.number}
              invoice={invoice}
              canPay={canPayZohoInvoice(invoice, actions)}
              paying={openingPath === "invoice:" + invoice.invoiceId}
              disabled={busy}
              onPay={() => onOpenZohoPage(zohoInvoicePayPath(invoice.invoiceId), "invoice:" + invoice.invoiceId)}
              onOpenPdf={onOpenPdf}
            />
          ))
        ) : (
          <Text className="font-brand text-[14px] leading-5 text-ink/60">
            {unavailable ? "Invoices are not available right now." : "No invoices yet."}
          </Text>
        )}
        {invoices.some((invoice) => invoice.kind === "FORWARDING" && Number(invoice.balanceCents) > 0) ? (
          <Text className="font-brand text-[13px] leading-5 text-ink/60">Shipping invoices are paid from the mail item.</Text>
        ) : null}
      </Section>

      {payments.length ? (
        <Section title="Payments" icon={CheckCircle2} description="Payments recorded for this account.">
          {payments.map((payment) => (
            <View key={payment.paymentId || payment.number} className={INSET}>
              <View className="flex-row items-center justify-between gap-3">
                <Text className="font-brand-bold text-[14px] text-ink">{payment.number || "Payment"}</Text>
                <Text className="font-brand-semibold text-[14px] text-ink">{formatMoneyCents(payment.amountCents, payment.currency)}</Text>
              </View>
              <Text className="mt-0.5 font-brand text-[13px] text-ink/60">
                {[payment.date, payment.mode || null, Array.isArray(payment.invoiceNumbers) && payment.invoiceNumbers.length ? payment.invoiceNumbers.join(", ") : null]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ))}
        </Section>
      ) : null}

      <Section title="Plan" description="The plan linked to this account.">
        <View className={INSET}>
          <Text className="font-brand-bold text-[14px] text-ink">Plan</Text>
          <Text className="mt-1.5 font-brand text-[14px] leading-5 text-ink/60">
            {plan.name || titleCase(plan.code) || "Current plan"}
          </Text>
        </View>
      </Section>
    </View>
  );
}

function PaymentTab({ data, capabilities, isLoading, isError, error, onOpenPortal, isOpening, onOpenZohoPage, openingZohoPath, onUpdateDemoCard, updatingDemoCard, onOpenPdf }) {
  if (isLoading) {
    return (
      <View className="gap-4">
        <Skeleton className="h-72 w-full rounded-xl" />
        <Skeleton className="h-48 w-full rounded-xl" />
      </View>
    );
  }

  if (isError) {
    return <EmptyState title="Unable to load payment details" description={formatErrorMessage(error)} />;
  }

  // Cada proveedor con su pantalla: Zoho no tiene ni suscripcion ni portal de Stripe.
  const view = billingView(capabilities);
  if (view === BILLING_VIEW_ZOHO) {
    return (
      <ZohoPaymentTab
        data={data}
        capabilities={capabilities}
        onOpenZohoPage={onOpenZohoPage}
        openingPath={openingZohoPath}
        onUpdateDemoCard={onUpdateDemoCard}
        updatingDemoCard={updatingDemoCard}
        onOpenPdf={onOpenPdf}
      />
    );
  }
  if (view !== BILLING_VIEW_STRIPE) {
    return (
      <EmptyState
        title="Billing is managed by your center"
        description={data?.billingPortal?.unavailableReason || "Contact your center for payment details."}
      />
    );
  }

  const method = data?.paymentMethod;
  const portal = data?.billingPortal || {};
  const plan = data?.plan || {};
  const subscription = data?.subscription || {};

  const cardBrand = method?.brand ? titleCase(method.brand) : "No card";
  const last4 = method?.last4 || "----";
  const expMonth = method?.expMonth || "--";
  const expYear = method?.expYear || "--";

  const subscriptionColor = getStatusColor(subscription.status);
  const paymentColor = getStatusColor(subscription.paymentStatus);

  return (
    <View className="gap-5">
      <Section
        title="Payment Method"
        icon={WalletCards}
        description="Card used for subscription renewal and approved service charges."
      >
        {/* La tarjeta, en el verde oscuro de la marca (el de la bienvenida del
            panel), con el degradado dibujado en SVG. */}
        <View className="overflow-hidden rounded-2xl p-5" style={{ backgroundColor: CARD_FROM }}>
          <Svg style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} width="100%" height="100%">
            <Defs>
              <LinearGradient id="paymentCard" x1="0" y1="0" x2="1" y2="1">
                <Stop offset="0" stopColor={CARD_FROM} />
                <Stop offset="1" stopColor={CARD_TO} />
              </LinearGradient>
            </Defs>
            <Rect x="0" y="0" width="100%" height="100%" fill="url(#paymentCard)" />
          </Svg>

          <View className="flex-row items-center justify-between gap-3">
            <Text className="font-brand-bold text-[12px] uppercase tracking-widest text-white/70">{cardBrand}</Text>
            <CreditCard size={20} color="rgba(255,255,255,0.75)" />
          </View>
          {/* Bullets en vez de asteriscos: los `*` se apoyan en la parte alta
              de la línea y quedan desalineados con los cuatro dígitos. */}
          <Text className="mt-10 font-brand-semibold text-[20px] tracking-widest text-white">
            {"•••• •••• •••• " + last4}
          </Text>
          <View className="mt-6 flex-row items-center justify-between gap-4">
            <Text className="font-brand text-[12px] text-white/80">{method ? "Default card" : "No payment method"}</Text>
            <Text className="font-brand text-[12px] text-white/80">
              {"Expires " + String(expMonth).padStart(2, "0") + "/" + String(expYear).slice(-2)}
            </Text>
          </View>
        </View>

        <ActionButton
          variant="primary"
          icon={ExternalLink}
          disabled={!portal.available}
          loading={isOpening}
          onPress={onOpenPortal}
        >
          Manage Payment
        </ActionButton>

        <Text className="font-brand text-[14px] leading-5 text-ink/60">
          {portal.available
            ? "Opens the secure Stripe portal. You will come back here when you are done."
            : portal.unavailableReason || "The payment portal is not available for this account."}
        </Text>
      </Section>

      <Section title="Subscription" description="Subscription and payment status linked to this account.">
        <View className={INSET}>
          <Text className="font-brand-bold text-[14px] text-ink">Plan</Text>
          <Text className="mt-1.5 font-brand text-[14px] leading-5 text-ink/60">
            {plan.stripePlanName || plan.name || titleCase(plan.code) || "Current plan"}
          </Text>
        </View>
        <View className={INSET}>
          <Text className="font-brand-bold text-[14px] text-ink">Subscription Status</Text>
          <Badge
            variant="outline"
            className={"mt-3 " + subscriptionColor.container}
            labelClassName={subscriptionColor.label}
          >
            {titleCase(subscription.status || "unknown")}
          </Badge>
        </View>
        <View className={INSET}>
          <Text className="font-brand-bold text-[14px] text-ink">Payment Status</Text>
          <Badge variant="outline" className={"mt-3 " + paymentColor.container} labelClassName={paymentColor.label}>
            {titleCase(subscription.paymentStatus || "unknown")}
          </Badge>
        </View>
      </Section>
    </View>
  );
}

export default function BillingScreen() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const [tab, setTab] = useState("usage");
  const [invoicePdf, setInvoicePdf] = useState(null);

  const usageQuery = useQuery({
    queryKey: ["client-billing-usage"],
    queryFn: async () => (await api.get("/client/billing/usage")).data,
  });

  const statementsQuery = useQuery({
    queryKey: ["client-billing-statements"],
    queryFn: async () => (await api.get("/client/billing/statements")).data,
  });

  // La misma consulta que las capacidades (lib/use-capabilities): una peticion.
  const paymentQuery = useQuery(billingPaymentQueryOptions(sessionScope(user)));
  // Que vista y que acciones: /client/capabilities. Los datos (tarjetas,
  // facturas): billing/payment.
  const capabilities = useCapabilities();

  /**
   * Tarjeta de la cuenta demo (contrato HDG §A.5): la cambia el backend, sin
   * Zoho ni navegador. Despues se relee todo lo que depende de la tarjeta (los
   * reenvios rechazados quedan listos para el reintento).
   */
  const demoCardMutation = useMutation({
    mutationFn: async () => (await api.post("/client/app-review-demo/billing/payment-method", {})).data,
    onSuccess: (data) => {
      const card = data?.paymentMethod;
      Alert.alert(
        "Demo card updated",
        card?.last4 ? (card.brand ? card.brand + " " : "") + "ending in " + card.last4 + " is now on file. Nothing was charged." : "Nothing was charged."
      );
    },
    onError: (error) => Alert.alert("Could not update the card", zohoBillingErrorMessage(error)),
    onSettled: () => {
      invalidateRequestRelatedQueries(queryClient);
      notifyCapabilitiesStale("demo-card");
    },
  });

  const zohoPageMutation = useMutation({
    mutationFn: async ({ path }) => {
      const data = (await api.post(path)).data;
      // Cuenta demo: el backend lo simula y no hay pagina que abrir (url null).
      if (data?.demo === true && data?.simulated === true) return;
      const url = zohoPageUrl(data);
      if (!url) throw new Error("INVALID_PAYMENT_URL");
      // Navegador del sistema; la vuelta va al portal web y no confirma nada.
      await WebBrowser.openBrowserAsync(url);
    },
    onSettled: () => {
      // Al volver (o si fallo): se relee lo de Zoho y lo que dependa de un pago.
      queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });
      queryClient.invalidateQueries({ queryKey: ["client-account-alerts"] });
      queryClient.invalidateQueries({ queryKey: ["client-payment-alerts"] });
      notifyCapabilitiesStale("zoho-page");
    },
    onError: (error) => {
      Alert.alert(
        "Could not open the secure page",
        error?.message === "INVALID_PAYMENT_URL"
          ? "We could not open the secure payment page. Please try again."
          : zohoBillingErrorMessage(error)
      );
    },
  });

  /**
   * El portal de facturación de Stripe es una página web alojada por Stripe,
   * no un SDK nativo: basta con abrirla.
   *
   * A Stripe no se le manda el deep link (lib/stripe-return): vuelve al portal
   * web del centro, por https. `openAuthSessionAsync` sigue esperando el deep
   * link, y cierra solo si algun dia la vuelta redirige a la app; hasta
   * entonces el cliente cierra el navegador y la pantalla recarga igual.
   */
  const portalMutation = useMutation({
    mutationFn: async () => {
      const returnUrl = Linking.createURL("/billing");
      const response = await api.post("/client/billing/payment-portal", stripeReturnBody({ returnUrl }));
      const url = response.data?.url;

      if (!url) {
        throw new Error("Stripe did not return a billing portal URL.");
      }

      return WebBrowser.openAuthSessionAsync(url, returnUrl);
    },
    onSuccess: () => {
      // La tarjeta puede haber cambiado dentro del portal.
      queryClient.invalidateQueries({ queryKey: [BILLING_PAYMENT_QUERY_KEY] });
    },
    onError: (error) => {
      Alert.alert("Could not open the portal", formatErrorMessage(error, "Unable to open billing portal."));
    },
  });

  const refreshing =
    (usageQuery.isFetching && !usageQuery.isLoading) ||
    (statementsQuery.isFetching && !statementsQuery.isLoading) ||
    (paymentQuery.isFetching && !paymentQuery.isLoading);

  const onRefresh = useCallback(() => {
    usageQuery.refetch();
    statementsQuery.refetch();
    paymentQuery.refetch();
    queryClient.invalidateQueries({ queryKey: FEE_SCHEDULE_QUERY_KEY });
  }, [usageQuery, statementsQuery, paymentQuery, queryClient]);

  const subtitle = useMemo(() => {
    if (usageQuery.isLoading) return "Loading plan, usage, statement and payment method.";

    const planName = usageQuery.data?.plan?.name;
    const cycle = usageQuery.data?.billingCycle;

    if (!planName || !cycle) return "Your plan, cycle usage, statement and payment method.";
    return planName + " plan · " + formatCycle(cycle);
  }, [usageQuery.data, usageQuery.isLoading]);

  return (
    <ScrollView
      className="flex-1 bg-canvas"
      contentContainerClassName="gap-5 p-4 pb-24"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
    >
      {/* El titulo "Billing" ya lo pone la cabecera, centrado; aqui solo el
          plan y el ciclo, para no repetirlo. */}
      <Text className="text-center font-brand-medium text-[14px] leading-5 text-ink/60">{subtitle}</Text>

      <SegmentedControl options={TABS} value={tab} onChange={setTab} />

      {tab === "usage" ? (
        <UsageTab
          data={usageQuery.data}
          isLoading={usageQuery.isLoading}
          isError={usageQuery.isError}
          error={usageQuery.error}
        />
      ) : null}

      {tab === "statement" ? (
        <StatementTab
          data={statementsQuery.data}
          isLoading={statementsQuery.isLoading}
          isError={statementsQuery.isError}
          error={statementsQuery.error}
        />
      ) : null}

      {tab === "payment" ? (
        <PaymentTab
          data={paymentQuery.data}
          capabilities={capabilities}
          isLoading={paymentQuery.isLoading}
          isError={paymentQuery.isError}
          error={paymentQuery.error}
          onOpenPortal={() => portalMutation.mutate()}
          isOpening={portalMutation.isPending}
          onOpenZohoPage={(path, key) => zohoPageMutation.mutate({ path, key: key || path })}
          openingZohoPath={zohoPageMutation.isPending ? zohoPageMutation.variables?.key : null}
          onUpdateDemoCard={() => {
            if (!demoCardMutation.isPending) demoCardMutation.mutate();
          }}
          updatingDemoCard={demoCardMutation.isPending}
          onOpenPdf={setInvoicePdf}
        />
      ) : null}

      {tab === "payment" ? <MembershipCancellation /> : null}

      {tab === "fees" ? <FeeScheduleView /> : null}

      <PdfViewer
        key={invoicePdf?.id || "invoice-pdf"}
        media={invoicePdf ? { id: invoicePdf.id, apiPath: invoicePdf.apiPath, mimeType: "application/pdf" } : null}
        title={"Invoice " + (invoicePdf?.number || "")}
        fileName={(invoicePdf?.number || "invoice") + ".pdf"}
        onClose={() => setInvoicePdf(null)}
      />
    </ScrollView>
  );
}
