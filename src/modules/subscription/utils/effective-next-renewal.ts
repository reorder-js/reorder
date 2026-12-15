import { SubscriptionFrequencyInterval } from "../types"

function toValidDate(value: string | Date | null | undefined) {
  if (!value) {
    return null
  }

  const date = value instanceof Date ? new Date(value) : new Date(value)

  if (Number.isNaN(date.getTime())) {
    return null
  }

  return date
}

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

/** What decides on which day of the month a subscription is billed. */
export type SubscriptionBillingDaySource = {
  started_at?: string | Date | null
  trial_ends_at?: string | Date | null
  metadata?: Record<string, unknown> | null
}

/**
 * The day of the month the subscription was first billed on. An imported
 * subscription carries it as `metadata.billing_anchor_day`, because its start
 * date and its billing day can differ.
 */
export function getSubscriptionBillingDay(
  source: SubscriptionBillingDaySource
): number | null {
  const imported = source.metadata?.billing_anchor_day

  if (
    typeof imported === "number" &&
    Number.isInteger(imported) &&
    imported >= 1 &&
    imported <= 31
  ) {
    return imported
  }

  return (
    toValidDate(source.trial_ends_at ?? source.started_at)?.getUTCDate() ?? null
  )
}

/**
 * Moves a renewal date by one cadence. A month without the billing day renews
 * on its last day, and `billingDay` brings the date back afterwards: 31 January,
 * 28 February, 31 March. A date that is not at the end of its month keeps its
 * day, so a schedule that was moved on purpose is not pulled back.
 */
export function addSubscriptionCadence(
  anchor: Date,
  interval: SubscriptionFrequencyInterval,
  value: number,
  billingDay: number | null = null
) {
  const next = new Date(anchor)

  if (interval === SubscriptionFrequencyInterval.WEEK) {
    next.setUTCDate(next.getUTCDate() + value * 7)
    return next
  }

  const currentDay = anchor.getUTCDate()
  const isMonthEnd =
    currentDay === daysInMonth(anchor.getUTCFullYear(), anchor.getUTCMonth())
  const day =
    isMonthEnd && billingDay !== null
      ? Math.max(billingDay, currentDay)
      : currentDay
  const months =
    interval === SubscriptionFrequencyInterval.MONTH ? value : value * 12

  // From the first day of the month, so that the month itself cannot overflow.
  next.setUTCDate(1)
  next.setUTCMonth(next.getUTCMonth() + months)
  next.setUTCDate(
    Math.min(day, daysInMonth(next.getUTCFullYear(), next.getUTCMonth()))
  )
  return next
}

export function getEffectiveNextRenewalAt(input: {
  next_renewal_at: string | Date | null | undefined
  skip_next_cycle: boolean
  frequency_interval: SubscriptionFrequencyInterval
  frequency_value: number
} & SubscriptionBillingDaySource) {
  const nextRenewalAt = toValidDate(input.next_renewal_at)

  if (!nextRenewalAt) {
    return null
  }

  if (!input.skip_next_cycle) {
    return nextRenewalAt
  }

  return addSubscriptionCadence(
    nextRenewalAt,
    input.frequency_interval,
    input.frequency_value,
    getSubscriptionBillingDay(input)
  )
}
