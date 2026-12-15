import { getSubscriptionLockedPrice } from "../utils/locked-price"

const locked_price = {
  unit_price: 35,
  currency_code: "pln",
  is_tax_inclusive: true,
}
const read = (metadata: Record<string, unknown> | null, currency = "PLN") =>
  getSubscriptionLockedPrice({ id: "sub_1", metadata }, currency)

describe("getSubscriptionLockedPrice", () => {
  it("returns the price, or null when there is none", () => {
    expect(read({ locked_price })).toEqual(locked_price)
    expect(read({ locked_price: null })).toBeNull()
    expect(read(null)).toBeNull()
  })

  it("refuses a price it cannot apply instead of using the catalog", () => {
    expect(() => read({ locked_price }, "eur")).toThrow(/locked price in 'pln'/)
    expect(() =>
      read({ locked_price: { ...locked_price, unit_price: "35" } })
    ).toThrow(/unreadable/)
  })
})
