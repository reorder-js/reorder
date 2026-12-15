import { SubscriptionFrequencyInterval } from "../types"
import {
  addSubscriptionCadence,
  getEffectiveNextRenewalAt,
  getSubscriptionBillingDay,
} from "../utils/effective-next-renewal"

const { WEEK, MONTH, YEAR } = SubscriptionFrequencyInterval
const at = (day: string) => new Date(`${day}T10:30:00.000Z`)
const day = (date: Date) => date.toISOString().slice(0, 10)

function renewals(
  start: string,
  interval: SubscriptionFrequencyInterval,
  value: number,
  count: number,
  billingDay: number | null = at(start).getUTCDate()
) {
  const dates: string[] = []
  let current = at(start)

  for (let index = 0; index < count; index += 1) {
    current = addSubscriptionCadence(current, interval, value, billingDay)
    dates.push(day(current))
  }

  return dates
}

describe("addSubscriptionCadence", () => {
  it("renews on the last day of a shorter month and returns to the billing day", () => {
    expect(renewals("2027-01-31", MONTH, 1, 5)).toEqual([
      "2027-02-28",
      "2027-03-31",
      "2027-04-30",
      "2027-05-31",
      "2027-06-30",
    ])
    expect(renewals("2027-01-30", MONTH, 1, 3)).toEqual([
      "2027-02-28",
      "2027-03-30",
      "2027-04-30",
    ])
  })

  it("returns to 29 February in a leap year", () => {
    expect(renewals("2024-02-29", YEAR, 1, 4)).toEqual([
      "2025-02-28",
      "2026-02-28",
      "2027-02-28",
      "2028-02-29",
    ])
  })

  it("never skips a month without a known billing day", () => {
    expect(renewals("2027-01-31", MONTH, 1, 2, null)).toEqual([
      "2027-02-28",
      "2027-03-28",
    ])
  })

  it("keeps a day that is not the end of the month", () => {
    expect(renewals("2027-03-15", MONTH, 1, 2, 31)).toEqual([
      "2027-04-15",
      "2027-05-15",
    ])
    expect(renewals("2027-11-15", MONTH, 3, 1)).toEqual(["2028-02-15"])
    expect(renewals("2027-01-31", WEEK, 2, 1)).toEqual(["2027-02-14"])
  })

  it("keeps the time and does not change the date it was given", () => {
    const anchor = at("2027-01-31")

    expect(
      addSubscriptionCadence(anchor, MONTH, 1, 31).toISOString()
    ).toBe("2027-02-28T10:30:00.000Z")
    expect(day(anchor)).toBe("2027-01-31")
  })
})

describe("getSubscriptionBillingDay", () => {
  it("prefers the imported day, then the end of the trial, then the start", () => {
    const started_at = at("2027-01-10")
    const trial_ends_at = at("2027-01-24")

    expect(
      getSubscriptionBillingDay({
        started_at,
        trial_ends_at,
        metadata: { billing_anchor_day: 31 },
      })
    ).toBe(31)
    expect(getSubscriptionBillingDay({ started_at, trial_ends_at })).toBe(24)
    expect(getSubscriptionBillingDay({ started_at })).toBe(10)
    expect(getSubscriptionBillingDay({})).toBeNull()
  })

  it("ignores an imported value that is not a day", () => {
    expect(
      getSubscriptionBillingDay({
        started_at: at("2027-01-10"),
        metadata: { billing_anchor_day: 40 },
      })
    ).toBe(10)
  })
})

describe("getEffectiveNextRenewalAt", () => {
  it("shows the date after a skipped month-end renewal", () => {
    expect(
      getEffectiveNextRenewalAt({
        next_renewal_at: at("2027-02-28"),
        skip_next_cycle: true,
        frequency_interval: MONTH,
        frequency_value: 1,
        started_at: at("2026-12-31"),
      })
    ).toEqual(at("2027-03-31"))
  })
})
