import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import {
  getAdminOrderSubscriptionSummary,
  getAdminSubscriptionDetail,
  listAdminSubscriptions,
} from "../../src/modules/subscription/utils/admin-query"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import {
  cancelSubscriptionWorkflow,
  pauseSubscriptionWorkflow,
  resumeSubscriptionWorkflow,
  scheduleSubscriptionPlanChangeWorkflow,
  skipNextDeliveryWorkflow,
  updateSubscriptionShippingAddressWorkflow,
} from "../../src/workflows"
import {
  createPlanOfferSeed,
  createCustomer,
  createProductWithVariant,
  createSubscriptionSeed,
  updateCustomer,
} from "../helpers/plan-offer-fixtures"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  PlanOfferFrequencyInterval,
  PlanOfferScope,
} from "../../src/modules/plan-offer/types"
import {
  SubscriptionFrequencyInterval,
  SubscriptionStatus,
} from "../../src/modules/subscription/types"
import { ACTIVITY_LOG_MODULE } from "../../src/modules/activity-log"
import type ActivityLogModuleService from "../../src/modules/activity-log/service"
import {
  ActivityLogActorType,
  ActivityLogEventType,
} from "../../src/modules/activity-log/types"

type ProductModuleService = {
  updateProducts(
    id: string,
    data: Record<string, unknown>
  ): Promise<Record<string, unknown>>
}

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ getContainer }) => {
    describe("subscriptions query and workflows", () => {
      it("lists subscriptions with pagination and filters", async () => {
        const container = getContainer()

        await createSubscriptionSeed(container, {
          reference: "SUB-QUERY-001",
          status: SubscriptionStatus.ACTIVE,
        })
        await createSubscriptionSeed(container, {
          reference: "SUB-QUERY-002",
          status: SubscriptionStatus.PAUSED,
        })

        const response = await listAdminSubscriptions(container, {
          limit: 10,
          offset: 0,
          status: ["active"],
        })

        expect(response.count).toEqual(1)
        expect(response.subscriptions).toHaveLength(1)
        expect(response.subscriptions[0].reference).toEqual("SUB-QUERY-001")
      })

      it("returns subscription detail", async () => {
        const container = getContainer()
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-DETAIL-001",
        })

        const response = await getAdminSubscriptionDetail(
          container,
          subscription.id
        )

        expect(response.subscription.id).toEqual(subscription.id)
        expect(response.subscription.shipping_address.city).toEqual("Warszawa")
        expect(response.subscription.customer.full_name).toEqual("Customer Test")
        expect(response.subscription.product.product_title).toEqual(
          "Subscription Product"
        )
      })

      it("uses live customer and product data with snapshot fallback", async () => {
        const container = getContainer()
        const productModule =
          container.resolve<ProductModuleService>(Modules.PRODUCT)
        const customer = await createCustomer(container, {
          email: "before-live@example.com",
          first_name: "Before",
          last_name: "Live",
        })
        const { product, variant } = await createProductWithVariant(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-LIVE-DETAIL-001",
          customer_id: customer.id,
          product_id: product.id,
          variant_id: variant.id,
        })

        await updateCustomer(container, customer.id, {
          email: "after-live@example.com",
          first_name: "After",
          last_name: "Live",
        })
        await productModule.updateProducts(product.id, {
          title: "Live Product Title",
        })

        const detailResponse = await getAdminSubscriptionDetail(
          container,
          subscription.id
        )
        const listResponse = await listAdminSubscriptions(container, {
          limit: 10,
          offset: 0,
          q: "after-live@example.com",
        })

        expect(detailResponse.subscription.customer.full_name).toEqual(
          "After Live"
        )
        expect(detailResponse.subscription.customer.email).toEqual(
          "after-live@example.com"
        )
        expect(detailResponse.subscription.product.product_title).toEqual(
          "Live Product Title"
        )
        expect(detailResponse.subscription.product.variant_title).toEqual(
          variant.title
        )
        expect(detailResponse.subscription.product.sku).toEqual(variant.sku)

        expect(listResponse.subscriptions).toHaveLength(1)
        expect(listResponse.subscriptions[0].id).toEqual(subscription.id)
        expect(listResponse.subscriptions[0].customer.full_name).toEqual(
          "After Live"
        )
        expect(listResponse.subscriptions[0].product.product_title).toEqual(
          "Live Product Title"
        )
      })

      it("pauses and resumes a subscription", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-001",
          status: SubscriptionStatus.ACTIVE,
        })

        const { result: pausedResult } = await pauseSubscriptionWorkflow(
          container
        ).run({
          input: {
            id: subscription.id,
            reason: "manual test",
          },
        })

        expect(pausedResult.subscription.status).toEqual(
          SubscriptionStatus.PAUSED
        )

        const pausedLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_PAUSED,
        } as any)

        expect(pausedLogs).toHaveLength(1)
        expect(pausedLogs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_PAUSED,
          actor_type: ActivityLogActorType.USER,
          actor_id: null,
          reason: "manual test",
          metadata: expect.objectContaining({
            source: "admin",
          }),
        })
        expect(pausedLogs[0].dedupe_key).toContain(
          ActivityLogEventType.SUBSCRIPTION_PAUSED
        )
        expect(pausedLogs[0].changed_fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: "status",
              before: SubscriptionStatus.ACTIVE,
              after: SubscriptionStatus.PAUSED,
            }),
          ])
        )

        const { result: resumedResult } = await resumeSubscriptionWorkflow(
          container
        ).run({
          input: {
            id: subscription.id,
            preserve_billing_anchor: true,
          },
        })

        expect(resumedResult.subscription.status).toEqual(
          SubscriptionStatus.ACTIVE
        )

        const resumedLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_RESUMED,
        } as any)

        expect(resumedLogs).toHaveLength(1)
        expect(resumedLogs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_RESUMED,
          actor_type: ActivityLogActorType.USER,
          actor_id: null,
          metadata: expect.objectContaining({
            source: "admin",
          }),
        })
        expect(resumedLogs[0].changed_fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: "status",
              before: SubscriptionStatus.PAUSED,
              after: SubscriptionStatus.ACTIVE,
            }),
          ])
        )
      })

      it("throws conflict when pausing a paused subscription", async () => {
        const container = getContainer()
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-002",
          status: SubscriptionStatus.PAUSED,
        })

        await expect(
          pauseSubscriptionWorkflow(container).run({
            input: {
              id: subscription.id,
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("can't be paused"),
        })
      })

      it("cancels a subscription", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-003",
          status: SubscriptionStatus.ACTIVE,
        })

        const { result } = await cancelSubscriptionWorkflow(container).run({
          input: {
            id: subscription.id,
            effective_at: "immediately",
          },
        })

        expect(result.subscription.status).toEqual(
          SubscriptionStatus.CANCELLED
        )
        expect(result.subscription.cancelled_at).toBeTruthy()

        const logs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_CANCELED,
        } as any)

        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_CANCELED,
          actor_type: ActivityLogActorType.USER,
          metadata: expect.objectContaining({
            source: "admin",
          }),
        })
        expect(logs[0].new_state).toEqual(
          expect.objectContaining({
            status: SubscriptionStatus.CANCELLED,
          })
        )
      })

      it("schedules a plan change with a real variant", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const { product, variant } = await createProductWithVariant(container)
        await createPlanOfferSeed(container, {
          name: "PLAN-SUB-WF-004",
          scope: PlanOfferScope.VARIANT,
          product_id: product.id,
          variant_id: variant.id,
          is_enabled: true,
          allowed_frequencies: [
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 2,
            },
          ],
        })
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-004",
          product_id: product.id,
          variant_id: variant.id,
        })

        const { result } = await scheduleSubscriptionPlanChangeWorkflow(
          container
        ).run({
          input: {
            id: subscription.id,
            variant_id: variant.id,
            frequency_interval: SubscriptionFrequencyInterval.MONTH,
            frequency_value: 2,
            requested_by: "admin_test",
          },
        })

        expect(result.subscription.pending_update_data).toMatchObject({
          variant_id: variant.id,
          frequency_value: 2,
        })

        const logs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_PLAN_CHANGE_SCHEDULED,
        } as any)

        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_PLAN_CHANGE_SCHEDULED,
          actor_type: ActivityLogActorType.USER,
          actor_id: "admin_test",
          metadata: {
            source: "admin",
            effective_at: null,
          },
        })
        expect(logs[0].changed_fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              field: "pending_update_data",
            }),
          ])
        )
      })

      it("updates shipping address", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-005",
        })

        const { result } = await updateSubscriptionShippingAddressWorkflow(
          container
        ).run({
          input: {
            id: subscription.id,
            first_name: "Anna",
            last_name: "Nowak",
            company: null,
            address_1: "Nowa 2",
            address_2: null,
            city: "Krakow",
            postal_code: "30-001",
            province: "Malopolskie",
            country_code: "PL",
            phone: "+48111111111",
          },
        })

        expect(result.subscription.shipping_address.city).toEqual("Krakow")

        const logs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_SHIPPING_ADDRESS_UPDATED,
        } as any)

        expect(logs).toHaveLength(1)
        expect(logs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_SHIPPING_ADDRESS_UPDATED,
          actor_type: ActivityLogActorType.USER,
          actor_id: null,
          metadata: expect.objectContaining({
            source: "admin",
          }),
          previous_state: expect.objectContaining({
            city: "Warszawa",
          }),
          new_state: expect.objectContaining({
            city: "Krakow",
            country_code: "PL",
          }),
        })
        expect(logs[0].new_state).not.toHaveProperty("address_1")
        expect(logs[0].new_state).not.toHaveProperty("postal_code")
        expect(logs[0].new_state).not.toHaveProperty("phone")
      })

      it("projects month-end effective_next_renewal_at across admin read models, order summary, and skip-next-delivery logs", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const orderModule = container.resolve<any>(Modules.ORDER)
        const link = container.resolve<any>(ContainerRegistrationKeys.LINK)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-WF-MONTH-END-SKIP",
          status: SubscriptionStatus.ACTIVE,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: new Date("2026-02-28T10:00:00.000Z"),
        })
        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          started_at: new Date("2026-01-31T10:00:00.000Z"),
        } as any)

        const createdOrder = await orderModule.createOrders({
          currency_code: "pln",
          email: "month-end@example.com",
          items: [{ title: "Coffee", quantity: 1, unit_price: 50 }],
        })
        await link.create({
          [SUBSCRIPTION_MODULE]: { subscription_id: subscription.id },
          [Modules.ORDER]: { order_id: createdOrder.id },
        })

        await skipNextDeliveryWorkflow(container).run({
          input: {
            id: subscription.id,
            triggered_by: "cust_month_end",
          },
        })

        const listResponse = await listAdminSubscriptions(container, {
          limit: 10,
          offset: 0,
          q: "SUB-WF-MONTH-END-SKIP",
        })
        const detailResponse = await getAdminSubscriptionDetail(
          container,
          subscription.id
        )
        const orderSummary = await getAdminOrderSubscriptionSummary(
          container,
          createdOrder.id
        )

        expect(
          new Date(
            listResponse.subscriptions[0].effective_next_renewal_at as string
          ).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")
        expect(
          new Date(
            detailResponse.subscription.effective_next_renewal_at as string
          ).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")
        expect(
          new Date(
            orderSummary.summary.subscription!.effective_next_renewal_at as string
          ).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")

        const skipLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.SUBSCRIPTION_NEXT_DELIVERY_SKIPPED,
        } as any)

        expect(skipLogs).toHaveLength(1)
        expect(skipLogs[0].new_state).toMatchObject({
          effective_next_renewal_at: "2026-03-31T10:00:00.000Z",
        })
        expect(skipLogs[0].metadata).toMatchObject({
          effective_at: "2026-03-31T10:00:00.000Z",
        })
      })
    })
  },
})

jest.setTimeout(60 * 1000)
