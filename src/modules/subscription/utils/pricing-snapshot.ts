import type { PlanOfferDiscountPerFrequency } from "../../plan-offer/types"
import type {
  SubscriptionFrequencyInterval,
  SubscriptionPricingSnapshot,
} from "../types"

export function roundSubscriptionCurrency(amount: number): number {
  return Math.round(amount * 100) / 100
}

/**
 * Resolves the subscription pricing snapshot for a cadence from an offer's
 * configured frequency discounts. Returns `null` when no positive discount is
 * configured for the requested interval and value.
 */
export function buildSubscriptionPricingSnapshot(
  discounts: PlanOfferDiscountPerFrequency[],
  interval: SubscriptionFrequencyInterval | string,
  value: number
): SubscriptionPricingSnapshot | null {
  const normalizedInterval = String(interval)
  const discount = discounts.find(
    (entry) =>
      String(entry.interval) === normalizedInterval && entry.value === value
  )

  if (!discount) {
    return null
  }

  return {
    discount_type: discount.discount_type,
    discount_value: discount.discount_value,
    label:
      discount.discount_type === "percentage"
        ? `${discount.discount_value}% off`
        : `${discount.discount_value} off`,
  }
}

/**
 * Computes the tax-inclusive line discount amount for a gross line total,
 * matching `sync-subscription-cart-pricing` checkout semantics and clamping
 * to `[0, lineGrossTotal]`.
 */
export function calculateSubscriptionDiscountAmount(
  pricingSnapshot:
    | Pick<SubscriptionPricingSnapshot, "discount_type" | "discount_value">
    | null
    | undefined,
  lineGrossTotal: number
): number {
  if (!pricingSnapshot || !Number.isFinite(lineGrossTotal) || lineGrossTotal <= 0) {
    return 0
  }

  const discountValue = Number(pricingSnapshot.discount_value)

  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    return 0
  }

  if (pricingSnapshot.discount_type === "percentage") {
    return roundSubscriptionCurrency(
      Math.min(lineGrossTotal, (lineGrossTotal * discountValue) / 100)
    )
  }

  if (pricingSnapshot.discount_type === "fixed") {
    return roundSubscriptionCurrency(Math.min(lineGrossTotal, discountValue))
  }

  return 0
}
