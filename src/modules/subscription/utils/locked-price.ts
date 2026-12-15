import { MedusaError } from "@medusajs/framework/utils"

/**
 * A price agreed with one customer, kept instead of the catalog price. Set by
 * an import as `metadata.locked_price`; amounts are in major units, as Medusa
 * stores them.
 */
export type SubscriptionLockedPrice = {
  unit_price: number
  currency_code: string
  is_tax_inclusive: boolean
}

function isLockedPrice(value: unknown): value is SubscriptionLockedPrice {
  if (!value || typeof value !== "object") {
    return false
  }

  const price = value as Record<string, unknown>

  return (
    typeof price.unit_price === "number" &&
    Number.isFinite(price.unit_price) &&
    price.unit_price >= 0 &&
    typeof price.currency_code === "string" &&
    typeof price.is_tax_inclusive === "boolean"
  )
}

/**
 * Null when the subscription has no locked price. One that cannot be applied
 * is an error: falling back to the catalog would charge an amount the customer
 * never agreed to.
 */
export function getSubscriptionLockedPrice(
  subscription: { id: string; metadata: Record<string, unknown> | null },
  currencyCode: string
): SubscriptionLockedPrice | null {
  const value = subscription.metadata?.locked_price

  if (value === undefined || value === null) {
    return null
  }

  if (!isLockedPrice(value)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Subscription '${subscription.id}' has an unreadable locked price`
    )
  }

  if (value.currency_code.toLowerCase() !== currencyCode.toLowerCase()) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `Subscription '${subscription.id}' has a locked price in '${value.currency_code}', but renews in '${currencyCode}'`
    )
  }

  return value
}
