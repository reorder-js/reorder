import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import { IPaymentModuleService } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { DUNNING_MODULE } from "../../src/modules/dunning"
import type DunningModuleService from "../../src/modules/dunning/service"
import { DunningCaseStatus } from "../../src/modules/dunning/types"
import { RENEWAL_MODULE } from "../../src/modules/renewal"
import type RenewalModuleService from "../../src/modules/renewal/service"
import {
  RenewalAttemptStatus,
  RenewalCycleStatus,
} from "../../src/modules/renewal/types"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import { SubscriptionStatus } from "../../src/modules/subscription/types"
import { listDueRenewalCyclesForProcessing } from "../../src/modules/renewal/utils/scheduler-query"
import {
  forceRenewalCycleWorkflow,
  processRenewalCycleWorkflow,
  runDunningRetryWorkflow,
} from "../../src/workflows"
import { createRenewalCycleSeed, createSubscriptionSeed } from "../helpers/renewal-fixtures"

const mockCreateOrderRun = jest.fn()
const mockCreateOrUpdateOrderPaymentCollectionRun = jest.fn()
const mockCreatePaymentSessionsRun = jest.fn()
const mockCapturePaymentRun = jest.fn()

jest.mock("@medusajs/medusa/core-flows", () => {
  const actual = jest.requireActual("@medusajs/medusa/core-flows")

  return {
    ...actual,
    createOrderWorkflow: () => ({
      run: mockCreateOrderRun,
    }),
    createOrUpdateOrderPaymentCollectionWorkflow: () => ({
      run: mockCreateOrUpdateOrderPaymentCollectionRun,
    }),
    createPaymentSessionsWorkflow: () => ({
      run: mockCreatePaymentSessionsRun,
    }),
    capturePaymentWorkflow: () => ({
      run: mockCapturePaymentRun,
    }),
  }
})

type PreparedFailureResult = {
  subscription: Awaited<ReturnType<typeof createSubscriptionSeed>>
  cycle: Awaited<ReturnType<typeof createRenewalCycleSeed>>
  dunningCase: {
    id: string
    subscription_id: string
    renewal_cycle_id: string
    renewal_order_id: string | null
    status: DunningCaseStatus
  }
}

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ getContainer }) => {
    describe("dunning smoke-check with renewals and subscriptions", () => {
      beforeEach(() => {
        jest.restoreAllMocks()
        jest.clearAllMocks()
        mockCapturePaymentRun.mockImplementation(
          async ({ input }: { input: { payment_id: string; amount?: unknown } }) => ({
            result: { id: input.payment_id, amount: input.amount },
          })
        )
      })

      async function prepareQualifyingFailedRenewal(
        reference: string,
        options?: {
          paymentFailure?: Error
          orderId?: string
        }
      ): Promise<PreparedFailureResult> {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const query = container.resolve<any>(ContainerRegistrationKeys.QUERY)
        const paymentModule =
          container.resolve<IPaymentModuleService>(Modules.PAYMENT)
        const originalGraph = query.graph.bind(query)
        const orderId = options?.orderId ?? `ord_${reference}`

        const subscription = await createSubscriptionSeed(container, {
          reference,
          status: SubscriptionStatus.ACTIVE,
          cart_id: `cart_${reference}`,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          scheduled_for: new Date("2026-04-20T10:00:00.000Z"),
        })

        jest.spyOn(query, "graph").mockImplementation(async (input: any) => {
          const ids = Array.isArray(input?.filters?.id)
            ? input.filters.id
            : [input?.filters?.id].filter(Boolean)

          if (input.entity === "cart" && ids.includes(subscription.cart_id)) {
            return {
              data: [
                {
                  id: subscription.cart_id,
                  region_id: "reg_test",
                  sales_channel_id: "sc_test",
                  currency_code: "pln",
                  email: "customer@example.com",
                  customer_id: subscription.customer_id,
                  shipping_address: subscription.shipping_address,
                  billing_address: subscription.shipping_address,
                  items: [
                    {
                      title: "Subscription Product",
                      quantity: 1,
                      variant_id: subscription.variant_id,
                      variant_title: subscription.product_snapshot.variant_title,
                      variant_sku: subscription.product_snapshot.sku,
                      requires_shipping: true,
                      is_discountable: true,
                    },
                  ],
                  shipping_methods: [],
                },
              ],
            }
          }

          if (input.entity === "order" && ids.includes(orderId)) {
            return {
              data: [{ id: orderId, total: 129 }],
            }
          }

          return originalGraph(input)
        })

        mockCreateOrderRun.mockResolvedValue({
          result: { id: orderId },
        })
        mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
          result: [{ id: `paycol_${reference}` }],
        })
        mockCreatePaymentSessionsRun.mockResolvedValue({
          result: { id: `payses_${reference}`, context: {}, status: "pending" },
        })

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockRejectedValue(
            options?.paymentFailure ?? new Error("Card declined during renewal")
          )

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("declined"),
        })

        const dunningCases = await dunningModule.listDunningCases({
          subscription_id: subscription.id,
        } as any)

        expect(dunningCases).toHaveLength(1)

        return {
          subscription,
          cycle,
          dunningCase: dunningCases[0] as PreparedFailureResult["dunningCase"],
        }
      }

      it("starts dunning from a qualifying failed renewal payment", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

        const { subscription, cycle, dunningCase } =
          await prepareQualifyingFailedRenewal("SUB-DUN-SMOKE-001")

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const attempts = await renewalModule.listRenewalAttempts({
          renewal_cycle_id: cycle.id,
        } as any)
        const updatedSubscription = await subscriptionModule.retrieveSubscription(
          subscription.id
        )

        expect(updatedCycle).toMatchObject({
          id: cycle.id,
          status: RenewalCycleStatus.FAILED,
          generated_order_id: dunningCase.renewal_order_id,
        })
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toMatchObject({
          renewal_cycle_id: cycle.id,
          status: RenewalAttemptStatus.FAILED,
          order_id: dunningCase.renewal_order_id,
        })
        expect(updatedSubscription.status).toEqual(SubscriptionStatus.PAST_DUE)
        expect(dunningCase).toMatchObject({
          subscription_id: subscription.id,
          renewal_cycle_id: cycle.id,
          status: DunningCaseStatus.RETRY_SCHEDULED,
        })
      })

      it("recovers the case and restores the subscription after payment retry succeeds", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const paymentModule =
          container.resolve<IPaymentModuleService>(Modules.PAYMENT)

        const { subscription, dunningCase } =
          await prepareQualifyingFailedRenewal("SUB-DUN-SMOKE-002")

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockResolvedValue({ id: "pay_smoke_recovered", amount: 129 } as any)
        jest
          .spyOn(paymentModule, "capturePayment")
          .mockResolvedValue({ id: "pay_smoke_recovered" } as any)
        mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
          result: { id: "paycol_smoke_recovered" },
        })

        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
            triggered_by: "smoke_test",
          },
        })

        const updatedCase = await dunningModule.retrieveDunningCase(dunningCase.id)
        const updatedSubscription = await subscriptionModule.retrieveSubscription(
          subscription.id
        )

        expect(result).toMatchObject({
          dunning_case_id: dunningCase.id,
          outcome: "recovered",
          subscription_status: SubscriptionStatus.ACTIVE,
        })
        expect(updatedCase).toMatchObject({
          id: dunningCase.id,
          status: DunningCaseStatus.RECOVERED,
          recovery_reason: "payment_recovered",
        })
        expect(updatedSubscription.status).toEqual(SubscriptionStatus.ACTIVE)
      })

      it("prevents scheduler and force-run from re-running failed cycles while dunning owns them, after recovery, or after unrecovered closure", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const paymentModule =
          container.resolve<IPaymentModuleService>(Modules.PAYMENT)
        const link = container.resolve<any>(ContainerRegistrationKeys.LINK)
        const schedulerNow = new Date("2026-04-21T00:00:00.000Z")

        const { subscription, cycle, dunningCase } =
          await prepareQualifyingFailedRenewal("SUB-DUN-SMOKE-004")

        expect(mockCreateOrderRun).toHaveBeenCalledTimes(1)

        // Links are created right after order generation even on initial failure.
        const initialRenewalLinks = await link.list({
          [RENEWAL_MODULE]: { renewal_cycle_id: cycle.id },
          [Modules.ORDER]: { order_id: dunningCase.renewal_order_id! },
        })
        const initialSubscriptionLinks = await link.list({
          [SUBSCRIPTION_MODULE]: { subscription_id: subscription.id },
          [Modules.ORDER]: { order_id: dunningCase.renewal_order_id! },
        })
        expect(initialRenewalLinks).toHaveLength(1)
        expect(initialSubscriptionLinks).toHaveLength(1)

        // Cycle is failed and due, but skipped while dunning owns it.
        const beforeRecovery = await listDueRenewalCyclesForProcessing(container, {
          limit: 50,
          offset: 0,
          now: schedulerNow,
        })
        expect(beforeRecovery.cycles.map((record) => record.id)).not.toContain(
          cycle.id
        )

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockResolvedValue({ id: "pay_smoke_no_double", amount: 129 } as any)
        jest
          .spyOn(paymentModule, "capturePayment")
          .mockResolvedValue({ id: "pay_smoke_no_double" } as any)
        mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
          result: { id: "paycol_smoke_no_double" },
        })

        await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
            triggered_by: "smoke_test",
          },
        })

        const recoveredCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const recoveredSubscription = await subscriptionModule.retrieveSubscription(
          subscription.id
        )

        expect(recoveredCycle).toMatchObject({
          status: RenewalCycleStatus.SUCCEEDED,
          generated_order_id: dunningCase.renewal_order_id,
          last_error: null,
        })
        expect(
          new Date(recoveredSubscription.next_renewal_at as Date).getTime()
        ).toBeGreaterThan(new Date(cycle.scheduled_for).getTime())

        const afterRecovery = await listDueRenewalCyclesForProcessing(container, {
          limit: 50,
          offset: 0,
          now: schedulerNow,
        })
        expect(afterRecovery.cycles.map((record) => record.id)).not.toContain(
          cycle.id
        )
        expect(mockCreateOrderRun).toHaveBeenCalledTimes(1)

        // Unrecovered closure must also stay excluded from scheduler and force-run.
        jest.restoreAllMocks()

        const { cycle: unrecoveredCycle, dunningCase: unrecoveredCase } =
          await prepareQualifyingFailedRenewal("SUB-DUN-SMOKE-005")

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockRejectedValue(new Error("Card expired during dunning"))
        mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
          result: { id: "paycol_smoke_unrec" },
        })

        await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: unrecoveredCase.id,
            ignore_schedule: true,
            triggered_by: "smoke_test",
          },
        })

        const afterUnrecovered = await listDueRenewalCyclesForProcessing(
          container,
          {
            limit: 50,
            offset: 0,
            now: schedulerNow,
          }
        )
        expect(afterUnrecovered.cycles.map((record) => record.id)).not.toContain(
          unrecoveredCycle.id
        )

        await expect(
          forceRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: unrecoveredCycle.id,
              triggered_by: "smoke_test",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("is managed by dunning case"),
        })
        expect(mockCreateOrderRun).toHaveBeenCalledTimes(2)
      })

      it("closes the case as unrecovered and keeps the subscription past_due after permanent retry failure", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const paymentModule =
          container.resolve<IPaymentModuleService>(Modules.PAYMENT)

        const { subscription, cycle, dunningCase } =
          await prepareQualifyingFailedRenewal("SUB-DUN-SMOKE-003")

        jest
          .spyOn(paymentModule, "authorizePaymentSession")
          .mockRejectedValue(new Error("Card declined again during dunning"))

        mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
          result: { id: "paycol_smoke_declined" },
        })
        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            ignore_schedule: true,
            triggered_by: "smoke_test",
          },
        })

        const updatedCase = await dunningModule.retrieveDunningCase(dunningCase.id)
        const updatedSubscription = await subscriptionModule.retrieveSubscription(
          subscription.id
        )
        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)

        expect(result).toMatchObject({
          dunning_case_id: dunningCase.id,
          outcome: "unrecovered",
          subscription_status: SubscriptionStatus.PAST_DUE,
        })
        expect(updatedCase).toMatchObject({
          id: dunningCase.id,
          status: DunningCaseStatus.UNRECOVERED,
          recovery_reason: "permanent_payment_failure",
        })
        expect(updatedSubscription.status).toEqual(SubscriptionStatus.PAST_DUE)
        expect(updatedCycle.status).toEqual(RenewalCycleStatus.FAILED)
      })
    })
  },
})

jest.setTimeout(60 * 1000)
