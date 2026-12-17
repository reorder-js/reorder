import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import type {
  IEventBusModuleService,
  IOrderModuleService,
  IPaymentModuleService,
  IPricingModuleService,
  ISalesChannelModuleService,
  MedusaContainer,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  Modules,
  PaymentEvents,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"
import {
  createCartWorkflow,
  createProductsWorkflow,
  createRegionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { DUNNING_MODULE } from "../../src/modules/dunning"
import type DunningModuleService from "../../src/modules/dunning/service"
import { DunningAttemptStatus, DunningCaseStatus } from "../../src/modules/dunning/types"
import { RENEWAL_MODULE } from "../../src/modules/renewal"
import type RenewalModuleService from "../../src/modules/renewal/service"
import { RenewalCycleStatus } from "../../src/modules/renewal/types"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import {
  SubscriptionFrequencyInterval,
  SubscriptionStatus,
} from "../../src/modules/subscription/types"
import { processRenewalCycleWorkflow } from "../../src/workflows/process-renewal-cycle"
import { runDunningRetryWorkflow } from "../../src/workflows/run-dunning-retry"
import { createRenewalCycleSeed } from "../helpers/renewal-fixtures"
import {
  createAdminAuthHeaders,
  createCustomer,
  createSubscriptionSeed,
} from "../helpers/subscription-fixtures"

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

type PaymentModuleWithProviderService = IPaymentModuleService & {
  paymentProviderService_: {
    authorizePayment: (
      providerId: string,
      input: Record<string, unknown>
    ) => Promise<{ data: Record<string, unknown>; status: PaymentSessionStatus }>
    capturePayment: (
      providerId: string,
      input: Record<string, unknown>
    ) => Promise<{ data: Record<string, unknown> }>
  }
}

type CapturedOrderGraphRecord = {
  id: string
  version: number
  total: number | string
  transactions?: Array<{
    id: string
    amount: number | string
    reference: string | null
    reference_id: string | null
  }> | null
  payment_collections?: Array<{
    id: string
    amount: number | string
    payments?: Array<{
      id: string
      amount: number | string
      captures?: Array<{
        id: string
        amount: number | string
      }> | null
    }> | null
  }> | null
}

async function seedRenewalFixture(
  container: MedusaContainer,
  options: {
    reference: string
    email: string
    sku: string
    amount: number
  }
) {
  const salesChannelModule = container.resolve<ISalesChannelModuleService>(
    Modules.SALES_CHANNEL
  )
  const salesChannel = await salesChannelModule.createSalesChannels({
    name: `Capture Channel ${options.reference}`,
  })

  const { result: regions } = await createRegionsWorkflow(container).run({
    input: {
      regions: [
        {
          name: `Region ${options.reference}`,
          currency_code: "eur",
          countries: ["de"],
          automatic_taxes: false,
          is_tax_inclusive: true,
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

  const pricingModule = container.resolve<IPricingModuleService>(
    Modules.PRICING
  )
  const existingPreferences = await pricingModule.listPricePreferences({
    attribute: "currency_code",
    value: "eur",
  })

  if (!existingPreferences.length) {
    await pricingModule.createPricePreferences({
      attribute: "currency_code",
      value: "eur",
      is_tax_inclusive: true,
    })
  }

  const { result: products } = await createProductsWorkflow(container).run({
    input: {
      products: [
        {
          title: `Product ${options.reference}`,
          status: "published",
          options: [{ title: "Size", values: ["Standard"] }],
          sales_channels: [{ id: salesChannel.id }],
          variants: [
            {
              title: "Standard",
              sku: options.sku,
              manage_inventory: false,
              options: { Size: "Standard" },
              prices: [{ amount: options.amount, currency_code: "eur" }],
            },
          ],
        },
      ],
    },
  })
  const product = products[0]
  const variant = product.variants[0]
  const customer = await createCustomer(container, { email: options.email })

  const { result: cart } = await createCartWorkflow(container).run({
    input: {
      region_id: region.id,
      sales_channel_id: salesChannel.id,
      currency_code: "eur",
      customer_id: customer.id,
      email: options.email,
      shipping_address: {
        first_name: "Jan",
        last_name: "Kowalski",
        address_1: "Testowa 1",
        city: "Berlin",
        postal_code: "10115",
        country_code: "de",
      },
      items: [{ variant_id: variant.id, quantity: 1 }],
    },
  })

  const subscription = await createSubscriptionSeed(container, {
    reference: options.reference,
    status: SubscriptionStatus.ACTIVE,
    customer_id: customer.id,
    cart_id: cart.id,
    product_id: product.id,
    variant_id: variant.id,
    frequency_interval: SubscriptionFrequencyInterval.MONTH,
    frequency_value: 1,
    customer_snapshot: {
      email: options.email,
      full_name: "Jan Kowalski",
    },
    product_snapshot: {
      product_id: product.id,
      product_title: product.title,
      variant_id: variant.id,
      variant_title: variant.title,
      sku: variant.sku ?? null,
    },
    pricing_snapshot: null,
    payment_context: {
      payment_provider_id: "pp_system_default",
      source_payment_collection_id: null,
      source_payment_session_id: null,
      payment_method_reference: "pm_system_saved_card",
      customer_payment_reference: null,
    },
  })

  const cycle = await createRenewalCycleSeed(container, {
    subscription_id: subscription.id,
    status: RenewalCycleStatus.SCHEDULED,
    scheduled_for: new Date("2026-03-01T10:00:00.000Z"),
  })

  return { subscription, cycle }
}

async function loadCapturedOrder(container: MedusaContainer, orderId: string) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const orderModule = container.resolve<OrderModuleWithSummaries>(Modules.ORDER)

  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "version",
      "total",
      "transactions.id",
      "transactions.amount",
      "transactions.reference",
      "transactions.reference_id",
      "payment_collections.id",
      "payment_collections.amount",
      "payment_collections.payments.id",
      "payment_collections.payments.amount",
      "payment_collections.payments.captures.id",
      "payment_collections.payments.captures.amount",
    ],
    filters: {
      id: [orderId],
    },
  })

  const order = (data as CapturedOrderGraphRecord[])[0]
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
    describe("renewal and dunning capturePaymentWorkflow integration", () => {
      beforeEach(() => {
        jest.restoreAllMocks()
        jest.clearAllMocks()
      })

      it("creates a capture order transaction, updates order_summary, and emits payment.captured on renewal", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const eventBus = container.resolve<IEventBusModuleService>(
          Modules.EVENT_BUS
        )
        const emitSpy = jest.spyOn(eventBus, "emit")

        const { cycle } = await seedRenewalFixture(container, {
          reference: "SUB-CAP-REN-001",
          email: "cap-ren@example.com",
          sku: "CAP-REN-001",
          amount: 100,
        })

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        expect(result.renewal_cycle.status).toBe(RenewalCycleStatus.SUCCEEDED)
        expect(result.renewal_cycle.generated_order_id).toBeTruthy()

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const orderId = updatedCycle.generated_order_id!
        const { order, summaryTotals } = await loadCapturedOrder(
          container,
          orderId
        )

        const payments = order.payment_collections?.[0]?.payments ?? []
        expect(payments).toHaveLength(1)
        const captures = payments[0]?.captures ?? []
        expect(captures).toHaveLength(1)

        const captureId = captures[0]!.id
        expect(order.transactions).toHaveLength(1)
        expect(order.transactions?.[0]).toMatchObject({
          reference: "capture",
          reference_id: captureId,
        })
        expect(Number(order.transactions?.[0]?.amount)).toBe(100)

        expect(Number(summaryTotals?.paid_total)).toBe(100)
        expect(Number(summaryTotals?.pending_difference)).toBe(0)

        const adminOrderRes = await api.get(`/admin/orders/${orderId}`, {
          headers,
        })
        expect(adminOrderRes.status).toBe(200)
        expect(adminOrderRes.data.order.payment_status).toBe("captured")

        const emittedCaptureEvent = emitSpy.mock.calls.find(([payload]) => {
          const items = Array.isArray(payload) ? payload : [payload]
          return items.some(
            (event) =>
              event?.name === PaymentEvents.CAPTURED &&
              (event.data as { id?: string } | undefined)?.id === payments[0]!.id
          )
        })
        expect(emittedCaptureEvent).toBeDefined()
      })

      it("creates a capture order transaction, updates order_summary, and emits payment.captured on dunning recovery", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const paymentModule =
          container.resolve<PaymentModuleWithProviderService>(Modules.PAYMENT)
        const eventBus = container.resolve<IEventBusModuleService>(
          Modules.EVENT_BUS
        )

        const { cycle } = await seedRenewalFixture(container, {
          reference: "SUB-CAP-DUN-001",
          email: "cap-dun@example.com",
          sku: "CAP-DUN-001",
          amount: 120,
        })

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockRejectedValueOnce(new Error("insufficient_funds"))

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("insufficient_funds"),
        })

        const dunningCases = await dunningModule.listDunningCases({
          renewal_cycle_id: cycle.id,
        })
        expect(dunningCases).toHaveLength(1)
        const dunningCase = dunningCases[0]!
        expect(dunningCase.renewal_order_id).toBeTruthy()

        jest.restoreAllMocks()
        const emitSpy = jest.spyOn(eventBus, "emit")

        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
          },
        })

        expect(result.outcome).toBe("recovered")

        const closedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        expect(closedCycle.status).toBe(RenewalCycleStatus.SUCCEEDED)

        const orderId = dunningCase.renewal_order_id!
        const { order, summaryTotals } = await loadCapturedOrder(
          container,
          orderId
        )

        const payments = order.payment_collections?.[0]?.payments ?? []
        expect(payments).toHaveLength(1)
        const captures = payments[0]?.captures ?? []
        expect(captures).toHaveLength(1)

        const captureId = captures[0]!.id
        expect(order.transactions).toHaveLength(1)
        expect(order.transactions?.[0]).toMatchObject({
          reference: "capture",
          reference_id: captureId,
        })
        expect(Number(order.transactions?.[0]?.amount)).toBe(120)

        expect(Number(summaryTotals?.paid_total)).toBe(120)
        expect(Number(summaryTotals?.pending_difference)).toBe(0)

        const adminOrderRes = await api.get(`/admin/orders/${orderId}`, {
          headers,
        })
        expect(adminOrderRes.status).toBe(200)
        expect(adminOrderRes.data.order.payment_status).toBe("captured")

        const emittedCaptureEvent = emitSpy.mock.calls.find(([payload]) => {
          const items = Array.isArray(payload) ? payload : [payload]
          return items.some(
            (event) =>
              event?.name === PaymentEvents.CAPTURED &&
              (event.data as { id?: string } | undefined)?.id === payments[0]!.id
          )
        })
        expect(emittedCaptureEvent).toBeDefined()
      })

      it("handles auto-capture providers without double-capturing and still writes one capture order transaction", async () => {
        const container = getContainer()
        const paymentModule =
          container.resolve<PaymentModuleWithProviderService>(Modules.PAYMENT)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const eventBus = container.resolve<IEventBusModuleService>(
          Modules.EVENT_BUS
        )

        const { cycle } = await seedRenewalFixture(container, {
          reference: "SUB-CAP-AUTO-001",
          email: "cap-auto@example.com",
          sku: "CAP-AUTO-001",
          amount: 140,
        })

        jest
          .spyOn(paymentModule.paymentProviderService_, "authorizePayment")
          .mockResolvedValue({
            data: { intent_id: "pi_autocaptured_1" },
            status: PaymentSessionStatus.CAPTURED,
          })
        const providerCaptureSpy = jest.spyOn(
          paymentModule.paymentProviderService_,
          "capturePayment"
        )
        const emitSpy = jest.spyOn(eventBus, "emit")

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        expect(result.renewal_cycle.status).toBe(RenewalCycleStatus.SUCCEEDED)
        expect(providerCaptureSpy).not.toHaveBeenCalled()

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const { order, summaryTotals } = await loadCapturedOrder(
          container,
          updatedCycle.generated_order_id!
        )

        const payments = order.payment_collections?.[0]?.payments ?? []
        expect(payments).toHaveLength(1)
        const captures = payments[0]?.captures ?? []
        expect(captures).toHaveLength(1)

        expect(order.transactions).toHaveLength(1)
        expect(order.transactions?.[0]).toMatchObject({
          reference: "capture",
          reference_id: captures[0]!.id,
        })
        expect(Number(order.transactions?.[0]?.amount)).toBe(140)
        expect(Number(summaryTotals?.paid_total)).toBe(140)
        expect(Number(summaryTotals?.pending_difference)).toBe(0)

        const emittedCaptureEvent = emitSpy.mock.calls.find(([payload]) => {
          const items = Array.isArray(payload) ? payload : [payload]
          return items.some(
            (event) =>
              event?.name === PaymentEvents.CAPTURED &&
              (event.data as { id?: string } | undefined)?.id === payments[0]!.id
          )
        })
        expect(emittedCaptureEvent).toBeDefined()
      })

      it("escalates capture workflow failures to dunning on renewal and preserves error details on dunning retry", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const paymentModule =
          container.resolve<PaymentModuleWithProviderService>(Modules.PAYMENT)

        const { subscription, cycle } = await seedRenewalFixture(container, {
          reference: "SUB-CAP-FAIL-001",
          email: "cap-fail@example.com",
          sku: "CAP-FAIL-001",
          amount: 95,
        })

        jest
          .spyOn(paymentModule.paymentProviderService_, "capturePayment")
          .mockRejectedValueOnce(new Error("Capture gateway timeout"))

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("Capture gateway timeout"),
        })

        const failedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        expect(failedCycle.status).toBe(RenewalCycleStatus.FAILED)

        const updatedSubscription =
          await subscriptionModule.retrieveSubscription(subscription.id)
        expect(updatedSubscription.status).toBe(SubscriptionStatus.PAST_DUE)

        const dunningCases = await dunningModule.listDunningCases({
          renewal_cycle_id: cycle.id,
        })
        expect(dunningCases).toHaveLength(1)
        const dunningCase = dunningCases[0]!
        expect(dunningCase.renewal_order_id).toBeTruthy()

        const { order, summaryTotals } = await loadCapturedOrder(
          container,
          dunningCase.renewal_order_id!
        )
        expect(order.transactions ?? []).toHaveLength(0)
        expect(Number(summaryTotals?.paid_total ?? 0)).toBe(0)

        jest.restoreAllMocks()

        const captureError = Object.assign(
          new Error("Card expired during capture"),
          { code: "expired_card" }
        )
        jest
          .spyOn(paymentModule.paymentProviderService_, "capturePayment")
          .mockRejectedValueOnce(captureError)

        const { result: retryResult } = await runDunningRetryWorkflow(
          container
        ).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
          },
        })

        expect(retryResult.outcome).toBe("unrecovered")

        const updatedCase = await dunningModule.retrieveDunningCase(
          dunningCase.id
        )
        expect(updatedCase.status).toBe(DunningCaseStatus.UNRECOVERED)
        expect(updatedCase.last_payment_error_message).toContain(
          "Card expired during capture"
        )

        const attempts = await dunningModule.listDunningAttempts({
          dunning_case_id: dunningCase.id,
        })
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toMatchObject({
          status: DunningAttemptStatus.FAILED,
          error_message: expect.stringContaining("Card expired during capture"),
        })
      })
    })
  },
})

jest.setTimeout(60 * 1000)
