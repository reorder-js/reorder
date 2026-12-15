import type {
  INotificationModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderCreditLinesWorkflow } from "@medusajs/medusa/core-flows"
import { DunningDiscountSource } from "../../modules/dunning/types"
import { dunningErrors } from "../../modules/dunning/utils/errors"
import {
  PLAN_OFFER_DUNNING_DISCOUNT_MAX_PERCENTAGE,
  PLAN_OFFER_DUNNING_DISCOUNT_MIN_PERCENTAGE,
  type PlanOfferDunningDiscount,
} from "../../modules/plan-offer/types"
import { resolveProductSubscriptionConfig } from "../../modules/plan-offer/utils/effective-config"

export const DUNNING_DISCOUNT_CREDIT_LINE_REFERENCE = "dunning_discount"
export const DUNNING_DISCOUNT_NOTIFICATION_TEMPLATE =
  "reorder-dunning-discount-applied"
export const DUNNING_DISCOUNT_NOTIFICATION_CHANNEL = "email"

// The discount never takes the amount due to zero: at most 99% of the
// current order total can be credited.
const MAX_DISCOUNT_SHARE_OF_ORDER_TOTAL = 0.99

export type DunningDiscountRequest = {
  percentage: number
}

export type DunningDiscountDecision =
  | {
      apply: true
      percentage: number
      source: DunningDiscountSource
    }
  | {
      apply: false
      reason:
        | "already_applied"
        | "manual_retry_without_discount"
        | "not_final_attempt"
        | "offer_disabled"
    }

export type DunningDiscountSubscription = {
  id: string
  reference: string
  product_id: string
  variant_id: string
  customer_snapshot: {
    email: string
    full_name: string | null
  } | null
  product_snapshot: {
    product_title: string
    variant_title: string
  } | null
}

export type DunningDiscountApplication =
  | {
      status: "applied"
      percentage: number
      source: DunningDiscountSource
      discount_amount: number
      base_amount: number
      previous_total: number
      credit_line_id: string
      customer_notified_at: Date
    }
  | {
      status: "skipped"
      reason: "zero_amount" | "notification_failed"
      notification_error: string | null
    }

type OrderAmountsRecord = {
  id: string
  total?: number | string | null
  item_subtotal?: number | string | null
  currency_code?: string | null
}

export function roundDunningAmount(amount: number) {
  return Math.round(amount * 100) / 100
}

export function assertValidManualDunningDiscount(params: {
  dunning_case_id: string
  request: DunningDiscountRequest
  discount_applied_at: Date | string | null
}) {
  const { percentage } = params.request

  if (
    !Number.isInteger(percentage) ||
    percentage < PLAN_OFFER_DUNNING_DISCOUNT_MIN_PERCENTAGE ||
    percentage > PLAN_OFFER_DUNNING_DISCOUNT_MAX_PERCENTAGE
  ) {
    throw dunningErrors.invalidData(
      `Dunning discount percentage must be an integer between ${PLAN_OFFER_DUNNING_DISCOUNT_MIN_PERCENTAGE} and ${PLAN_OFFER_DUNNING_DISCOUNT_MAX_PERCENTAGE}`
    )
  }

  if (params.discount_applied_at) {
    throw dunningErrors.conflict(
      `DunningCase '${params.dunning_case_id}' already has a dunning discount applied`
    )
  }
}

/**
 * Decides whether this retry attempt gets a dunning discount.
 *
 * - A manual request always applies (it was validated before the attempt).
 * - The automatic discount applies only on the final scheduled attempt, when
 *   the effective plan offer enables it.
 * - Manual retries without an explicit request never consume the automatic
 *   discount.
 * - A case gets at most one discount.
 */
export function decideDunningDiscount(params: {
  manual_request: DunningDiscountRequest | null
  is_scheduled_run: boolean
  attempt_no: number
  max_attempts: number
  already_applied: boolean
  offer_dunning_discount: PlanOfferDunningDiscount | null
}): DunningDiscountDecision {
  if (params.already_applied) {
    return { apply: false, reason: "already_applied" }
  }

  if (params.manual_request) {
    return {
      apply: true,
      percentage: params.manual_request.percentage,
      source: DunningDiscountSource.MANUAL,
    }
  }

  if (!params.is_scheduled_run) {
    return { apply: false, reason: "manual_retry_without_discount" }
  }

  if (params.attempt_no < params.max_attempts) {
    return { apply: false, reason: "not_final_attempt" }
  }

  const offerDiscount = params.offer_dunning_discount

  if (!offerDiscount?.enabled || offerDiscount.percentage === null) {
    return { apply: false, reason: "offer_disabled" }
  }

  return {
    apply: true,
    percentage: offerDiscount.percentage,
    source: DunningDiscountSource.AUTOMATIC_FINAL_ATTEMPT,
  }
}

/**
 * The discount is a percentage of the undiscounted item subtotal (base price),
 * subtracted from the current amount due, and capped so that the amount due
 * stays above zero.
 */
export function calculateDunningDiscountAmount(params: {
  percentage: number
  base_amount: number
  order_total: number
}) {
  const rawAmount = roundDunningAmount(
    (params.base_amount * params.percentage) / 100
  )
  const maxAmount = roundDunningAmount(
    params.order_total * MAX_DISCOUNT_SHARE_OF_ORDER_TOTAL
  )

  return Math.max(0, Math.min(rawAmount, maxAmount))
}

export async function loadOfferDunningDiscount(
  container: MedusaContainer,
  subscription: Pick<DunningDiscountSubscription, "product_id" | "variant_id">
): Promise<PlanOfferDunningDiscount | null> {
  const config = await resolveProductSubscriptionConfig(container, {
    product_id: subscription.product_id,
    variant_id: subscription.variant_id,
  })

  return config.rules?.dunning_discount ?? null
}

async function loadOrderAmounts(container: MedusaContainer, orderId: string) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: ["id", "total", "item_subtotal", "currency_code"],
    filters: {
      id: [orderId],
    },
  })

  const order = (data as OrderAmountsRecord[])[0]

  if (!order) {
    throw dunningErrors.notFound("Order", orderId)
  }

  return {
    total: Number(order.total ?? 0),
    item_subtotal: Number(order.item_subtotal ?? 0),
    currency_code: order.currency_code ?? null,
  }
}

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Applies an approved dunning discount to the renewal order.
 *
 * Order of operations (spec decision D1-a):
 * 1. notify the customer through the public Notification Module API;
 *    if that fails, the discount is skipped and the attempt continues at
 *    full price, so a discounted charge is never silent;
 * 2. add an order credit line, which lowers the order total that the retry
 *    then charges.
 */
export async function applyDunningDiscount(
  container: MedusaContainer,
  params: {
    dunning_case_id: string
    renewal_order_id: string
    subscription: DunningDiscountSubscription
    decision: Extract<DunningDiscountDecision, { apply: true }>
    now: Date
  }
): Promise<DunningDiscountApplication> {
  const amounts = await loadOrderAmounts(container, params.renewal_order_id)
  const discountAmount = calculateDunningDiscountAmount({
    percentage: params.decision.percentage,
    base_amount: amounts.item_subtotal,
    order_total: amounts.total,
  })

  if (discountAmount <= 0) {
    return { status: "skipped", reason: "zero_amount", notification_error: null }
  }

  const email = params.subscription.customer_snapshot?.email

  if (!email) {
    return {
      status: "skipped",
      reason: "notification_failed",
      notification_error: "Subscription has no customer email",
    }
  }

  const notificationModule = container.resolve<INotificationModuleService>(
    Modules.NOTIFICATION
  )

  try {
    await notificationModule.createNotifications({
      to: email,
      channel: DUNNING_DISCOUNT_NOTIFICATION_CHANNEL,
      template: DUNNING_DISCOUNT_NOTIFICATION_TEMPLATE,
      data: {
        subscription_reference: params.subscription.reference,
        product_title: params.subscription.product_snapshot?.product_title ?? null,
        variant_title: params.subscription.product_snapshot?.variant_title ?? null,
        currency_code: amounts.currency_code,
        discount_percentage: params.decision.percentage,
        base_amount: amounts.item_subtotal,
        discount_amount: discountAmount,
        previous_amount_due: amounts.total,
        amount_to_charge: roundDunningAmount(amounts.total - discountAmount),
      },
    })
  } catch (error) {
    return {
      status: "skipped",
      reason: "notification_failed",
      notification_error: getErrorMessage(error),
    }
  }

  // The customer has been told about the discounted charge. If the credit
  // line cannot be created, the retry must not continue at full price, so
  // the error propagates and the attempt is blocked.
  const { result: creditLines } = await createOrderCreditLinesWorkflow(
    container
  ).run({
    input: {
      id: params.renewal_order_id,
      credit_lines: [
        {
          amount: discountAmount,
          reference: DUNNING_DISCOUNT_CREDIT_LINE_REFERENCE,
          reference_id: params.dunning_case_id,
        },
      ],
    },
  })

  const creditLine = creditLines[0]

  if (!creditLine) {
    throw dunningErrors.invalidData(
      `Dunning discount credit line was not created for order '${params.renewal_order_id}'`
    )
  }

  return {
    status: "applied",
    percentage: params.decision.percentage,
    source: params.decision.source,
    discount_amount: discountAmount,
    base_amount: amounts.item_subtotal,
    previous_total: amounts.total,
    credit_line_id: creditLine.id,
    customer_notified_at: params.now,
  }
}
