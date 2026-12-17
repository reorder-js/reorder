import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import type {
  INotificationModuleService,
  IPaymentModuleService,
  IRegionModuleService,
  MedusaContainer,
  NotificationDTO,
  PaymentDTO,
} from "@medusajs/framework/types"
import {
  createOrderCreditLinesWorkflow,
  createOrderWorkflow,
} from "@medusajs/medusa/core-flows"
import { ACTIVITY_LOG_MODULE } from "../../src/modules/activity-log"
import type ActivityLogModuleService from "../../src/modules/activity-log/service"
import {
  ActivityLogActorType,
  ActivityLogEventType,
} from "../../src/modules/activity-log/types"
import { DUNNING_MODULE } from "../../src/modules/dunning"
import type DunningModuleService from "../../src/modules/dunning/service"
import {
  DunningAttemptStatus,
  DunningCaseStatus,
  DunningDiscountSource,
} from "../../src/modules/dunning/types"
import {
  PlanOfferScope,
  PlanOfferStackingPolicy,
} from "../../src/modules/plan-offer/types"
import { RenewalCycleStatus } from "../../src/modules/renewal/types"
import { SubscriptionStatus } from "../../src/modules/subscription/types"
import { runDunningRetryWorkflow } from "../../src/workflows/run-dunning-retry"
import {
  DUNNING_DISCOUNT_CREDIT_LINE_REFERENCE,
  DUNNING_DISCOUNT_NOTIFICATION_CHANNEL,
  DUNNING_DISCOUNT_NOTIFICATION_TEMPLATE,
} from "../../src/workflows/steps/dunning-discount"
import {
  createAdminAuthHeaders,
  createDunningCaseSeed,
  createRenewalCycleSeed,
  createSubscriptionSeed,
  defaultRetrySchedule,
} from "../helpers/dunning-fixtures"
import { createPlanOfferSeed } from "../helpers/plan-offer-fixtures"

// Payment collection and session creation need a real payment provider, so
// they are replaced. Order creation and order credit lines stay real: the
// tests assert the amount the renewal order actually asks for.
const mockCreateOrUpdateOrderPaymentCollectionRun = jest.fn()
const mockCreatePaymentSessionsRun = jest.fn()
const mockCapturePaymentRun = jest.fn()

jest.mock("@medusajs/medusa/core-flows", () => {
  const actual = jest.requireActual("@medusajs/medusa/core-flows")

  return {
    ...actual,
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

const NOW = "2026-03-30T10:00:00.000Z"

type OrderAmounts = {
  total: number
  item_subtotal: number
  credit_lines: Array<{
    id: string
    amount: number
    reference: string | null
    reference_id: string | null
  }>
}

type DiscountScenario = {
  reference: string
  unit_price: number
  // Recurring subscription discount already on the renewal order (A1).
  subscription_discount?: number
  attempt_count: number
  max_attempts?: number
  offer_dunning_discount?: { enabled: boolean; percentage: number | null } | null
  discount_applied_at?: Date | null
}

async function createRenewalOrder(
  container: MedusaContainer,
  input: { unit_price: number }
) {
  const regionModule = container.resolve<IRegionModuleService>(Modules.REGION)
  const region = await regionModule.createRegions({
    name: `Dunning discount region ${Date.now()}`,
    currency_code: "eur",
  })
  const { result: order } = await createOrderWorkflow(container).run({
    input: {
      region_id: region.id,
      currency_code: "eur",
      email: "customer@example.com",
      items: [
        {
          title: "Subscription Product",
          quantity: 1,
          unit_price: input.unit_price,
        },
      ],
    },
  })

  return order
}

async function getOrderAmounts(
  container: MedusaContainer,
  orderId: string
): Promise<OrderAmounts> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "total",
      "item_subtotal",
      "credit_lines.id",
      "credit_lines.amount",
      "credit_lines.reference",
      "credit_lines.reference_id",
    ],
    filters: { id: [orderId] },
  })
  const order = data[0] as {
    total: number | string
    item_subtotal: number | string
    credit_lines?: Array<{
      id: string
      amount: number | string
      reference: string | null
      reference_id: string | null
    }> | null
  }

  return {
    total: Number(order.total),
    item_subtotal: Number(order.item_subtotal),
    credit_lines: (order.credit_lines ?? []).map((line) => ({
      ...line,
      amount: Number(line.amount),
    })),
  }
}

async function seedDiscountScenario(
  container: MedusaContainer,
  scenario: DiscountScenario
) {
  const productId = `prod_${scenario.reference}`
  const variantId = `variant_${scenario.reference}`
  const order = await createRenewalOrder(container, {
    unit_price: scenario.unit_price,
  })

  if (scenario.subscription_discount) {
    // The recurring subscription discount is modelled as an order credit
    // line, so the order total sits below the item subtotal (base price).
    await createOrderCreditLinesWorkflow(container).run({
      input: {
        id: order.id,
        credit_lines: [
          {
            amount: scenario.subscription_discount,
            reference: "subscription_discount",
            reference_id: scenario.reference,
          },
        ],
      },
    })
  }

  if (scenario.offer_dunning_discount !== undefined) {
    await createPlanOfferSeed(container, {
      name: `PLAN-${scenario.reference}`,
      scope: PlanOfferScope.PRODUCT,
      product_id: productId,
      rules: {
        minimum_cycles: 1,
        trial_enabled: false,
        trial_days: null,
        stacking_policy: PlanOfferStackingPolicy.ALLOWED,
        dunning_discount: scenario.offer_dunning_discount,
      },
    })
  }

  const subscription = await createSubscriptionSeed(container, {
    reference: scenario.reference,
    status: SubscriptionStatus.PAST_DUE,
    product_id: productId,
    variant_id: variantId,
  })
  const cycle = await createRenewalCycleSeed(container, {
    subscription_id: subscription.id,
    status: RenewalCycleStatus.FAILED,
    generated_order_id: order.id,
  })
  const dunningCase = await createDunningCaseSeed(container, {
    subscription_id: subscription.id,
    renewal_cycle_id: cycle.id,
    renewal_order_id: order.id,
    status: DunningCaseStatus.RETRY_SCHEDULED,
    attempt_count: scenario.attempt_count,
    max_attempts: scenario.max_attempts ?? 3,
    retry_schedule: defaultRetrySchedule,
    next_retry_at: new Date(NOW),
    last_payment_error_code: "insufficient_funds",
    last_payment_error_message: "Insufficient funds",
  })

  if (scenario.discount_applied_at) {
    const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)
    await dunningModule.updateDunningCases({
      id: dunningCase.id,
      discount_applied_at: scenario.discount_applied_at,
    })
  }

  return { order, subscription, dunningCase }
}

function mockPaymentProvider(
  container: MedusaContainer,
  outcome: "succeeds" | "fails_temporarily"
) {
  const paymentModule = container.resolve<IPaymentModuleService>(Modules.PAYMENT)

  mockCreateOrUpdateOrderPaymentCollectionRun.mockResolvedValue({
    result: { id: "paycol_dunning_discount" },
  })
  mockCreatePaymentSessionsRun.mockResolvedValue({
    result: { id: "payses_dunning_discount", context: {}, status: "pending" },
  })

  if (outcome === "succeeds") {
    jest
      .spyOn(paymentModule, "authorizePaymentSession")
      .mockImplementation(async () => ({ id: "pay_dunning_discount" }) as PaymentDTO)
    mockCapturePaymentRun.mockImplementation(
      async ({ input }: { input: { payment_id: string; amount?: unknown } }) => ({
        result: { id: input.payment_id, amount: input.amount },
      })
    )

    return
  }

  jest
    .spyOn(paymentModule, "authorizePaymentSession")
    .mockRejectedValue(new Error("Temporary network timeout"))
  jest.spyOn(paymentModule, "listPaymentSessions").mockResolvedValue([
    { id: "payses_dunning_discount", status: "pending" },
  ] as Awaited<ReturnType<IPaymentModuleService["listPaymentSessions"]>>)
}

// The default test environment has no `email` notification provider. Tests of
// the applied path stand in for one; the skipped path uses the real module.
// Each call records the order total at send time, which proves that the
// customer is notified before the credit line lowers the amount due.
function mockEmailProvider(container: MedusaContainer, orderId: string) {
  const notificationModule = container.resolve<INotificationModuleService>(
    Modules.NOTIFICATION
  )
  const totalsAtSendTime: number[] = []
  const spy = jest
    .spyOn(notificationModule, "createNotifications")
    .mockImplementation(async () => {
      const amounts = await getOrderAmounts(container, orderId)
      totalsAtSendTime.push(amounts.total)

      return { id: "noti_dunning_discount" } as NotificationDTO
    })

  return { spy, totalsAtSendTime }
}

async function listDiscountLogEvents(
  container: MedusaContainer,
  subscriptionId: string
) {
  const activityLogModule =
    container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)

  return await activityLogModule.listSubscriptionLogs({
    subscription_id: subscriptionId,
    event_type: ActivityLogEventType.DUNNING_DISCOUNT_APPLIED,
  })
}

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ api, getContainer }) => {
    describe("dunning discounts", () => {
      beforeEach(() => {
        jest.restoreAllMocks()
        jest.clearAllMocks()
      })

      it("applies the offer discount on the final scheduled attempt after notifying the customer", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const { order, subscription, dunningCase } = await seedDiscountScenario(
          container,
          {
            reference: "SUB-DD-001",
            unit_price: 30,
            attempt_count: 2,
            offer_dunning_discount: { enabled: true, percentage: 50 },
          }
        )
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: { dunning_case_id: dunningCase.id, now: NOW },
        })

        expect(result).toMatchObject({
          outcome: "recovered",
          charged_amount: 15,
          discount: expect.objectContaining({
            percentage: 50,
            discount_amount: 15,
            source: DunningDiscountSource.AUTOMATIC_FINAL_ATTEMPT,
          }),
        })

        expect(email.spy).toHaveBeenCalledTimes(1)
        expect(email.spy.mock.calls[0][0]).toEqual(
          expect.objectContaining({
            to: "customer@example.com",
            channel: DUNNING_DISCOUNT_NOTIFICATION_CHANNEL,
            template: DUNNING_DISCOUNT_NOTIFICATION_TEMPLATE,
            data: expect.objectContaining({
              subscription_reference: "SUB-DD-001",
              discount_percentage: 50,
              discount_amount: 15,
              previous_amount_due: 30,
              amount_to_charge: 15,
            }),
          })
        )
        expect(email.totalsAtSendTime).toEqual([30])

        const amounts = await getOrderAmounts(container, order.id)
        expect(amounts.total).toEqual(15)
        expect(amounts.credit_lines).toEqual([
          expect.objectContaining({
            amount: 15,
            reference: DUNNING_DISCOUNT_CREDIT_LINE_REFERENCE,
            reference_id: dunningCase.id,
          }),
        ])

        const updatedCase = await dunningModule.retrieveDunningCase(dunningCase.id)
        expect(updatedCase).toMatchObject({
          status: DunningCaseStatus.RECOVERED,
          discount_source: DunningDiscountSource.AUTOMATIC_FINAL_ATTEMPT,
          discount_credit_line_id: amounts.credit_lines[0].id,
        })
        expect(Number(updatedCase.discount_percentage)).toEqual(50)
        expect(Number(updatedCase.discount_amount)).toEqual(15)
        expect(updatedCase.discount_applied_at).toBeTruthy()

        const [attempt] = await dunningModule.listDunningAttempts({
          dunning_case_id: dunningCase.id,
        })
        expect(attempt).toMatchObject({
          attempt_no: 3,
          status: DunningAttemptStatus.SUCCEEDED,
          discount_applied: true,
          notification_error: null,
        })
        expect(Number(attempt.charged_amount)).toEqual(15)
        expect(attempt.customer_notified_at).toBeTruthy()

        const logEvents = await listDiscountLogEvents(container, subscription.id)
        expect(logEvents).toHaveLength(1)
        expect(logEvents[0]).toMatchObject({
          actor_type: ActivityLogActorType.SCHEDULER,
          previous_state: { amount_due: 30 },
          new_state: expect.objectContaining({
            amount_due: 15,
            discount_percentage: 50,
            discount_source: DunningDiscountSource.AUTOMATIC_FINAL_ATTEMPT,
          }),
        })

        const headers = await createAdminAuthHeaders(container)
        const logsResponse = await api.get(
          `/admin/subscription-logs?subscription_id=${subscription.id}&event_type=${ActivityLogEventType.DUNNING_DISCOUNT_APPLIED}`,
          { headers }
        )
        expect(logsResponse.status).toEqual(200)
        expect(JSON.stringify(logsResponse.data)).toContain(
          ActivityLogEventType.DUNNING_DISCOUNT_APPLIED
        )
      })
      it("charges full price on a non-final scheduled attempt", async () => {
        const container = getContainer()
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-002",
          unit_price: 30,
          attempt_count: 0,
          offer_dunning_discount: { enabled: true, percentage: 50 },
        })
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: { dunning_case_id: dunningCase.id, now: NOW },
        })

        expect(result).toMatchObject({
          outcome: "recovered",
          charged_amount: 30,
          discount: null,
        })
        expect(email.spy).not.toHaveBeenCalled()
        expect((await getOrderAmounts(container, order.id)).credit_lines).toEqual([])
      })

      it("charges full price on the final attempt when the offer discount is disabled", async () => {
        const container = getContainer()
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-003",
          unit_price: 30,
          attempt_count: 2,
          offer_dunning_discount: { enabled: false, percentage: null },
        })
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: { dunning_case_id: dunningCase.id, now: NOW },
        })

        expect(result).toMatchObject({ charged_amount: 30, discount: null })
        expect(email.spy).not.toHaveBeenCalled()
        expect((await getOrderAmounts(container, order.id)).credit_lines).toEqual([])
      })

      it("does not consume the offer discount on a manual retry without a discount", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-004",
          unit_price: 30,
          attempt_count: 2,
          offer_dunning_discount: { enabled: true, percentage: 50 },
        })
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            now: NOW,
            ignore_schedule: true,
            triggered_by: "user_dunning_admin",
            reason: "Customer asked for a retry",
          },
        })

        expect(result).toMatchObject({ charged_amount: 30, discount: null })
        expect(email.spy).not.toHaveBeenCalled()
        expect(
          (await dunningModule.retrieveDunningCase(dunningCase.id))
            .discount_applied_at
        ).toBeNull()
      })

      it("applies a manual discount on a non-final attempt", async () => {
        const container = getContainer()
        const { order, subscription, dunningCase } = await seedDiscountScenario(
          container,
          {
            reference: "SUB-DD-005",
            unit_price: 30,
            attempt_count: 0,
          }
        )
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            now: NOW,
            ignore_schedule: true,
            triggered_by: "user_dunning_admin",
            reason: "Retention gesture",
            apply_discount: { percentage: 20 },
          },
        })

        expect(result).toMatchObject({
          outcome: "recovered",
          charged_amount: 24,
          discount: expect.objectContaining({
            percentage: 20,
            discount_amount: 6,
            source: DunningDiscountSource.MANUAL,
          }),
        })
        expect(email.totalsAtSendTime).toEqual([30])
        expect((await getOrderAmounts(container, order.id)).total).toEqual(24)

        const logEvents = await listDiscountLogEvents(container, subscription.id)
        expect(logEvents).toHaveLength(1)
        expect(logEvents[0]).toMatchObject({
          actor_type: ActivityLogActorType.USER,
          actor_id: "user_dunning_admin",
          reason: "Retention gesture",
        })
      })

      it("rejects a second discount on the same dunning case", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-006",
          unit_price: 30,
          attempt_count: 1,
          discount_applied_at: new Date("2026-03-29T10:00:00.000Z"),
        })
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        await expect(
          runDunningRetryWorkflow(container).run({
            input: {
              dunning_case_id: dunningCase.id,
              now: NOW,
              ignore_schedule: true,
              triggered_by: "user_dunning_admin",
              apply_discount: { percentage: 20 },
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringMatching(/already has a dunning discount applied/),
        })

        expect(email.spy).not.toHaveBeenCalled()
        expect(
          await dunningModule.listDunningAttempts({
            dunning_case_id: dunningCase.id,
          })
        ).toHaveLength(0)
      })

      it("skips the discount and charges full price when no email provider is configured", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const { order, subscription, dunningCase } = await seedDiscountScenario(
          container,
          {
            reference: "SUB-DD-007",
            unit_price: 30,
            attempt_count: 2,
            offer_dunning_discount: { enabled: true, percentage: 50 },
          }
        )
        mockPaymentProvider(container, "succeeds")

        const { result } = await runDunningRetryWorkflow(container).run({
          input: { dunning_case_id: dunningCase.id, now: NOW },
        })

        expect(result).toMatchObject({
          outcome: "recovered",
          charged_amount: 30,
          discount: null,
        })
        expect((await getOrderAmounts(container, order.id)).credit_lines).toEqual([])

        const updatedCase = await dunningModule.retrieveDunningCase(dunningCase.id)
        expect(updatedCase.discount_applied_at).toBeNull()

        const [attempt] = await dunningModule.listDunningAttempts({
          dunning_case_id: dunningCase.id,
        })
        expect(attempt.discount_applied).toEqual(false)
        expect(attempt.customer_notified_at).toBeNull()
        expect(attempt.notification_error).toMatch(
          /Could not find a notification provider for channel: email/
        )
        expect(await listDiscountLogEvents(container, subscription.id)).toHaveLength(0)
      })

      it("keeps the credit line when the discounted charge fails and never applies a second discount", async () => {
        const container = getContainer()
        const dunningModule =
          container.resolve<DunningModuleService>(DUNNING_MODULE)
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-008",
          unit_price: 30,
          attempt_count: 1,
          offer_dunning_discount: { enabled: true, percentage: 50 },
        })
        mockPaymentProvider(container, "fails_temporarily")
        const email = mockEmailProvider(container, order.id)

        const { result: manualResult } = await runDunningRetryWorkflow(
          container
        ).run({
          input: {
            dunning_case_id: dunningCase.id,
            now: NOW,
            ignore_schedule: true,
            triggered_by: "user_dunning_admin",
            apply_discount: { percentage: 50 },
          },
        })

        expect(manualResult).toMatchObject({
          outcome: "retry_scheduled",
          charged_amount: 15,
        })
        expect((await getOrderAmounts(container, order.id)).credit_lines).toHaveLength(1)

        const rescheduledCase = await dunningModule.retrieveDunningCase(
          dunningCase.id
        )
        expect(rescheduledCase.discount_applied_at).toBeTruthy()
        expect(rescheduledCase.next_retry_at).toBeTruthy()

        const { result: finalResult } = await runDunningRetryWorkflow(
          container
        ).run({
          input: {
            dunning_case_id: dunningCase.id,
            now: rescheduledCase.next_retry_at!,
          },
        })

        expect(finalResult).toMatchObject({
          outcome: "unrecovered",
          charged_amount: 15,
          discount: null,
        })
        expect(email.spy).toHaveBeenCalledTimes(1)

        const amounts = await getOrderAmounts(container, order.id)
        expect(amounts.total).toEqual(15)
        expect(amounts.credit_lines).toHaveLength(1)

        const updatedCase = await dunningModule.retrieveDunningCase(dunningCase.id)
        expect(updatedCase).toMatchObject({
          status: DunningCaseStatus.UNRECOVERED,
          attempt_count: 3,
          discount_source: DunningDiscountSource.MANUAL,
        })

        const attempts = await dunningModule.listDunningAttempts(
          { dunning_case_id: dunningCase.id },
          { order: { attempt_no: "ASC" } }
        )
        expect(attempts.map((attempt) => attempt.discount_applied)).toEqual([
          true,
          false,
        ])
      })

      it("stacks the dunning discount on top of the subscription discount (A1)", async () => {
        const container = getContainer()
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-009",
          unit_price: 100,
          subscription_discount: 10,
          attempt_count: 2,
          offer_dunning_discount: { enabled: true, percentage: 50 },
        })
        mockPaymentProvider(container, "succeeds")
        const email = mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: { dunning_case_id: dunningCase.id, now: NOW },
        })

        expect(email.totalsAtSendTime).toEqual([90])
        expect(result).toMatchObject({
          charged_amount: 40,
          discount: expect.objectContaining({
            discount_amount: 50,
            base_amount: 100,
            previous_total: 90,
          }),
        })
        expect((await getOrderAmounts(container, order.id)).total).toEqual(40)
      })

      it("caps the discount so the amount due stays above zero", async () => {
        const container = getContainer()
        const { order, dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-010",
          unit_price: 100,
          subscription_discount: 60,
          attempt_count: 0,
        })
        mockPaymentProvider(container, "succeeds")
        mockEmailProvider(container, order.id)

        const { result } = await runDunningRetryWorkflow(container).run({
          input: {
            dunning_case_id: dunningCase.id,
            now: NOW,
            ignore_schedule: true,
            triggered_by: "user_dunning_admin",
            apply_discount: { percentage: 99 },
          },
        })

        // 99% of the base price (99) is more than the amount due (40), so the
        // credit is capped at 99% of the amount due.
        expect(result).toMatchObject({
          charged_amount: 0.4,
          discount: expect.objectContaining({ discount_amount: 39.6 }),
        })
        expect((await getOrderAmounts(container, order.id)).total).toEqual(0.4)
      })

      it("validates the retry-now discount payload", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const { dunningCase } = await seedDiscountScenario(container, {
          reference: "SUB-DD-011",
          unit_price: 30,
          attempt_count: 0,
        })

        for (const percentage of [0, 100, 12.5]) {
          await expect(
            api.post(
              `/admin/dunning/${dunningCase.id}/retry-now`,
              { reason: "Invalid discount", discount: { percentage } },
              { headers }
            )
          ).rejects.toMatchObject({ response: { status: 400 } })
        }
      })

    })
  },
})

jest.setTimeout(60 * 1000)
