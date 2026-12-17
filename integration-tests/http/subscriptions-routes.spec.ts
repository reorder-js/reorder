import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import { Modules } from "@medusajs/framework/utils"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import {
  createAdminAuthHeaders,
  createPlanOfferSeed,
  createProductWithVariant,
  createSubscriptionSeed,
} from "../helpers/plan-offer-fixtures"
import {
  createCustomer,
  createStoreCustomerAuthHeaders,
} from "../helpers/subscription-fixtures"
import { PlanOfferScope } from "../../src/modules/plan-offer/types"
import {
  SubscriptionFrequencyInterval,
  SubscriptionStatus,
} from "../../src/modules/subscription/types"

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ api, getContainer }) => {
    describe("admin subscriptions endpoints", () => {
      it("lists subscriptions", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)

        await createSubscriptionSeed(container, {
          reference: "SUB-API-001",
        })

        const response = await api.get("/admin/subscriptions?limit=10&offset=0", {
          headers,
        })

        expect(response.status).toEqual(200)
        expect(response.data).toHaveProperty("subscriptions")
        expect(response.data).toHaveProperty("count")
      })

      it("returns subscription detail", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-002",
        })

        const response = await api.get(
          `/admin/subscriptions/${subscription.id}`,
          { headers }
        )

        expect(response.status).toEqual(200)
        expect(response.data.subscription.id).toEqual(subscription.id)
      })

      it("returns 404 for missing subscription detail", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)

        await expect(
          api.get("/admin/subscriptions/sub_missing", { headers })
        ).rejects.toMatchObject({
          response: {
            status: 404,
          },
        })
      })

      it("pauses and resumes a subscription", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-003",
          status: SubscriptionStatus.ACTIVE,
        })

        const pauseResponse = await api.post(
          `/admin/subscriptions/${subscription.id}/pause`,
          { reason: "manual api test" },
          { headers }
        )

        expect(pauseResponse.status).toEqual(200)
        expect(pauseResponse.data.subscription.status).toEqual("paused")

        const resumeResponse = await api.post(
          `/admin/subscriptions/${subscription.id}/resume`,
          { preserve_billing_anchor: true },
          { headers }
        )

        expect(resumeResponse.status).toEqual(200)
        expect(resumeResponse.data.subscription.status).toEqual("active")
      })

      it("returns 409 for invalid state transition", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-004",
          status: SubscriptionStatus.PAUSED,
        })

        await expect(
          api.post(
            `/admin/subscriptions/${subscription.id}/pause`,
            {},
            { headers }
          )
        ).rejects.toMatchObject({
          response: {
            status: 409,
          },
        })
      })

      it("cancels a subscription", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-005",
          status: SubscriptionStatus.ACTIVE,
        })

        const response = await api.post(
          `/admin/subscriptions/${subscription.id}/cancel`,
          { effective_at: "immediately" },
          { headers }
        )

        expect(response.status).toEqual(200)
        expect(response.data.subscription.status).toEqual("cancelled")
      })

      it("schedules a plan change", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const { product, variant } = await createProductWithVariant(container)
        await createPlanOfferSeed(container, {
          name: "PLAN-SUB-API-006",
          scope: PlanOfferScope.VARIANT,
          product_id: product.id,
          variant_id: variant.id,
          is_enabled: true,
          allowed_frequencies: [
            { interval: "month", value: 2 },
          ],
        })
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-006",
          product_id: product.id,
          variant_id: variant.id,
        })

        const response = await api.post(
          `/admin/subscriptions/${subscription.id}/schedule-plan-change`,
          {
            variant_id: variant.id,
            frequency_interval: "month",
            frequency_value: 2,
          },
          { headers }
        )

        expect(response.status).toEqual(200)
        expect(response.data.subscription.pending_update_data).toMatchObject({
          variant_id: variant.id,
          frequency_value: 2,
        })
      })

      it("uses plan offer rules to allow and block scheduled plan changes", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const { product, variant } = await createProductWithVariant(container)

        await createPlanOfferSeed(container, {
          name: "PLAN-SUB-SMOKE-001",
          scope: PlanOfferScope.PRODUCT,
          product_id: product.id,
          variant_id: null,
          is_enabled: true,
          allowed_frequencies: [
            { interval: "month", value: 2 },
          ],
        })

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-SMOKE-PLAN-OFFER-001",
          product_id: product.id,
          variant_id: variant.id,
        })

        const allowedResponse = await api.post(
          `/admin/subscriptions/${subscription.id}/schedule-plan-change`,
          {
            variant_id: variant.id,
            frequency_interval: "month",
            frequency_value: 2,
          },
          { headers }
        )

        expect(allowedResponse.status).toEqual(200)
        expect(allowedResponse.data.subscription.pending_update_data).toMatchObject(
          {
            variant_id: variant.id,
            frequency_interval: "month",
            frequency_value: 2,
          }
        )

        await expect(
          api.post(
            `/admin/subscriptions/${subscription.id}/schedule-plan-change`,
            {
              variant_id: variant.id,
              frequency_interval: "year",
              frequency_value: 1,
            },
            { headers }
          )
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              message: expect.stringContaining("not allowed"),
            },
          },
        })
      })

      it("rejects scheduled plan change when no active subscription offer exists", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const { product, variant } = await createProductWithVariant(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-SMOKE-PLAN-OFFER-002",
          product_id: product.id,
          variant_id: variant.id,
        })

        await expect(
          api.post(
            `/admin/subscriptions/${subscription.id}/schedule-plan-change`,
            {
              variant_id: variant.id,
              frequency_interval: "month",
              frequency_value: 1,
            },
            { headers }
          )
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              message: expect.stringContaining("No active subscription offer"),
            },
          },
        })
      })

      it("updates shipping address", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-007",
        })

        const response = await api.post(
          `/admin/subscriptions/${subscription.id}/update-shipping-address`,
          {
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
          { headers }
        )

        expect(response.status).toEqual(200)
        expect(response.data.subscription.shipping_address.city).toEqual(
          "Krakow"
        )
      })

      it("returns validation error for invalid shipping address payload", async () => {
        const container = getContainer()
        const headers = await createAdminAuthHeaders(container)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-API-008",
        })

        await expect(
          api.post(
            `/admin/subscriptions/${subscription.id}/update-shipping-address`,
            {
              first_name: "Anna",
              last_name: "Nowak",
              address_1: "Nowa 2",
              city: "Krakow",
              postal_code: "30-001",
              country_code: "POL",
            },
            { headers }
          )
        ).rejects.toMatchObject({
          response: {
            status: 400,
          },
        })
      })
    })

    describe("store subscriptions endpoints", () => {
      it("projects month-end effective_next_renewal_at on customer list and detail endpoints", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const apiKeyModule = container.resolve<any>(Modules.API_KEY)

        const customer = await createCustomer(container, {
          email: "store-month-end@example.com",
        })
        const publishableKey = await apiKeyModule.createApiKeys({
          title: "Store Month-End Key",
          type: "publishable",
          created_by: "test",
        })
        const storeHeaders = {
          ...(await createStoreCustomerAuthHeaders(container, customer)),
          "x-publishable-api-key": publishableKey.token,
        }

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-STORE-MONTH-END",
          customer_id: customer.id,
          status: SubscriptionStatus.ACTIVE,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          skip_next_cycle: true,
          next_renewal_at: new Date("2026-02-28T10:00:00.000Z"),
        })
        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          started_at: new Date("2026-01-31T10:00:00.000Z"),
        } as any)

        const listResponse = await api.get("/store/customers/me/subscriptions", {
          headers: storeHeaders,
        })
        const detailResponse = await api.get(
          `/store/customers/me/subscriptions/${subscription.id}`,
          { headers: storeHeaders }
        )

        expect(listResponse.status).toEqual(200)
        expect(listResponse.data.subscriptions).toHaveLength(1)
        expect(listResponse.data.subscriptions[0]).toMatchObject({
          id: subscription.id,
          next_renewal_at: "2026-02-28T10:00:00.000Z",
          effective_next_renewal_at: "2026-03-31T10:00:00.000Z",
        })

        expect(detailResponse.status).toEqual(200)
        expect(detailResponse.data.subscription).toMatchObject({
          id: subscription.id,
          next_renewal_at: "2026-02-28T10:00:00.000Z",
          effective_next_renewal_at: "2026-03-31T10:00:00.000Z",
        })
      })
    })
  },
})

jest.setTimeout(60 * 1000)
