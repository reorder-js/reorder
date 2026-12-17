import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk"
import { DUNNING_MODULE } from "../../modules/dunning"
import type DunningModuleService from "../../modules/dunning/service"
import { DunningCaseStatus } from "../../modules/dunning/types"
import { dunningErrors } from "../../modules/dunning/utils/errors"
import { RENEWAL_MODULE } from "../../modules/renewal"
import type RenewalModuleService from "../../modules/renewal/service"
import { SUBSCRIPTION_MODULE } from "../../modules/subscription"
import type SubscriptionModuleService from "../../modules/subscription/service"
import { SubscriptionStatus } from "../../modules/subscription/types"
import {
  closeRecoveredRenewalCycle,
  type CloseRecoveredRenewalCycleResult,
  type CloseRecoveredRenewalCycleSubscription,
} from "../utils/close-recovered-renewal-cycle"

type SubscriptionRecord = CloseRecoveredRenewalCycleSubscription

type DunningCaseRecord = {
  id: string
  subscription_id: string
  renewal_cycle_id: string
  renewal_order_id: string | null
  status: DunningCaseStatus
  next_retry_at: Date | null
  recovered_at: Date | null
  closed_at: Date | null
  recovery_reason: string | null
  metadata: Record<string, unknown> | null
}

export type MarkDunningRecoveredStepInput = {
  dunning_case_id: string
  triggered_by?: string | null
  reason?: string | null
}

type Compensation = {
  previous_case: {
    id: string
    status: DunningCaseStatus
    next_retry_at: Date | null
    recovered_at: Date | null
    closed_at: Date | null
    recovery_reason: string | null
    metadata: Record<string, unknown> | null
  }
  previous_subscription:
    | (NonNullable<CloseRecoveredRenewalCycleResult["previous_subscription"]> & {
        status: SubscriptionStatus
      })
    | null
  previous_cycle: CloseRecoveredRenewalCycleResult["previous_cycle"]
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (!value) {
    return null
  }

  const parsed = value instanceof Date ? value : new Date(value)

  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function appendAuditMetadata(
  metadata: Record<string, unknown> | null,
  action: string,
  input: MarkDunningRecoveredStepInput,
  at: string
) {
  const existing = Array.isArray(metadata?.manual_actions)
    ? [...(metadata?.manual_actions as Record<string, unknown>[])]
    : []

  existing.push({
    action,
    who: input.triggered_by ?? null,
    when: at,
    reason: input.reason ?? null,
  })

  return {
    ...(metadata ?? {}),
    manual_actions: existing,
    last_manual_action: existing[existing.length - 1],
  }
}

export const markDunningRecoveredStep = createStep(
  "mark-dunning-recovered",
  async function (
    input: MarkDunningRecoveredStepInput,
    { container }
  ) {
    const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)
    const subscriptionModule =
      container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

    const dunningCase = (await dunningModule.retrieveDunningCase(
      input.dunning_case_id
    )) as unknown as DunningCaseRecord

    if (dunningCase.status === DunningCaseStatus.RECOVERED) {
      throw dunningErrors.alreadyRecovered(dunningCase.id)
    }

    if (dunningCase.status === DunningCaseStatus.UNRECOVERED) {
      throw dunningErrors.alreadyUnrecovered(dunningCase.id)
    }

    if (dunningCase.status === DunningCaseStatus.RETRYING) {
      throw dunningErrors.retryInFlightTransitionBlocked(
        dunningCase.id,
        "be marked recovered"
      )
    }

    const subscription = (await subscriptionModule.retrieveSubscription(
      dunningCase.subscription_id
    )) as unknown as SubscriptionRecord
    const changedAt = new Date()

    const updatedCase = await dunningModule.updateDunningCases({
      id: dunningCase.id,
      status: DunningCaseStatus.RECOVERED,
      next_retry_at: null,
      recovered_at: changedAt,
      closed_at: changedAt,
      recovery_reason: "marked_recovered_by_admin",
      metadata: appendAuditMetadata(
        dunningCase.metadata,
        "mark_recovered",
        input,
        changedAt.toISOString()
      ),
    })

    const wasPastDue = subscription.status === SubscriptionStatus.PAST_DUE

    if (wasPastDue) {
      await subscriptionModule.updateSubscriptions({
        id: subscription.id,
        status: SubscriptionStatus.ACTIVE,
      })
    }

    const closureResult = await closeRecoveredRenewalCycle(container, {
      renewal_cycle_id: dunningCase.renewal_cycle_id,
      renewal_order_id: dunningCase.renewal_order_id,
      subscription,
      finished_at: changedAt,
    })

    const previousSubscription =
      wasPastDue || closureResult.updated_cycle
        ? {
            id: subscription.id,
            status: subscription.status,
            variant_id: subscription.variant_id,
            frequency_interval: subscription.frequency_interval,
            frequency_value: subscription.frequency_value,
            product_snapshot: subscription.product_snapshot,
            pricing_snapshot: subscription.pricing_snapshot,
            next_renewal_at: toDateOrNull(subscription.next_renewal_at),
            last_renewal_at: toDateOrNull(subscription.last_renewal_at),
            pending_update_data: subscription.pending_update_data,
          }
        : null

    return new StepResponse(updatedCase, {
      previous_case: {
        id: dunningCase.id,
        status: dunningCase.status,
        next_retry_at: dunningCase.next_retry_at,
        recovered_at: dunningCase.recovered_at,
        closed_at: dunningCase.closed_at,
        recovery_reason: dunningCase.recovery_reason,
        metadata: dunningCase.metadata,
      },
      previous_subscription: previousSubscription,
      previous_cycle: closureResult.previous_cycle,
    } satisfies Compensation)
  },
  async function (compensation: Compensation, { container }) {
    if (!compensation) {
      return
    }

    const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)
    const subscriptionModule =
      container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
    const renewalModule =
      container.resolve<RenewalModuleService>(RENEWAL_MODULE)

    await dunningModule.updateDunningCases(compensation.previous_case)

    if (compensation.previous_subscription) {
      const { product_snapshot, ...rest } = compensation.previous_subscription

      await subscriptionModule.updateSubscriptions({
        ...rest,
        ...(product_snapshot ? { product_snapshot } : {}),
      })
    }

    if (compensation.previous_cycle) {
      await renewalModule.updateRenewalCycles(compensation.previous_cycle)
    }
  }
)
