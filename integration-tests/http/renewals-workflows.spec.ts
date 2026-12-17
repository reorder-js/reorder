import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import path from "path"
import {
  getAdminRenewalDetail,
  listAdminRenewals,
} from "../../src/modules/renewal/utils/admin-query"
import {
  approveRenewalChangesWorkflow,
  cancelSubscriptionWorkflow,
  ensureNextRenewalCycleWorkflow,
  forceRenewalCycleWorkflow,
  pauseSubscriptionWorkflow,
  processRenewalCycleWorkflow,
  rejectRenewalChangesWorkflow,
  resumeSubscriptionWorkflow,
  scheduleSubscriptionPlanChangeWorkflow,
} from "../../src/workflows"
import { createPlanOfferSeed } from "../helpers/plan-offer-fixtures"
import { createDunningCaseSeed } from "../helpers/dunning-fixtures"
import { DunningCaseStatus } from "../../src/modules/dunning/types"
import { listDueRenewalCyclesForProcessing } from "../../src/modules/renewal/utils/scheduler-query"
import {
  RenewalApprovalStatus,
  RenewalAttemptStatus,
  RenewalCycleStatus,
} from "../../src/modules/renewal/types"
import { ACTIVITY_LOG_MODULE } from "../../src/modules/activity-log"
import type ActivityLogModuleService from "../../src/modules/activity-log/service"
import {
  ActivityLogActorType,
  ActivityLogEventType,
} from "../../src/modules/activity-log/types"
import { RENEWAL_MODULE } from "../../src/modules/renewal"
import type RenewalModuleService from "../../src/modules/renewal/service"
import { SUBSCRIPTION_MODULE } from "../../src/modules/subscription"
import type SubscriptionModuleService from "../../src/modules/subscription/service"
import {
  createRenewalAttemptSeed,
  createRenewalCycleSeed,
  createProductWithVariant,
  createSubscriptionSeed,
} from "../helpers/renewal-fixtures"
import { SubscriptionFrequencyInterval } from "../../src/modules/subscription/types"
import { PlanOfferFrequencyInterval, PlanOfferScope } from "../../src/modules/plan-offer/types"

medusaIntegrationTestRunner({
  medusaConfigFile: path.resolve(process.cwd(), "integration-tests"),
  env: {
    JWT_SECRET: "supersecret",
    COOKIE_SECRET: "supersecret",
  },
  testSuite: ({ getContainer }) => {
    describe("renewals query and workflows", () => {
      it("lists renewals with filters and latest attempt status", async () => {
        const container = getContainer()
        const activeSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-QUERY-001",
        })
        const pausedSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-QUERY-002",
        })

        const firstCycle = await createRenewalCycleSeed(container, {
          subscription_id: activeSubscription.id,
          status: RenewalCycleStatus.FAILED,
          approval_required: true,
          approval_status: RenewalApprovalStatus.PENDING,
        })
        const secondCycle = await createRenewalCycleSeed(container, {
          subscription_id: pausedSubscription.id,
          status: RenewalCycleStatus.SCHEDULED,
        })

        await createRenewalAttemptSeed(container, {
          renewal_cycle_id: firstCycle.id,
          attempt_no: 1,
          status: RenewalAttemptStatus.FAILED,
          finished_at: new Date(),
          error_code: "renewal_failed",
          error_message: "payment failed",
        })
        await createRenewalAttemptSeed(container, {
          renewal_cycle_id: secondCycle.id,
          attempt_no: 1,
          status: RenewalAttemptStatus.PROCESSING,
        })

        const response = await listAdminRenewals(container, {
          limit: 10,
          offset: 0,
          status: [RenewalCycleStatus.FAILED],
          approval_status: [RenewalApprovalStatus.PENDING],
          last_attempt_status: [RenewalAttemptStatus.FAILED],
        })

        expect(response.count).toEqual(1)
        expect(response.renewals).toHaveLength(1)
        expect(response.renewals[0]).toMatchObject({
          id: firstCycle.id,
          status: RenewalCycleStatus.FAILED,
          last_attempt_status: RenewalAttemptStatus.FAILED,
          approval: expect.objectContaining({
            required: true,
            status: RenewalApprovalStatus.PENDING,
          }),
          subscription: expect.objectContaining({
            reference: "SUB-REN-QUERY-001",
          }),
        })
      })

      it("returns renewal detail with attempts and pending changes", async () => {
        const container = getContainer()
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-DETAIL-001",
        })

        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.FAILED,
          approval_required: true,
          approval_status: RenewalApprovalStatus.PENDING,
          applied_pending_update_data: {
            variant_id: subscription.variant_id,
            variant_title: "Pending Variant",
            frequency_interval: "month",
            frequency_value: 2,
            effective_at: new Date("2026-03-31T10:00:00.000Z").toISOString(),
          },
          metadata: {
            source: "detail-test",
          },
        })

        await createRenewalAttemptSeed(container, {
          renewal_cycle_id: cycle.id,
          attempt_no: 1,
          status: RenewalAttemptStatus.FAILED,
          finished_at: new Date(),
          error_code: "renewal_failed",
          error_message: "failure message",
        })

        const response = await getAdminRenewalDetail(container, cycle.id)

        expect(response.renewal).toMatchObject({
          id: cycle.id,
          status: RenewalCycleStatus.FAILED,
          subscription: expect.objectContaining({
            reference: "SUB-REN-DETAIL-001",
          }),
          pending_changes: expect.objectContaining({
            variant_title: "Pending Variant",
            frequency_value: 2,
          }),
          metadata: {
            source: "detail-test",
          },
        })
        expect(response.renewal.attempts).toHaveLength(1)
        expect(response.renewal.attempts[0]).toMatchObject({
          attempt_no: 1,
          status: RenewalAttemptStatus.FAILED,
          error_message: "failure message",
        })
      })

      it("processes a renewal successfully when skip_next_cycle is enabled", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-WF-001",
          skip_next_cycle: true,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-03-30T12:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        const { result } = await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const updatedSubscription = await subscriptionModule.retrieveSubscription(
          subscription.id
        )
        const attempts = await renewalModule.listRenewalAttempts({
          renewal_cycle_id: cycle.id,
        } as any)

        expect(result.renewal_cycle.status).toEqual(RenewalCycleStatus.SUCCEEDED)
        expect(updatedCycle.status).toEqual(RenewalCycleStatus.SUCCEEDED)
        expect(updatedCycle.generated_order_id).toBeNull()
        expect(updatedSubscription.skip_next_cycle).toBe(false)
        expect(updatedSubscription.last_renewal_at).toBeTruthy()
        expect(attempts).toHaveLength(1)
        expect(attempts[0].status).toEqual(RenewalAttemptStatus.SUCCEEDED)

        const upcomingCycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(upcomingCycles).toHaveLength(2)

        const nextCycle = upcomingCycles.find((record) => record.id !== cycle.id)

        expect(nextCycle).toBeDefined()
        expect(nextCycle?.status).toEqual(RenewalCycleStatus.SCHEDULED)
        expect(new Date(nextCycle!.scheduled_for).toISOString()).toEqual(
          updatedSubscription.next_renewal_at!.toISOString()
        )

        const activityLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_SUCCEEDED,
        } as any)

        expect(activityLogs).toHaveLength(1)
        expect(activityLogs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_SUCCEEDED,
          actor_type: ActivityLogActorType.SCHEDULER,
        })
      })

      it("ensures a single upcoming renewal cycle idempotently", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-ENSURE-001",
          next_renewal_at: new Date("2026-04-10T10:00:00.000Z"),
        })

        await ensureNextRenewalCycleWorkflow(container).run({
          input: {
            subscription_id: subscription.id,
          },
        })

        await ensureNextRenewalCycleWorkflow(container).run({
          input: {
            subscription_id: subscription.id,
          },
        })

        const cycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(cycles).toHaveLength(1)
        expect(cycles[0]).toMatchObject({
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
          approval_required: false,
          approval_status: null,
        })
        expect(new Date(cycles[0].scheduled_for).toISOString()).toEqual(
          "2026-04-10T10:00:00.000Z"
        )
      })

      it("updates the upcoming cycle approval state after scheduling a plan change", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const { product, variant } = await createProductWithVariant(container)

        await createPlanOfferSeed(container, {
          name: "Plan Change Offer",
          scope: PlanOfferScope.VARIANT,
          product_id: product.id,
          variant_id: variant.id,
          allowed_frequencies: [
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 1,
            },
            {
              interval: PlanOfferFrequencyInterval.MONTH,
              value: 2,
            },
          ],
        })

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-ENSURE-PLAN-001",
          product_id: product.id,
          variant_id: variant.id,
          next_renewal_at: new Date("2026-04-12T10:00:00.000Z"),
        })

        await ensureNextRenewalCycleWorkflow(container).run({
          input: {
            subscription_id: subscription.id,
          },
        })

        await scheduleSubscriptionPlanChangeWorkflow(container).run({
          input: {
            id: subscription.id,
            variant_id: variant.id,
            frequency_interval: SubscriptionFrequencyInterval.MONTH,
            frequency_value: 2,
            effective_at: "2026-04-01T10:00:00.000Z",
            requested_by: "user_test",
          },
        })

        const cycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(cycles).toHaveLength(1)
        expect(cycles[0]).toMatchObject({
          approval_required: true,
          approval_status: RenewalApprovalStatus.PENDING,
          approval_decided_at: null,
          approval_decided_by: null,
          approval_reason: null,
        })
      })

      it("recreates an upcoming cycle after resume when none exists", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-RESUME-001",
          status: "paused" as any,
          next_renewal_at: new Date("2026-04-20T10:00:00.000Z"),
        })

        await resumeSubscriptionWorkflow(container).run({
          input: {
            id: subscription.id,
            preserve_billing_anchor: true,
          },
        })

        const cycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(cycles).toHaveLength(1)
        expect(cycles[0].status).toEqual(RenewalCycleStatus.SCHEDULED)
        expect(new Date(cycles[0].scheduled_for).toISOString()).toEqual(
          "2026-04-20T10:00:00.000Z"
        )
      })

      it("removes only scheduled upcoming cycles after pause", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-PAUSE-001",
          next_renewal_at: new Date("2026-04-21T10:00:00.000Z"),
        })

        const scheduledCycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-04-21T10:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-03-21T10:00:00.000Z"),
          status: RenewalCycleStatus.FAILED,
        })

        await pauseSubscriptionWorkflow(container).run({
          input: {
            id: subscription.id,
            reason: "pause reconcile test",
          },
        })

        const cycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(cycles.some((cycle) => cycle.id === scheduledCycle.id)).toBe(false)
        expect(cycles).toHaveLength(1)
        expect(cycles[0].status).toEqual(RenewalCycleStatus.FAILED)
      })

      it("removes only scheduled upcoming cycles after cancel", async () => {
        const container = getContainer()
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-CANCEL-001",
          next_renewal_at: new Date("2026-04-22T10:00:00.000Z"),
        })

        const scheduledCycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-04-22T10:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-03-22T10:00:00.000Z"),
          status: RenewalCycleStatus.PROCESSING,
          attempt_count: 1,
        })

        await cancelSubscriptionWorkflow(container).run({
          input: {
            id: subscription.id,
            reason: "cancel reconcile test",
            effective_at: "immediately",
          },
        })

        const cycles = await renewalModule.listRenewalCycles({
          subscription_id: subscription.id,
        } as any)

        expect(cycles.some((cycle) => cycle.id === scheduledCycle.id)).toBe(false)
        expect(cycles).toHaveLength(1)
        expect(cycles[0].status).toEqual(RenewalCycleStatus.PROCESSING)
      })

      it("marks a renewal as failed when order creation prerequisites are missing", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-WF-FAIL-001",
          cart_id: null,
          skip_next_cycle: false,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("cart_id"),
        })

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const attempts = await renewalModule.listRenewalAttempts({
          renewal_cycle_id: cycle.id,
        } as any)

        expect(updatedCycle.status).toEqual(RenewalCycleStatus.FAILED)
        expect(updatedCycle.last_error).toContain("cart_id")
        expect(attempts).toHaveLength(1)
        expect(attempts[0].status).toEqual(RenewalAttemptStatus.FAILED)
        expect(attempts[0].error_message).toContain("cart_id")

        const activityLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_FAILED,
        } as any)

        expect(activityLogs).toHaveLength(1)
        expect(activityLogs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_FAILED,
          actor_type: ActivityLogActorType.SCHEDULER,
        })
      })

      it("supports retry after a failed renewal once the subscription becomes eligible", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-RETRY-001",
          cart_id: null,
          skip_next_cycle: false,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.SCHEDULED,
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toBeTruthy()

        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          skip_next_cycle: true,
        } as any)

        const { result } = await forceRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            triggered_by: "admin_retry",
            reason: "retry after fixing subscription",
          },
        })

        const updatedCycle = await renewalModule.retrieveRenewalCycle(cycle.id)
        const attempts = await renewalModule.listRenewalAttempts({
          renewal_cycle_id: cycle.id,
        } as any)

        expect(result).toEqual(cycle.id)
        expect(updatedCycle.status).toEqual(RenewalCycleStatus.SUCCEEDED)
        expect(updatedCycle.attempt_count).toEqual(2)
        expect(attempts).toHaveLength(2)
        expect(attempts[0].status).toEqual(RenewalAttemptStatus.FAILED)
        expect(attempts[1].status).toEqual(RenewalAttemptStatus.SUCCEEDED)

        const forceLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_FORCE_REQUESTED,
        } as any)

        expect(forceLogs).toHaveLength(1)
        expect(forceLogs[0]).toMatchObject({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_FORCE_REQUESTED,
          actor_type: ActivityLogActorType.USER,
          actor_id: "admin_retry",
        })
      })

      it("blocks duplicate execution after a successful renewal", async () => {
        const container = getContainer()

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-IDEMP-001",
          skip_next_cycle: true,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
        })

        await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: cycle.id,
            trigger_type: "scheduler",
          },
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("Duplicate execution"),
        })
      })

      it("blocks processing and force-run while renewal is already processing", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-LOCK-001",
          skip_next_cycle: true,
        })
        const cycle = await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          status: RenewalCycleStatus.PROCESSING,
          attempt_count: 1,
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("already processing"),
        })

        await expect(
          forceRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: cycle.id,
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("already processing"),
        })

        const forceLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: subscription.id,
          event_type: ActivityLogEventType.RENEWAL_FORCE_REQUESTED,
        } as any)

        expect(forceLogs).toHaveLength(0)
      })

      it("handles approval required, approved, and rejected transitions", async () => {
        const container = getContainer()
        const activityLogModule =
          container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

        const approvedSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-APPROVAL-001",
          skip_next_cycle: true,
        })
        await createPlanOfferSeed(container, {
          name: "PLAN-REN-APPROVAL-001",
          scope: "variant" as any,
          product_id: approvedSubscription.product_id,
          variant_id: approvedSubscription.variant_id,
          is_enabled: true,
          allowed_frequencies: [
            {
              interval: "month" as any,
              value: 2,
            },
          ],
        })
        await subscriptionModule.updateSubscriptions({
          id: approvedSubscription.id,
          pending_update_data: {
            variant_id: approvedSubscription.variant_id,
            variant_title: "Approved Variant",
            sku: "APPROVED-SKU",
            frequency_interval: "month",
            frequency_value: 2,
            effective_at: null,
          },
        } as any)

        const approvedCycle = await createRenewalCycleSeed(container, {
          subscription_id: approvedSubscription.id,
          approval_required: true,
          approval_status: RenewalApprovalStatus.PENDING,
        })

        await expect(
          processRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: approvedCycle.id,
              trigger_type: "scheduler",
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("requires approval"),
        })

        await approveRenewalChangesWorkflow(container).run({
          input: {
            renewal_cycle_id: approvedCycle.id,
            decided_by: "admin_approved",
            reason: "approved for processing",
          },
        })

        await forceRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: approvedCycle.id,
            triggered_by: "admin_approved",
          },
        })

        const processedApprovedCycle = await renewalModule.retrieveRenewalCycle(
          approvedCycle.id
        )
        expect(processedApprovedCycle.status).toEqual(RenewalCycleStatus.SUCCEEDED)
        expect(processedApprovedCycle.approval_status).toEqual(
          RenewalApprovalStatus.APPROVED
        )

        const approvedLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: approvedSubscription.id,
          event_type: ActivityLogEventType.RENEWAL_APPROVAL_APPROVED,
        } as any)

        expect(approvedLogs).toHaveLength(1)
        expect(approvedLogs[0]).toMatchObject({
          subscription_id: approvedSubscription.id,
          event_type: ActivityLogEventType.RENEWAL_APPROVAL_APPROVED,
          actor_type: ActivityLogActorType.USER,
          actor_id: "admin_approved",
        })

        const rejectedSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-APPROVAL-002",
          skip_next_cycle: true,
        })
        const rejectedCycle = await createRenewalCycleSeed(container, {
          subscription_id: rejectedSubscription.id,
          approval_required: true,
          approval_status: RenewalApprovalStatus.PENDING,
        })

        await rejectRenewalChangesWorkflow(container).run({
          input: {
            renewal_cycle_id: rejectedCycle.id,
            decided_by: "admin_rejected",
            reason: "rejected in test",
          },
        })

        const processedRejectedCycle = await renewalModule.retrieveRenewalCycle(
          rejectedCycle.id
        )
        expect(processedRejectedCycle.approval_status).toEqual(
          RenewalApprovalStatus.REJECTED
        )

        const rejectedLogs = await activityLogModule.listSubscriptionLogs({
          subscription_id: rejectedSubscription.id,
          event_type: ActivityLogEventType.RENEWAL_APPROVAL_REJECTED,
        } as any)

        expect(rejectedLogs).toHaveLength(1)
        expect(rejectedLogs[0]).toMatchObject({
          subscription_id: rejectedSubscription.id,
          event_type: ActivityLogEventType.RENEWAL_APPROVAL_REJECTED,
          actor_type: ActivityLogActorType.USER,
          actor_id: "admin_rejected",
        })

        await expect(
          forceRenewalCycleWorkflow(container).run({
            input: {
              renewal_cycle_id: rejectedCycle.id,
            },
          })
        ).rejects.toMatchObject({
          message: expect.stringContaining("requires approved changes"),
        })
      })

      describe("scheduler discovery and guards for dunning-owned failed cycles", () => {
        const schedulerNow = new Date("2026-04-21T00:00:00.000Z")
        const dueAt = new Date("2026-04-20T10:00:00.000Z")

        async function seedFailedDueCycle(
          reference: string,
          dunningStatus?: DunningCaseStatus
        ) {
          const container = getContainer()
          const subscription = await createSubscriptionSeed(container, {
            reference,
          })
          const cycle = await createRenewalCycleSeed(container, {
            subscription_id: subscription.id,
            status: RenewalCycleStatus.FAILED,
            scheduled_for: dueAt,
            generated_order_id: dunningStatus ? `ord_${reference}` : null,
          })

          if (dunningStatus) {
            await createDunningCaseSeed(container, {
              subscription_id: subscription.id,
              renewal_cycle_id: cycle.id,
              renewal_order_id: `ord_${reference}`,
              status: dunningStatus,
            })
          }

          return { subscription, cycle }
        }

        async function listDueIds() {
          const result = await listDueRenewalCyclesForProcessing(getContainer(), {
            limit: 100,
            offset: 0,
            now: schedulerNow,
          })

          return result.cycles.map((cycle) => cycle.id)
        }

        it.each(Object.values(DunningCaseStatus))(
          "skips a failed cycle whose dunning case is %s",
          async (dunningStatus) => {
            const { cycle } = await seedFailedDueCycle(
              `SUB-REN-SCHED-${dunningStatus}`,
              dunningStatus
            )

            expect(await listDueIds()).not.toContain(cycle.id)
          }
        )

        it("still picks up failed cycles without a dunning case and scheduled cycles", async () => {
          const { cycle: withoutCase } = await seedFailedDueCycle(
            "SUB-REN-SCHED-NONE"
          )
          const container = getContainer()
          const scheduledSubscription = await createSubscriptionSeed(container, {
            reference: "SUB-REN-SCHED-SCHEDULED",
          })
          const scheduled = await createRenewalCycleSeed(container, {
            subscription_id: scheduledSubscription.id,
            status: RenewalCycleStatus.SCHEDULED,
            scheduled_for: dueAt,
          })

          const ids = await listDueIds()

          expect(ids).toEqual(
            expect.arrayContaining([withoutCase.id, scheduled.id])
          )
        })

        it.each([
          DunningCaseStatus.RETRY_SCHEDULED,
          DunningCaseStatus.RECOVERED,
          DunningCaseStatus.UNRECOVERED,
        ])(
          "blocks processRenewalCycleWorkflow and forceRenewalCycleWorkflow when dunning case is %s",
          async (dunningStatus) => {
            const container = getContainer()
            const renewalModule =
              container.resolve<RenewalModuleService>(RENEWAL_MODULE)
            const activityLogModule =
              container.resolve<ActivityLogModuleService>(ACTIVITY_LOG_MODULE)

            const { subscription, cycle } = await seedFailedDueCycle(
              `SUB-REN-GUARD-${dunningStatus}`,
              dunningStatus
            )

            await expect(
              processRenewalCycleWorkflow(container).run({
                input: {
                  renewal_cycle_id: cycle.id,
                  trigger_type: "scheduler",
                },
              })
            ).rejects.toMatchObject({
              message: expect.stringContaining("is managed by dunning case"),
            })

            await expect(
              forceRenewalCycleWorkflow(container).run({
                input: {
                  renewal_cycle_id: cycle.id,
                  triggered_by: "admin_guard_test",
                },
              })
            ).rejects.toMatchObject({
              message: expect.stringContaining("is managed by dunning case"),
            })

            const attempts = await renewalModule.listRenewalAttempts({
              renewal_cycle_id: cycle.id,
            } as any)
            const forceLogs = await activityLogModule.listSubscriptionLogs({
              subscription_id: subscription.id,
              event_type: ActivityLogEventType.RENEWAL_FORCE_REQUESTED,
            } as any)

            expect(attempts).toHaveLength(0)
            expect(forceLogs).toHaveLength(0)
          }
        )
      })

      it("preserves month-end billing day across shorter months during renewal execution", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
        const renewalModule =
          container.resolve<RenewalModuleService>(RENEWAL_MODULE)

        const startAnchoredSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-MONTH-END-START",
          skip_next_cycle: true,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: new Date("2026-02-28T10:00:00.000Z"),
        })
        await subscriptionModule.updateSubscriptions({
          id: startAnchoredSubscription.id,
          started_at: new Date("2026-01-31T10:00:00.000Z"),
        } as any)

        const startAnchoredCycle = await createRenewalCycleSeed(container, {
          subscription_id: startAnchoredSubscription.id,
          scheduled_for: new Date("2026-02-28T10:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: startAnchoredCycle.id,
            trigger_type: "scheduler",
          },
        })

        const updatedStartAnchored =
          await subscriptionModule.retrieveSubscription(startAnchoredSubscription.id)
        const nextStartCycles = await renewalModule.listRenewalCycles({
          subscription_id: startAnchoredSubscription.id,
          status: RenewalCycleStatus.SCHEDULED,
        } as any)

        expect(
          new Date(updatedStartAnchored.next_renewal_at as Date).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")
        expect(nextStartCycles).toHaveLength(1)
        expect(new Date(nextStartCycles[0].scheduled_for).toISOString()).toEqual(
          "2026-03-31T10:00:00.000Z"
        )

        const trialAnchoredSubscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-MONTH-END-TRIAL",
          skip_next_cycle: true,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: new Date("2026-02-28T10:00:00.000Z"),
        })
        await subscriptionModule.updateSubscriptions({
          id: trialAnchoredSubscription.id,
          started_at: new Date("2026-01-17T10:00:00.000Z"),
          trial_ends_at: new Date("2026-01-31T10:00:00.000Z"),
        } as any)

        const trialAnchoredCycle = await createRenewalCycleSeed(container, {
          subscription_id: trialAnchoredSubscription.id,
          scheduled_for: new Date("2026-02-28T10:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        await processRenewalCycleWorkflow(container).run({
          input: {
            renewal_cycle_id: trialAnchoredCycle.id,
            trigger_type: "scheduler",
          },
        })

        const updatedTrialAnchored =
          await subscriptionModule.retrieveSubscription(trialAnchoredSubscription.id)

        expect(
          new Date(updatedTrialAnchored.next_renewal_at as Date).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")
      })

      it("projects effective_scheduled_for on the billing day when skip_next_cycle is enabled", async () => {
        const container = getContainer()
        const subscriptionModule =
          container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

        const subscription = await createSubscriptionSeed(container, {
          reference: "SUB-REN-SKIP-MONTH-END",
          skip_next_cycle: true,
          frequency_interval: SubscriptionFrequencyInterval.MONTH,
          frequency_value: 1,
          next_renewal_at: new Date("2026-02-28T10:00:00.000Z"),
        })
        await subscriptionModule.updateSubscriptions({
          id: subscription.id,
          started_at: new Date("2026-01-31T10:00:00.000Z"),
        } as any)

        await createRenewalCycleSeed(container, {
          subscription_id: subscription.id,
          scheduled_for: new Date("2026-02-28T10:00:00.000Z"),
          status: RenewalCycleStatus.SCHEDULED,
        })

        const listResponse = await listAdminRenewals(container, {
          limit: 10,
          offset: 0,
          subscription_id: subscription.id,
        })

        expect(listResponse.renewals).toHaveLength(1)
        expect(
          new Date(listResponse.renewals[0].scheduled_for).toISOString()
        ).toEqual("2026-02-28T10:00:00.000Z")
        expect(
          new Date(listResponse.renewals[0].effective_scheduled_for).toISOString()
        ).toEqual("2026-03-31T10:00:00.000Z")
      })
    })
  },
})

jest.setTimeout(60 * 1000)
