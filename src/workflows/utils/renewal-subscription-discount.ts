import type {
  IOrderModuleService,
  MedusaContainer,
  UpsertOrderLineItemAdjustmentDTO,
} from "@medusajs/framework/types"
import {
  BigNumber,
  ContainerRegistrationKeys,
  createRawPropertiesFromBigNumber,
  Modules,
} from "@medusajs/framework/utils"
import type { SubscriptionPricingSnapshot } from "../../modules/subscription/types"
import {
  calculateSubscriptionDiscountAmount,
  roundSubscriptionCurrency,
} from "../../modules/subscription/utils/pricing-snapshot"

const SUBSCRIPTION_DISCOUNT_ADJUSTMENT_ID = "subscription_discount"
const SUBSCRIPTION_DISCOUNT_DESCRIPTION = "Subscription discount"

type RenewalOrderItemRecord = {
  id: string
  quantity?: number | string | null
  detail?: {
    quantity?: number | string | null
  } | null
  unit_price?: number | string | null
  original_total?: number | string | null
  adjustments?: Array<{
    id: string
    provider_id?: string | null
    code?: string | null
  }> | null
}

type OrderSummaryTotalsValue = number | string | BigNumber | null

type OrderSummaryTotalsRecord = Record<string, unknown> & {
  transaction_total?: OrderSummaryTotalsValue
  original_order_total?: OrderSummaryTotalsValue
  current_order_total?: OrderSummaryTotalsValue
  pending_difference?: OrderSummaryTotalsValue
  paid_total?: OrderSummaryTotalsValue
  refunded_total?: OrderSummaryTotalsValue
  credit_line_total?: OrderSummaryTotalsValue
  accounting_total?: OrderSummaryTotalsValue
}

type RenewalOrderRecord = {
  id: string
  version?: number | null
  total?: number | string | null
  original_total?: number | string | null
  credit_line_total?: number | string | null
  summary?: OrderSummaryTotalsRecord | null
  items?: RenewalOrderItemRecord[] | null
}

type OrderSummaryRecord = {
  id: string
  order_id: string
  version: number
  totals: OrderSummaryTotalsRecord | null
}

type OrderModuleWithSummaries = IOrderModuleService & {
  listOrderSummaries?: (filters: {
    order_id: string
    version?: number
  }) => Promise<OrderSummaryRecord[]>
  updateOrderSummaries?: (
    data: { id: string; totals: OrderSummaryTotalsRecord }
  ) => Promise<unknown>
}

// `is_tax_inclusive` is persisted by the Order module but is missing from the
// published `UpsertOrderLineItemAdjustmentDTO` type.
type SubscriptionDiscountAdjustment = UpsertOrderLineItemAdjustmentDTO & {
  is_tax_inclusive: boolean
}

function hasSubscriptionDiscount(item: RenewalOrderItemRecord) {
  return (item.adjustments ?? []).some(
    (adjustment) =>
      adjustment.provider_id === SUBSCRIPTION_DISCOUNT_ADJUSTMENT_ID ||
      adjustment.code === SUBSCRIPTION_DISCOUNT_ADJUSTMENT_ID
  )
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null
  }

  const parsed = Number(value)

  return Number.isFinite(parsed) ? parsed : null
}

function resolveLineGrossTotal(item: RenewalOrderItemRecord): number {
  const decoratedOriginalTotal = toFiniteNumber(item.original_total)

  if (decoratedOriginalTotal !== null && decoratedOriginalTotal > 0) {
    return decoratedOriginalTotal
  }

  const unitPrice = toFiniteNumber(item.unit_price) ?? 0
  const rawQuantity =
    toFiniteNumber(item.detail?.quantity) ?? toFiniteNumber(item.quantity) ?? 1

  return roundSubscriptionCurrency(unitPrice * Math.max(1, rawQuantity))
}

async function loadRenewalOrder(
  container: MedusaContainer,
  orderId: string
): Promise<RenewalOrderRecord | undefined> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      // Including `total` ensures Medusa's Order module populates
      // `items.original_total` with tax lines for both tax-inclusive and
      // tax-exclusive pricing.
      "total",
      "items.id",
      "items.unit_price",
      "items.original_total",
      // `items.quantity` is not returned by a field-limited order query; the
      // ordered quantity lives on the order item detail.
      "items.detail.quantity",
      "items.adjustments.id",
      "items.adjustments.provider_id",
      "items.adjustments.code",
    ],
    filters: {
      id: [orderId],
    },
  })

  return (data as RenewalOrderRecord[])[0]
}

/**
 * Keeps the persisted `order_summary` row synchronized with the discounted order
 * totals after adding line item adjustments outside `createOrderWorkflow`.
 */
async function syncRenewalOrderSummary(
  container: MedusaContainer,
  orderModule: OrderModuleWithSummaries,
  orderId: string
) {
  if (
    typeof orderModule.listOrderSummaries !== "function" ||
    typeof orderModule.updateOrderSummaries !== "function"
  ) {
    return
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "version",
      "total",
      "original_total",
      "credit_line_total",
      "summary",
    ],
    filters: {
      id: [orderId],
    },
  })

  const order = (data as RenewalOrderRecord[])[0]

  if (!order) {
    return
  }

  const orderVersion = order.version ?? 1
  const summaries = await orderModule.listOrderSummaries({
    order_id: orderId,
    version: orderVersion,
  })
  const summaryRecord = summaries[0]

  if (!summaryRecord) {
    return
  }

  const existingTotals = summaryRecord.totals ?? {}
  const orderTotal = toFiniteNumber(order.total)

  if (orderTotal === null) {
    return
  }

  const transactionTotal =
    toFiniteNumber(order.summary?.transaction_total) ??
    toFiniteNumber(existingTotals.transaction_total) ??
    0
  const originalOrderTotal =
    toFiniteNumber(order.original_total) ??
    toFiniteNumber(existingTotals.original_order_total) ??
    orderTotal
  const creditLineTotal =
    toFiniteNumber(order.credit_line_total) ??
    toFiniteNumber(existingTotals.credit_line_total) ??
    0
  const pendingDifference =
    toFiniteNumber(order.summary?.pending_difference) ??
    roundSubscriptionCurrency(orderTotal - transactionTotal)

  const nextTotals: OrderSummaryTotalsRecord = {
    ...existingTotals,
    original_order_total: new BigNumber(originalOrderTotal),
    current_order_total: new BigNumber(orderTotal),
    credit_line_total: new BigNumber(creditLineTotal),
    pending_difference: new BigNumber(pendingDifference),
    accounting_total: new BigNumber(orderTotal),
  }

  createRawPropertiesFromBigNumber(nextTotals)

  await orderModule.updateOrderSummaries({
    id: summaryRecord.id,
    totals: nextTotals,
  })
}

/**
 * Renewal orders are rebuilt from the catalog price, so the subscription
 * discount has to be re-applied as an order line item adjustment matching
 * checkout (`provider_id = "subscription_discount"`, `code = "subscription_discount"`).
 */
export async function applySubscriptionDiscountToRenewalOrder(
  container: MedusaContainer,
  orderId: string,
  pricingSnapshot: SubscriptionPricingSnapshot | null
) {
  const discountValue = Number(pricingSnapshot?.discount_value ?? 0)

  if (!pricingSnapshot?.discount_type || !(discountValue > 0)) {
    return
  }

  const order = await loadRenewalOrder(container, orderId)
  const adjustments = (order?.items ?? []).flatMap(
    (item): SubscriptionDiscountAdjustment[] => {
      if (hasSubscriptionDiscount(item)) {
        return []
      }

      const lineGrossTotal = resolveLineGrossTotal(item)
      const amount = calculateSubscriptionDiscountAmount(
        {
          discount_type: pricingSnapshot.discount_type,
          discount_value: discountValue,
        },
        lineGrossTotal
      )

      if (!(amount > 0)) {
        return []
      }

      return [
        {
          item_id: item.id,
          amount,
          is_tax_inclusive: true,
          description: SUBSCRIPTION_DISCOUNT_DESCRIPTION,
          code: SUBSCRIPTION_DISCOUNT_ADJUSTMENT_ID,
          provider_id: SUBSCRIPTION_DISCOUNT_ADJUSTMENT_ID,
        },
      ]
    }
  )

  if (!adjustments.length) {
    return
  }

  const orderModule = container.resolve<OrderModuleWithSummaries>(Modules.ORDER)

  await orderModule.upsertOrderLineItemAdjustments(adjustments)
  await syncRenewalOrderSummary(container, orderModule, orderId)
}
