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

/** Native subscription fields that determine the monthly/yearly billing day. */
export type SubscriptionBillingDaySource = {
  started_at?: string | Date | null
  trial_ends_at?: string | Date | null
}

/**
 * Resolves the day of the month on which a subscription is anchored.
 * Uses `trial_ends_at` when valid (since the first paid charge happens at
 * trial end), otherwise falls back to `started_at`.
 */
export function getSubscriptionBillingDay(
  source: SubscriptionBillingDaySource
): number | null {
  return (
    (toValidDate(source.trial_ends_at) ?? toValidDate(source.started_at))?.getUTCDate() ??
    null
  )
}

/**
 * Advances a renewal date by one cadence without overflowing short months.
 * When the current date is at the end of its month, `billingDay` restores
 * the original anchor day in subsequent longer months (31 Jan -> 28 Feb ->
 * 31 Mar). Mid-month dates retain their current day so intentionally moved
 * schedules are not pulled back.
 */
export function addSubscriptionCadence(
  anchor: Date,
  interval: SubscriptionFrequencyInterval,
  value: number,
  billingDay: number | null = null
) {
  const next = new Date(anchor)

  if (Number.isNaN(next.getTime())) {
    return next
  }

  if (interval === SubscriptionFrequencyInterval.WEEK) {
    next.setUTCDate(next.getUTCDate() + value * 7)
    return next
  }

  const validBillingDay =
    typeof billingDay === "number" &&
    Number.isInteger(billingDay) &&
    billingDay >= 1 &&
    billingDay <= 31
      ? billingDay
      : null
  const currentDay = anchor.getUTCDate()
  const isMonthEnd =
    currentDay === daysInMonth(anchor.getUTCFullYear(), anchor.getUTCMonth())
  const day =
    isMonthEnd && validBillingDay !== null
      ? Math.max(validBillingDay, currentDay)
      : currentDay
  const months =
    interval === SubscriptionFrequencyInterval.MONTH ? value : value * 12

  // Move from day 1 so advancing the month cannot overflow into the following month.
  next.setUTCDate(1)
  next.setUTCMonth(next.getUTCMonth() + months)
  next.setUTCDate(
    Math.min(day, daysInMonth(next.getUTCFullYear(), next.getUTCMonth()))
  )
  return next
}

export function getEffectiveNextRenewalAt(
  input: {
    next_renewal_at: string | Date | null | undefined
    skip_next_cycle: boolean
    frequency_interval: SubscriptionFrequencyInterval
    frequency_value: number
  } & SubscriptionBillingDaySource
) {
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
