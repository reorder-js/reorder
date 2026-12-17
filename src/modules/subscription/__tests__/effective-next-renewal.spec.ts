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
    expect(renewals("2024-02-29", MONTH, 1, 14)).toEqual([
      "2024-03-29",
      "2024-04-29",
      "2024-05-29",
      "2024-06-29",
      "2024-07-29",
      "2024-08-29",
      "2024-09-29",
      "2024-10-29",
      "2024-11-29",
      "2024-12-29",
      "2025-01-29",
      "2025-02-28",
      "2025-03-29",
      "2025-04-29",
    ])
  })

  it("keeps Feb 28 on the 28th in non-leap years and leap years when anchored to 28", () => {
    expect(renewals("2026-02-28", MONTH, 1, 2)).toEqual([
      "2026-03-28",
      "2026-04-28",
    ])
    expect(renewals("2026-02-28", YEAR, 1, 3)).toEqual([
      "2027-02-28",
      "2028-02-28",
      "2029-02-28",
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

  it("keeps the time and does not mutate the anchor date", () => {
    const anchor = at("2027-01-31")

    expect(
      addSubscriptionCadence(anchor, MONTH, 1, 31).toISOString()
    ).toBe("2027-02-28T10:30:00.000Z")
    expect(day(anchor)).toBe("2027-01-31")
  })
})

describe("getSubscriptionBillingDay", () => {
  it("prefers trial end date over start date and handles invalid trial dates safely", () => {
    const started_at = at("2027-01-10")
    const trial_ends_at = at("2027-01-24")

    expect(getSubscriptionBillingDay({ started_at, trial_ends_at })).toBe(24)
    expect(
      getSubscriptionBillingDay({
        started_at,
        trial_ends_at: "not-a-valid-date",
      })
    ).toBe(10)
    expect(getSubscriptionBillingDay({ started_at })).toBe(10)
    expect(getSubscriptionBillingDay({})).toBeNull()
  })
})

describe("getEffectiveNextRenewalAt", () => {
  it("projects the date after a skipped month-end renewal", () => {
    expect(
      getEffectiveNextRenewalAt({
        next_renewal_at: at("2027-02-28"),
        skip_next_cycle: true,
        frequency_interval: MONTH,
        frequency_value: 1,
        started_at: at("2026-12-31"),
      })
    ).toEqual(at("2027-03-31"))

    expect(
      getEffectiveNextRenewalAt({
        next_renewal_at: at("2027-02-28"),
        skip_next_cycle: true,
        frequency_interval: MONTH,
        frequency_value: 1,
        started_at: at("2027-01-17"),
        trial_ends_at: at("2027-01-31"),
      })
    ).toEqual(at("2027-03-31"))
  })

  it("returns next_renewal_at unchanged when skip_next_cycle is false", () => {
    expect(
      getEffectiveNextRenewalAt({
        next_renewal_at: at("2027-02-28"),
        skip_next_cycle: false,
        frequency_interval: MONTH,
        frequency_value: 1,
        started_at: at("2026-12-31"),
      })
    ).toEqual(at("2027-02-28"))
  })
})
