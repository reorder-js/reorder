import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import type {
  IOrderModuleService,
  IPaymentModuleService,
  IPricingModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  createCartWorkflow,
  createProductsWorkflow,
  createRegionsWorkflow,
  createTaxRegionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { DUNNING_MODULE } from "../../src/modules/dunning"
import type DunningModuleService from "../../src/modules/dunning/service"
import {
  PlanOfferDiscountType,
  PlanOfferFrequencyInterval,
  PlanOfferScope,
} from "../../src/modules/plan-offer/types"
import { RENEWAL_MODULE } from "../../src/modules/renewal"
import type RenewalModuleService from "../../src/modules/renewal/service"
import { RenewalCycleStatus } from "../../src/modules/renewal/types"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import {
  SubscriptionFrequencyInterval,
  type SubscriptionPricingSnapshot,
  SubscriptionStatus,
} from "../../src/modules/subscription/types"
import { processRenewalCycleWorkflow } from "../../src/workflows/process-renewal-cycle"
import { runDunningRetryWorkflow } from "../../src/workflows/run-dunning-retry"
import { applySubscriptionDiscountToRenewalOrder } from "../../src/workflows/utils/renewal-subscription-discount"
import { createPlanOfferSeed } from "../helpers/plan-offer-fixtures"
import { createRenewalCycleSeed } from "../helpers/renewal-fixtures"
import {
  createAdminAuthHeaders,
  createCustomer,
  createSubscriptionSeed,
} from "../helpers/subscription-fixtures"

const mockCreatePaymentSessionsRun = jest.fn()

jest.mock("@medusajs/medusa/core-flows", () => {
  const actual = jest.requireActual("@medusajs/medusa/core-flows")

  return {
    ...actual,
    createPaymentSessionsWorkflow: () => ({
      run: mockCreatePaymentSessionsRun,
    }),
  }
})

type SeedCatalogEnvironmentInput = {
  country_code: string
  currency_code: string
  is_tax_inclusive: boolean
  tax_rate: number
  tax_name: string
  tax_code: string
  variants: Array<{
    title: string
    sku: string
    size_value: string
    amount: number
  }>
}

type OrderSummaryRow = {
  id: string
  order_id: string
  version: number
  totals?: Record<string, unknown> | null
}

type OrderModuleWithSummaries = IOrderModuleService & {
  listOrderSummaries: (filters: {
    order_id: string
    version?: number
  }) => Promise<OrderSummaryRow[]>
}

type LoadedOrderDetails = {
  id: string
  version: number
  total: number | string
  original_total: number | string
  discount_total: number | string
  tax_total: number | string
  items: Array<{
    id: string
    variant_id: string | null
    original_total: number | string | null
    total: number | string | null
    discount_total: number | string | null
    detail?: {
      quantity?: number | string | null
    } | null
    adjustments?: Array<{
      id: string
      amount: number | string
      code?: string | null
      provider_id?: string | null
      description?: string | null
      is_tax_inclusive?: boolean | null
    }> | null
  }>
  payment_collections?: Array<{
    id: string
    amount: number | string
  }> | null
  transactions?: Array<{
    id: string
    amount: number | string
    reference: string | null
    reference_id: string | null
  }> | null
}

async function seedCatalogEnvironment(
  container: MedusaContainer,
  input: SeedCatalogEnvironmentInput
) {
  const salesChannelModule = container.resolve<ISalesChannelModuleService>(
    Modules.SALES_CHANNEL
  )
  const salesChannel = await salesChannelModule.createSalesChannels({
    name: `Channel ${input.currency_code.toUpperCase()} ${Date.now()}`,
  })

  const { result: regions } = await createRegionsWorkflow(container).run({
    input: {
      regions: [
        {
          name: `Region ${input.currency_code.toUpperCase()} ${Date.now()}`,
          currency_code: input.currency_code,
          countries: [input.country_code],
          automatic_taxes: true,
          is_tax_inclusive: input.is_tax_inclusive,
          payment_providers: ["pp_system_default"],
        } as unknown as Parameters<
          typeof createRegionsWorkflow
        >[0] extends never
          ? never
          : {
              name: string
              currency_code: string
              countries: string[]
              automatic_taxes: boolean
              is_tax_inclusive: boolean
              payment_providers: string[]
            },
      ],
    },
  })
  const region = regions[0]

  await createTaxRegionsWorkflow(container).run({
    input: [
      {
        country_code: input.country_code,
        provider_id: "tp_system",
        default_tax_rate: {
          name: input.tax_name,
          code: input.tax_code,
          rate: input.tax_rate,
        },
      },
    ],
  })

  const pricingModule = container.resolve<IPricingModuleService>(
    Modules.PRICING
  )
  const existingPreferences = await pricingModule.listPricePreferences({
    attribute: "currency_code",
    value: input.currency_code,
  })

  if (existingPreferences.length) {
    await pricingModule.updatePricePreferences(existingPreferences[0].id, {
      is_tax_inclusive: input.is_tax_inclusive,
    })
  } else {
    await pricingModule.createPricePreferences({
      attribute: "currency_code",
      value: input.currency_code,
      is_tax_inclusive: input.is_tax_inclusive,
    })
  }

  const { result: products } = await createProductsWorkflow(container).run({
    input: {
      products: [
        {
          title: `Coffee Subscription ${Date.now()}`,
          status: "published",
          options: [
            {
              title: "Size",
              values: input.variants.map((variant) => variant.size_value),
            },
          ],
          sales_channels: [{ id: salesChannel.id }],
          variants: input.variants.map((variant) => ({
            title: variant.title,
            sku: variant.sku,
            manage_inventory: false,
            options: {
              Size: variant.size_value,
            },
            prices: [
              {
                amount: variant.amount,
                currency_code: input.currency_code,
              },
            ],
          })),
        },
      ],
    },
  })

  return {
    salesChannel,
    region,
    product: products[0],
  }
}

async function createSourceCart(
  container: MedusaContainer,
  input: {
    region_id: string
    sales_channel_id: string
    currency_code: string
    customer_id: string
    email: string
    country_code: string
    variant_id: string
    quantity?: number
  }
) {
  const { result: cart } = await createCartWorkflow(container).run({
    input: {
      region_id: input.region_id,
      sales_channel_id: input.sales_channel_id,
      currency_code: input.currency_code,
      customer_id: input.customer_id,
      email: input.email,
      shipping_address: {
        first_name: "Jan",
        last_name: "Kowalski",
        address_1: "Testowa 10",
        city: "Test City",
        postal_code: "10001",
        country_code: input.country_code,
      },
      items: [
        {
          variant_id: input.variant_id,
          quantity: input.quantity ?? 1,
        },
      ],
    },
  })

  return cart
}

function setupPaymentExecution(
  container: MedusaContainer,
  options: {
    currency_code: string
    authorizeShouldFail?: boolean
  }
) {
  const paymentModule = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  let latestPaymentCollectionId = ""

  mockCreatePaymentSessionsRun.mockImplementation(
    async ({ input }: { input: { payment_collection_id: string } }) => {
      latestPaymentCollectionId = input.payment_collection_id
      const paymentCollection = await paymentModule.retrievePaymentCollection(
        input.payment_collection_id
      )
      const amount = Number(paymentCollection.amount)

      return {
        result: {
          id: `payses_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
          amount,
          currency_code: options.currency_code,
          context: { amount },
          status: "authorized",
        },
      }
    }
  )

  const authorizeSpy = jest
    .spyOn(paymentModule, "authorizePaymentSession")
    .mockImplementation(async (_sessionId, context) => {
      if (options.authorizeShouldFail) {
        throw new Error("Card declined")
      }

      const amount = Number(
        (context as { amount?: number | string } | undefined)?.amount ?? 0
      )

      return {
        id: `pay_${Date.now()}`,
        amount,
        currency_code: options.currency_code,
        payment_collection_id: latestPaymentCollectionId,
      } as unknown as Awaited<
        ReturnType<IPaymentModuleService["authorizePaymentSession"]>
      >
    })

  const captureSpy = jest
    .spyOn(paymentModule, "capturePayment")
    .mockImplementation(async ({ payment_id, amount }) => {
      const numericAmount = Number(amount ?? 0)
      const captureId = `cap_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`

      return {
        id: payment_id,
        amount: numericAmount,
        currency_code: options.currency_code,
        payment_collection_id: latestPaymentCollectionId,
        captures: [
          {
            id: captureId,
            amount: numericAmount,
            raw_amount: { value: String(numericAmount), precision: 20 },
          },
        ],
      } as unknown as Awaited<
        ReturnType<IPaymentModuleService["capturePayment"]>
      >
    })

  return { paymentModule, authorizeSpy, captureSpy }
}

function buildPaymentContext(reference: string) {
  return {
    payment_provider_id: "pp_system_default",
    source_payment_collection_id: null,
    source_payment_session_id: null,
    payment_method_reference: reference,
    customer_payment_reference: null,
  }
}

async function loadOrderDetails(
  container: MedusaContainer,
  orderId: string
): Promise<{
  order: LoadedOrderDetails
  summaryTotals: Record<string, unknown> | null
}> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const orderModule = container.resolve<OrderModuleWithSummaries>(Modules.ORDER)

  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "version",
      "total",
      "original_total",
      "discount_total",
      "tax_total",
      "items.id",
      "items.variant_id",
      "items.original_total",
      "items.total",
      "items.discount_total",
      "items.detail.quantity",
      "items.adjustments.id",
      "items.adjustments.amount",
      "items.adjustments.code",
      "items.adjustments.provider_id",
      "items.adjustments.description",
      "items.adjustments.is_tax_inclusive",
      "payment_collections.id",
      "payment_collections.amount",
      "transactions.id",
      "transactions.amount",
      "transactions.reference",
      "transactions.reference_id",
    ],
    filters: {
      id: [orderId],
    },
  })

  const order = (data as LoadedOrderDetails[])[0]
  const summaries = await orderModule.listOrderSummaries({
    order_id: orderId,
    version: order.version ?? 1,
  })

  return {
    order,
    summaryTotals: summaries[0]?.totals ?? null,
  }
}

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ api, getContainer }) => {
    describe("Renewal order subscription discounts", () => {
      jest.setTimeout(60000)

      beforeEach(() => {
        jest.restoreAllMocks()
        jest.clearAllMocks()
      })

      it("applies percentage discount on tax-inclusive renewals, updates order_summary, and charges discounted total", async () => {
        const container = getContainer()
        const adminHeaders = await createAdminAuthHeaders(container)
        const customer = await createCustomer(container, {
          email: "tax-incl@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "250g Bag",
              sku: `SKU-INCL-${Date.now()}`,
              size_value: "250g",
              amount: 100,
            },
          ],
        })
        const variant = env.product.variants[0]
        const cart = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "tax-incl@example.com",
          country_code: "de",
          variant_id: variant.id,
          quantity: 1,
        })

        const pricingSnapshot: SubscriptionPricingSnapshot = {
          discount_type: "percentage",
          discount_value: 10,
          label: "10% off",
        }
        const scheduledFor = new Date(Date.now() - 60_000)
        const subscription = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart.id,
          product_id: env.product.id,
          variant_id: variant.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: scheduledFor,
          pricing_snapshot: pricingSnapshot,
          payment_context: buildPaymentContext("pm_tax_incl"),
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: scheduledFor,
        })

        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "eur",
        })

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        expect(result.generated_order_id).toBeTruthy()
        const orderId = result.generated_order_id as string

        const { order, summaryTotals } = await loadOrderDetails(container, orderId)
        expect(Number(order.original_total)).toBe(100)
        expect(Number(order.discount_total)).toBe(10)
        expect(Number(order.total)).toBe(90)
        expect(order.items).toHaveLength(1)
        expect(order.items[0].adjustments).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "subscription_discount",
              provider_id: "subscription_discount",
              is_tax_inclusive: true,
            }),
          ])
        )
        const discountAdj = order.items[0].adjustments?.find(
          (adj) => adj.code === "subscription_discount"
        )
        expect(Number(discountAdj?.amount)).toBe(10)

        expect(order.payment_collections).toHaveLength(1)
        expect(Number(order.payment_collections?.[0].amount)).toBe(90)
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            amount: 90,
          }),
          expect.anything()
        )

        expect(Number(summaryTotals?.original_order_total)).toBe(100)
        expect(Number(summaryTotals?.current_order_total)).toBe(90)
        expect(Number(summaryTotals?.accounting_total)).toBe(90)
        expect(Number(summaryTotals?.paid_total)).toBe(90)
        expect(Number(summaryTotals?.pending_difference)).toBe(0)
        const captureTx = order.transactions?.find(
          (tx) => tx.reference === "capture"
        )
        expect(captureTx).toBeDefined()
        expect(Number(captureTx?.amount)).toBe(90)

        const adminOrderRes = await api.get(`/admin/orders/${orderId}`, {
          headers: adminHeaders,
        })
        expect(adminOrderRes.status).toBe(200)
        expect(Number(adminOrderRes.data.order.total)).toBe(90)
      })

      it("applies percentage discount against gross original_total on tax-exclusive renewals matching checkout", async () => {
        const container = getContainer()
        const customer = await createCustomer(container, {
          email: "tax-excl@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "us",
          currency_code: "usd",
          is_tax_inclusive: false,
          tax_rate: 10,
          tax_name: "Sales Tax",
          tax_code: "US10",
          variants: [
            {
              title: "US Roast",
              sku: `SKU-EXCL-${Date.now()}`,
              size_value: "Standard",
              amount: 100,
            },
          ],
        })
        const variant = env.product.variants[0]
        const cart = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "usd",
          customer_id: customer.id,
          email: "tax-excl@example.com",
          country_code: "us",
          variant_id: variant.id,
          quantity: 1,
        })

        const scheduledFor = new Date(Date.now() - 60_000)
        const subscription = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart.id,
          product_id: env.product.id,
          variant_id: variant.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: scheduledFor,
          pricing_snapshot: {
            discount_type: "percentage",
            discount_value: 10,
            label: "10% off",
          },
          payment_context: buildPaymentContext("pm_tax_excl"),
        })
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          shipping_address: {
            first_name: "John",
            last_name: "Doe",
            address_1: "123 Main St",
            city: "New York",
            postal_code: "10001",
            country_code: "us",
          },
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: scheduledFor,
        })

        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "usd",
        })

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        const orderId = result.generated_order_id as string
        const { order, summaryTotals } = await loadOrderDetails(container, orderId)

        expect(Number(order.original_total)).toBe(110)
        expect(Number(order.discount_total)).toBe(11)
        expect(Number(order.total)).toBe(99)

        const discountAdj = order.items[0].adjustments?.find(
          (adj) => adj.code === "subscription_discount"
        )
        expect(discountAdj?.is_tax_inclusive).toBe(true)
        expect(Number(discountAdj?.amount)).toBe(11)

        expect(Number(order.payment_collections?.[0].amount)).toBe(99)
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            amount: 99,
          }),
          expect.anything()
        )
        expect(Number(summaryTotals?.original_order_total)).toBe(110)
        expect(Number(summaryTotals?.current_order_total)).toBe(99)
        expect(Number(summaryTotals?.accounting_total)).toBe(99)
      })

      it("applies fixed discounts and clamps excessive fixed discounts to 0 without creating a payment session", async () => {
        const container = getContainer()
        const customer = await createCustomer(container, {
          email: "fixed-discount@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "100 EUR Pack",
              sku: `SKU-FIX-100-${Date.now()}`,
              size_value: "Large",
              amount: 100,
            },
            {
              title: "10 EUR Sample",
              sku: `SKU-FIX-10-${Date.now()}`,
              size_value: "Small",
              amount: 10,
            },
          ],
        })

        const variant100 = env.product.variants.find(
          (variant) => variant.title === "100 EUR Pack"
        )!
        const variant10 = env.product.variants.find(
          (variant) => variant.title === "10 EUR Sample"
        )!

        // 3a. Partial fixed discount (15 off 100 -> 85)
        const cart100 = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "fixed-discount@example.com",
          country_code: "de",
          variant_id: variant100.id,
        })
        const subPartial = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart100.id,
          product_id: env.product.id,
          variant_id: variant100.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: new Date(Date.now() - 60_000),
          pricing_snapshot: {
            discount_type: "fixed",
            discount_value: 15,
            label: "15 off",
          },
          payment_context: buildPaymentContext("pm_fixed_100"),
        })
        const cyclePartial = await createRenewalCycleSeed(container, {
          subscription_id: subPartial.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date(Date.now() - 60_000),
        })

        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "eur",
        })

        const partialResult = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cyclePartial.id,
            trigger_type: "scheduler",
          },
        })
        const partialOrder = await loadOrderDetails(
          container,
          partialResult.result.generated_order_id as string
        )
        expect(Number(partialOrder.order.total)).toBe(85)
        expect(Number(partialOrder.summaryTotals?.current_order_total)).toBe(85)
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 85 }),
          expect.anything()
        )

        // 3b. Fixed discount exceeding item total (25 off 10 -> clamped to 10, total 0)
        jest.clearAllMocks()
        const cart10 = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "fixed-discount@example.com",
          country_code: "de",
          variant_id: variant10.id,
        })
        const subZero = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart10.id,
          product_id: env.product.id,
          variant_id: variant10.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: new Date(Date.now() - 60_000),
          pricing_snapshot: {
            discount_type: "fixed",
            discount_value: 25,
            label: "25 off",
          },
          payment_context: null,
        })
        const cycleZero = await createRenewalCycleSeed(container, {
          subscription_id: subZero.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date(Date.now() - 60_000),
        })

        const zeroResult = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycleZero.id,
            trigger_type: "scheduler",
          },
        })

        expect(zeroResult.result.renewal_cycle.status).toBe(
          RenewalCycleStatus.SUCCEEDED
        )
        expect(mockCreatePaymentSessionsRun).not.toHaveBeenCalled()

        const zeroOrder = await loadOrderDetails(
          container,
          zeroResult.result.generated_order_id as string
        )
        expect(Number(zeroOrder.order.total)).toBe(0)
        expect(Number(zeroOrder.order.discount_total)).toBe(10)
        expect(Number(zeroOrder.summaryTotals?.current_order_total)).toBe(0)
      })

      it("computes percentage discount against multi-quantity line gross total", async () => {
        const container = getContainer()
        const customer = await createCustomer(container, {
          email: "multi-qty@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "50 EUR Bag",
              sku: `SKU-QTY-${Date.now()}`,
              size_value: "500g",
              amount: 50,
            },
          ],
        })
        const variant = env.product.variants[0]
        const cart = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "multi-qty@example.com",
          country_code: "de",
          variant_id: variant.id,
          quantity: 3,
        })

        const subscription = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart.id,
          product_id: env.product.id,
          variant_id: variant.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: new Date(Date.now() - 60_000),
          pricing_snapshot: {
            discount_type: "percentage",
            discount_value: 20,
            label: "20% off",
          },
          payment_context: buildPaymentContext("pm_qty"),
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date(Date.now() - 60_000),
        })

        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "eur",
        })

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        const { order, summaryTotals } = await loadOrderDetails(
          container,
          result.generated_order_id as string
        )

        expect(Number(order.original_total)).toBe(150)
        expect(Number(order.discount_total)).toBe(30)
        expect(Number(order.total)).toBe(120)
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 120 }),
          expect.anything()
        )
        expect(Number(summaryTotals?.current_order_total)).toBe(120)
      })

      it("leaves catalog prices untouched when pricing_snapshot is null and is idempotent when re-run", async () => {
        const container = getContainer()
        const customer = await createCustomer(container, {
          email: "null-and-idempotent@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "Standard Bag",
              sku: `SKU-IDEMP-${Date.now()}`,
              size_value: "Standard",
              amount: 100,
            },
          ],
        })
        const variant = env.product.variants[0]

        // 5. pricing_snapshot: null -> no discount applied
        const cartNull = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "null-and-idempotent@example.com",
          country_code: "de",
          variant_id: variant.id,
        })
        const subNull = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cartNull.id,
          product_id: env.product.id,
          variant_id: variant.id,
          status: SubscriptionStatus.ACTIVE,
          next_renewal_at: new Date(Date.now() - 60_000),
          pricing_snapshot: null,
          payment_context: buildPaymentContext("pm_null"),
        })
        const cycleNull = await createRenewalCycleSeed(container, {
          subscription_id: subNull.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date(Date.now() - 60_000),
        })

        setupPaymentExecution(container, { currency_code: "eur" })

        const nullResult = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycleNull.id,
            trigger_type: "scheduler",
          },
        })
        const loadedNullOrder = await loadOrderDetails(
          container,
          nullResult.result.generated_order_id as string
        )
        expect(Number(loadedNullOrder.order.total)).toBe(100)
        expect(Number(loadedNullOrder.order.discount_total)).toBe(0)
        expect(
          loadedNullOrder.order.items[0].adjustments?.filter(
            (adj) => adj.code === "subscription_discount"
          ) ?? []
        ).toHaveLength(0)

        // 6. Idempotency: applying discount repeatedly does not duplicate adjustment
        const snapshot10: SubscriptionPricingSnapshot = {
          discount_type: "percentage",
          discount_value: 10,
          label: "10% off",
        }
        await applySubscriptionDiscountToRenewalOrder(
          container,
          loadedNullOrder.order.id,
          snapshot10
        )
        await applySubscriptionDiscountToRenewalOrder(
          container,
          loadedNullOrder.order.id,
          snapshot10
        )

        const afterTwice = await loadOrderDetails(
          container,
          loadedNullOrder.order.id
        )
        expect(
          afterTwice.order.items[0].adjustments?.filter(
            (adj) => adj.code === "subscription_discount"
          ) ?? []
        ).toHaveLength(1)
        expect(Number(afterTwice.order.total)).toBe(90)
        expect(Number(afterTwice.summaryTotals?.current_order_total)).toBe(90)
      })

      it("recomputes pricing_snapshot on pending plan changes (new discount and clear to null)", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const customer = await createCustomer(container, {
          email: "plan-change@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "Small 100 EUR",
              sku: `SKU-PC-100-${Date.now()}`,
              size_value: "Small",
              amount: 100,
            },
            {
              title: "Large 200 EUR",
              sku: `SKU-PC-200-${Date.now()}`,
              size_value: "Large",
              amount: 200,
            },
          ],
        })
        const smallVariant = env.product.variants.find(
          (variant) => variant.title === "Small 100 EUR"
        )!
        const largeVariant = env.product.variants.find(
          (variant) => variant.title === "Large 200 EUR"
        )!

        await createPlanOfferSeed(container, {
          scope: PlanOfferScope.PRODUCT,
          product_id: env.product.id,
          is_enabled: true,
          allowed_frequencies: [
            { interval: PlanOfferFrequencyInterval.MONTH, value: 1 },
            { interval: PlanOfferFrequencyInterval.MONTH, value: 3 },
            { interval: PlanOfferFrequencyInterval.WEEK, value: 2 },
          ],
          discount_per_frequency: [
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 1,
              discount_type: PlanOfferDiscountType.PERCENTAGE,
              discount_value: 10,
            },
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 3,
              discount_type: PlanOfferDiscountType.PERCENTAGE,
              discount_value: 20,
            },
            // Intentionally no discount configured for WEEK / 2
          ],
        })

        // 7a. Plan change from 1 month (10%) -> 3 months + large variant (20% off 200 = 40 off, total 160)
        const cartA = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "plan-change@example.com",
          country_code: "de",
          variant_id: smallVariant.id,
        })
        const scheduledA = new Date(Date.now() - 60_000)
        const subA = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cartA.id,
          product_id: env.product.id,
          variant_id: smallVariant.id,
          status: SubscriptionStatus.ACTIVE,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: scheduledA,
          pricing_snapshot: {
            discount_type: "percentage",
            discount_value: 10,
            label: "10% off",
          },
          payment_context: buildPaymentContext("pm_pc_a"),
        })
        await subscriptionModule.updateSubscriptions({
          id: subA.id,
          pending_update_data: {
            variant_id: largeVariant.id,
            variant_title: largeVariant.title,
            sku: largeVariant.sku ?? null,
            frequency_interval: SubscriptionFrequencyInterval.MONTH,
            frequency_value: 3,
            effective_at: new Date(Date.now() - 120_000).toISOString(),
            requested_at: new Date(Date.now() - 180_000).toISOString(),
            requested_by: "cus_test",
          },
        })
        const cycleA = await createRenewalCycleSeed(container, {
          subscription_id: subA.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: scheduledA,
        })

        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "eur",
        })

        const resA = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycleA.id,
            trigger_type: "scheduler",
          },
        })

        const orderA = await loadOrderDetails(
          container,
          resA.result.generated_order_id as string
        )
        expect(Number(orderA.order.original_total)).toBe(200)
        expect(Number(orderA.order.discount_total)).toBe(40)
        expect(Number(orderA.order.total)).toBe(160)
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 160 }),
          expect.anything()
        )

        const updatedSubA = await subscriptionModule.retrieveSubscription(subA.id)
        expect(updatedSubA.variant_id).toBe(largeVariant.id)
        expect(updatedSubA.frequency_value).toBe(3)
        expect(updatedSubA.pricing_snapshot).toEqual({
          discount_type: "percentage",
          discount_value: 20,
          label: "20% off",
        })
        expect(updatedSubA.pending_update_data).toBeNull()

        // 7b. Plan change to cadence with no discount -> clears pricing_snapshot to null
        const cycleB = await createRenewalCycleSeed(container, {
          subscription_id: subA.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date(Date.now() - 30_000),
        })
        await subscriptionModule.updateSubscriptions({
          id: subA.id,
          pending_update_data: {
            variant_id: smallVariant.id,
            variant_title: smallVariant.title,
            sku: smallVariant.sku ?? null,
            frequency_interval: SubscriptionFrequencyInterval.WEEK,
            frequency_value: 2,
            effective_at: new Date(Date.now() - 60_000).toISOString(),
            requested_at: new Date(Date.now() - 90_000).toISOString(),
            requested_by: "cus_test",
          },
        })

        const resB = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycleB.id,
            trigger_type: "scheduler",
          },
        })

        const orderB = await loadOrderDetails(
          container,
          resB.result.generated_order_id as string
        )
        expect(Number(orderB.order.original_total)).toBe(100)
        expect(Number(orderB.order.discount_total)).toBe(0)
        expect(Number(orderB.order.total)).toBe(100)

        const updatedSubB = await subscriptionModule.retrieveSubscription(subA.id)
        expect(updatedSubB.frequency_interval).toBe(
          SubscriptionFrequencyInterval.WEEK
        )
        expect(updatedSubB.frequency_value).toBe(2)
        expect(updatedSubB.pricing_snapshot).toBeNull()
        expect(updatedSubB.pending_update_data).toBeNull()
      })

      it("preserves the discounted renewal order across dunning failure and updates pricing_snapshot on dunning recovery", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)

        const customer = await createCustomer(container, {
          email: "dunning-discount-recovery@example.com",
        })
        const env = await seedCatalogEnvironment(container, {
          country_code: "de",
          currency_code: "eur",
          is_tax_inclusive: true,
          tax_rate: 23,
          tax_name: "VAT",
          tax_code: "VAT23",
          variants: [
            {
              title: "Standard 100 EUR",
              sku: `SKU-DUN-${Date.now()}`,
              size_value: "Standard",
              amount: 100,
            },
          ],
        })
        const variant = env.product.variants[0]

        await createPlanOfferSeed(container, {
          scope: PlanOfferScope.PRODUCT,
          product_id: env.product.id,
          is_enabled: true,
          allowed_frequencies: [
            { interval: PlanOfferFrequencyInterval.MONTH, value: 1 },
            { interval: PlanOfferFrequencyInterval.MONTH, value: 3 },
          ],
          discount_per_frequency: [
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 1,
              discount_type: PlanOfferDiscountType.PERCENTAGE,
              discount_value: 10,
            },
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 3,
              discount_type: PlanOfferDiscountType.PERCENTAGE,
              discount_value: 25,
            },
          ],
        })

        const cart = await createSourceCart(container, {
          region_id: env.region.id,
          sales_channel_id: env.salesChannel.id,
          currency_code: "eur",
          customer_id: customer.id,
          email: "dunning-discount-recovery@example.com",
          country_code: "de",
          variant_id: variant.id,
        })
        const scheduledFor = new Date(Date.now() - 60_000)
        const subscription = await createSubscriptionSeed(container, {
          customer_id: customer.id,
          cart_id: cart.id,
          product_id: env.product.id,
          variant_id: variant.id,
          status: SubscriptionStatus.ACTIVE,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: scheduledFor,
          pricing_snapshot: {
            discount_type: "percentage",
            discount_value: 10,
            label: "10% off",
          },
          payment_context: buildPaymentContext("pm_dun"),
        })
        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          pending_update_data: {
            variant_id: variant.id,
            variant_title: variant.title,
            sku: variant.sku ?? null,
            frequency_interval: SubscriptionFrequencyInterval.MONTH,
            frequency_value: 3,
            effective_at: new Date(Date.now() - 120_000).toISOString(),
            requested_at: new Date(Date.now() - 180_000).toISOString(),
            requested_by: "cus_test",
          },
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: scheduledFor,
        })

        // Attempt 1 fails on payment authorization after creating the discounted order
        setupPaymentExecution(container, {
          currency_code: "eur",
          authorizeShouldFail: true,
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("Card declined"),
        })

        const failedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        expect(failedCycle.status).toBe(RenewalCycleStatus.FAILED)
        expect(failedCycle.generated_order_id).toBeTruthy()
        expect(
          (failedCycle.metadata as Record<string, unknown> | null)
            ?.applied_pricing_snapshot
        ).toEqual({
          discount_type: "percentage",
          discount_value: 25,
          label: "25% off",
        })

        const orderId = failedCycle.generated_order_id as string
        const failedOrderDetails = await loadOrderDetails(container, orderId)
        expect(Number(failedOrderDetails.order.total)).toBe(75)
        expect(
          Number(failedOrderDetails.summaryTotals?.current_order_total)
        ).toBe(75)

        const dunningCases = await dunningModule.listDunningCases({
          renewal_cycle_id: cycle.id,
        })
        expect(dunningCases).toHaveLength(1)
        const dunningCase = dunningCases[0]

        // Dunning retry succeeds and closes the cycle + applies new pricing_snapshot
        jest.restoreAllMocks()
        const { captureSpy } = setupPaymentExecution(container, {
          currency_code: "eur",
          authorizeShouldFail: false,
        })

        const recoveryResult = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
          },
        })

        expect(recoveryResult.result.outcome).toBe("recovered")
        expect(captureSpy).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 75 }),
          expect.anything()
        )

        const closedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        expect(closedCycle.status).toBe(RenewalCycleStatus.SUCCEEDED)
        expect(closedCycle.generated_order_id).toBeTruthy()

        const recoveredOrder = await loadOrderDetails(
          container,
          closedCycle.generated_order_id!
        )
        const recoveredCaptureTx = recoveredOrder.order.transactions?.find(
          (tx) => tx.reference === "capture"
        )
        expect(recoveredCaptureTx).toBeDefined()
        expect(Number(recoveredCaptureTx?.amount)).toBe(75)
        expect(Number(recoveredOrder.summaryTotals?.paid_total)).toBe(75)
        expect(Number(recoveredOrder.summaryTotals?.pending_difference)).toBe(0)

        const recoveredSubscription =
          await subscriptionModule.retrieveSubscription(subscription.id)
        expect(recoveredSubscription.status).toBe(SubscriptionStatus.ACTIVE)
        expect(recoveredSubscription.frequency_value).toBe(3)
        expect(recoveredSubscription.pricing_snapshot).toEqual({
          discount_type: "percentage",
          discount_value: 25,
          label: "25% off",
        })
        expect(recoveredSubscription.pending_update_data).toBeNull()
      })
    })
  },
})
