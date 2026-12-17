import {
  PlanOfferDiscountType,
  PlanOfferFrequencyInterval,
} from "../../plan-offer/types"
import { SubscriptionFrequencyInterval } from "../types"
import {
  buildSubscriptionPricingSnapshot,
  calculateSubscriptionDiscountAmount,
  roundSubscriptionCurrency,
} from "../utils/pricing-snapshot"

describe("pricing-snapshot utils", () => {
  describe("roundSubscriptionCurrency", () => {
    it("rounds amounts to two decimal places", () => {
      expect(roundSubscriptionCurrency(12.345)).toBe(12.35)
      expect(roundSubscriptionCurrency(12.344)).toBe(12.34)
      expect(roundSubscriptionCurrency(10)).toBe(10)
    })
  })

  describe("buildSubscriptionPricingSnapshot", () => {
    const discounts = [
      {
        interval: PlanOfferFrequencyInterval.MONTH,
        value: 1,
        discount_type: PlanOfferDiscountType.PERCENTAGE,
        discount_value: 10,
      },
      {
        interval: PlanOfferFrequencyInterval.WEEK,
        value: 2,
        discount_type: PlanOfferDiscountType.FIXED,
        discount_value: 5,
      },
    ]

    it("builds a percentage snapshot for a matching cadence", () => {
      expect(
        buildSubscriptionPricingSnapshot(
          discounts,
          SubscriptionFrequencyInterval.MONTH,
          1
        )
      ).toEqual({
        discount_type: "percentage",
        discount_value: 10,
        label: "10% off",
      })
    })

    it("builds a fixed snapshot for a matching cadence", () => {
      expect(buildSubscriptionPricingSnapshot(discounts, "week", 2)).toEqual({
        discount_type: "fixed",
        discount_value: 5,
        label: "5 off",
      })
    })

    it("returns null when no discount matches the requested cadence", () => {
      expect(
        buildSubscriptionPricingSnapshot(
          discounts,
          SubscriptionFrequencyInterval.MONTH,
          3
        )
      ).toBeNull()
      expect(buildSubscriptionPricingSnapshot([], "month", 1)).toBeNull()
    })
  })

  describe("calculateSubscriptionDiscountAmount", () => {
    it("returns 0 for missing snapshot or non-positive inputs", () => {
      expect(calculateSubscriptionDiscountAmount(null, 100)).toBe(0)
      expect(calculateSubscriptionDiscountAmount(undefined, 100)).toBe(0)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 10 },
          0
        )
      ).toBe(0)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 10 },
          -20
        )
      ).toBe(0)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 10 },
          Number.NaN
        )
      ).toBe(0)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 0 },
          100
        )
      ).toBe(0)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "fixed", discount_value: -5 },
          100
        )
      ).toBe(0)
    })

    it("computes and rounds percentage discounts and clamps to gross total", () => {
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 10 },
          100
        )
      ).toBe(10)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 15 },
          123
        )
      ).toBe(18.45)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 10 },
          29.99
        )
      ).toBe(3)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "percentage", discount_value: 150 },
          80
        )
      ).toBe(80)
    })

    it("computes fixed discounts and clamps to gross total", () => {
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "fixed", discount_value: 15 },
          100
        )
      ).toBe(15)
      expect(
        calculateSubscriptionDiscountAmount(
          { discount_type: "fixed", discount_value: 25 },
          19.99
        )
      ).toBe(19.99)
    })
  })
})
