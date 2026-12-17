import type { MedusaContainer } from "@medusajs/framework/types"
import { resolveProductSubscriptionConfig } from "../../modules/plan-offer/utils/effective-config"
import { RENEWAL_MODULE } from "../../modules/renewal"
import type RenewalModuleService from "../../modules/renewal/service"
import {
  type RenewalAppliedPendingUpdateData,
  RenewalCycleStatus,
} from "../../modules/renewal/types"
import { SUBSCRIPTION_MODULE } from "../../modules/subscription"
import type SubscriptionModuleService from "../../modules/subscription/service"
import {
  SubscriptionFrequencyInterval,
  type SubscriptionPendingUpdateData,
  type SubscriptionPricingSnapshot,
  SubscriptionStatus,
} from "../../modules/subscription/types"
import {
  addSubscriptionCadence,
  getSubscriptionBillingDay,
} from "../../modules/subscription/utils/effective-next-renewal"
import { buildSubscriptionPricingSnapshot } from "../../modules/subscription/utils/pricing-snapshot"
import { ensureRenewalOrderLinks } from "./ensure-renewal-order-links"

export type CloseRecoveredRenewalCycleProductSnapshot = {
  product_id?: string
  product_title?: string | null
  variant_id?: string
  variant_title?: string | null
  sku?: string | null
}

export type CloseRecoveredRenewalCycleSubscription = {
  id: string
  status: SubscriptionStatus
  product_id?: string
  variant_id: string
  frequency_interval: SubscriptionFrequencyInterval
  frequency_value: number
  started_at: Date | string
  trial_ends_at: Date | string | null
  next_renewal_at: Date | string | null
  last_renewal_at: Date | string | null
  cancelled_at: Date | string | null
  product_snapshot: CloseRecoveredRenewalCycleProductSnapshot | null
  pricing_snapshot: SubscriptionPricingSnapshot | null
  pending_update_data: SubscriptionPendingUpdateData | null
}

export type CloseRecoveredRenewalCycleInput = {
  renewal_cycle_id: string | null
  renewal_order_id: string | null
  subscription: CloseRecoveredRenewalCycleSubscription
  finished_at: Date
}

type RenewalCycleRecord = {
  id: string
  status: RenewalCycleStatus
  scheduled_for: Date | string
  processed_at: Date | string | null
  generated_order_id: string | null
  applied_pending_update_data: RenewalAppliedPendingUpdateData | null
  last_error: string | null
  metadata: Record<string, unknown> | null
}

export type CloseRecoveredRenewalCycleResult = {
  updated_cycle: boolean
  previous_cycle: {
    id: string
    status: RenewalCycleStatus
    processed_at: Date | null
    generated_order_id: string | null
    last_error: string | null
  } | null
  previous_subscription: {
    id: string
    variant_id: string
    frequency_interval: SubscriptionFrequencyInterval
    frequency_value: number
    product_snapshot: CloseRecoveredRenewalCycleProductSnapshot | null
    pricing_snapshot: SubscriptionPricingSnapshot | null
    next_renewal_at: Date | null
    last_renewal_at: Date | null
    pending_update_data: SubscriptionPendingUpdateData | null
  } | null
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (!value) {
    return null
  }

  const parsed = value instanceof Date ? value : new Date(value)

  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function resolveNextRenewalAt(
  subscription: CloseRecoveredRenewalCycleSubscription,
  computedNextRenewalAt: Date
): Date | null {
  if (
    subscription.status === SubscriptionStatus.CANCELLED ||
    Boolean(subscription.cancelled_at)
  ) {
    return null
  }

  return computedNextRenewalAt
}

async function resolveRecoveredPricingSnapshot(
  container: MedusaContainer,
  cycle: RenewalCycleRecord,
  subscription: CloseRecoveredRenewalCycleSubscription,
  appliedPendingChanges: RenewalAppliedPendingUpdateData
): Promise<SubscriptionPricingSnapshot | null> {
  if (cycle.metadata && "applied_pricing_snapshot" in cycle.metadata) {
    return (cycle.metadata.applied_pricing_snapshot ??
      null) as SubscriptionPricingSnapshot | null
  }

  const productId =
    subscription.product_id ?? subscription.product_snapshot?.product_id

  if (!productId) {
    return subscription.pricing_snapshot
  }

  const effectiveConfig = await resolveProductSubscriptionConfig(container, {
    product_id: productId,
    variant_id: appliedPendingChanges.variant_id,
  })

  return buildSubscriptionPricingSnapshot(
    effectiveConfig.discount_per_frequency,
    appliedPendingChanges.frequency_interval,
    appliedPendingChanges.frequency_value
  )
}

/**
 * Closes the originating renewal cycle once dunning recovers payment (or an
 * admin marks the case recovered), mirroring first-attempt renewal success:
 * - ensures renewal_cycle <-> order and subscription <-> order links exist
 * - transitions the cycle to `succeeded` and links `generated_order_id`
 * - applies any `applied_pending_update_data` captured by the failed attempt
 * - advances `next_renewal_at` and `last_renewal_at` without reviving cancelled
 *   subscriptions or moving a later `next_renewal_at` backwards.
 */
export async function closeRecoveredRenewalCycle(
  container: MedusaContainer,
  input: CloseRecoveredRenewalCycleInput
): Promise<CloseRecoveredRenewalCycleResult> {
  if (!input.renewal_cycle_id) {
    return {
      updated_cycle: false,
      previous_cycle: null,
      previous_subscription: null,
    }
  }

  const renewalModule = container.resolve<RenewalModuleService>(RENEWAL_MODULE)
  const subscriptionModule =
    container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

  const cycle = (await renewalModule.retrieveRenewalCycle(
    input.renewal_cycle_id
  )) as unknown as RenewalCycleRecord

  const resolvedOrderId =
    input.renewal_order_id ?? cycle.generated_order_id ?? null

  if (resolvedOrderId) {
    await ensureRenewalOrderLinks(container, {
      renewal_cycle_id: cycle.id,
      subscription_id: input.subscription.id,
      order_id: resolvedOrderId,
    })
  }

  if (cycle.status === RenewalCycleStatus.SUCCEEDED) {
    return {
      updated_cycle: false,
      previous_cycle: null,
      previous_subscription: null,
    }
  }

  const previousCycle = {
    id: cycle.id,
    status: cycle.status,
    processed_at: toDateOrNull(cycle.processed_at),
    generated_order_id: cycle.generated_order_id,
    last_error: cycle.last_error,
  }

  const previousSubscription = {
    id: input.subscription.id,
    variant_id: input.subscription.variant_id,
    frequency_interval: input.subscription.frequency_interval,
    frequency_value: input.subscription.frequency_value,
    product_snapshot: input.subscription.product_snapshot,
    pricing_snapshot: input.subscription.pricing_snapshot,
    next_renewal_at: toDateOrNull(input.subscription.next_renewal_at),
    last_renewal_at: toDateOrNull(input.subscription.last_renewal_at),
    pending_update_data: input.subscription.pending_update_data,
  }

  await renewalModule.updateRenewalCycles({
    id: cycle.id,
    status: RenewalCycleStatus.SUCCEEDED,
    processed_at: input.finished_at,
    generated_order_id: resolvedOrderId,
    last_error: null,
  })

  const appliedPendingChanges = cycle.applied_pending_update_data
  const nextVariantId =
    appliedPendingChanges?.variant_id ?? input.subscription.variant_id
  const nextInterval =
    appliedPendingChanges?.frequency_interval ??
    input.subscription.frequency_interval
  const nextValue =
    appliedPendingChanges?.frequency_value ?? input.subscription.frequency_value
  const nextProductSnapshot = appliedPendingChanges
    ? {
        ...(input.subscription.product_snapshot ?? {}),
        product_id:
          input.subscription.product_snapshot?.product_id ??
          input.subscription.product_id ??
          "",
        product_title: input.subscription.product_snapshot?.product_title ?? "",
        variant_id: appliedPendingChanges.variant_id,
        variant_title: appliedPendingChanges.variant_title,
        sku:
          input.subscription.pending_update_data?.sku ??
          input.subscription.product_snapshot?.sku ??
          null,
      }
    : undefined

  const computedNextRenewalAt = addSubscriptionCadence(
    new Date(cycle.scheduled_for),
    nextInterval,
    nextValue,
    getSubscriptionBillingDay(input.subscription)
  )

  const nextPricingSnapshot = appliedPendingChanges
    ? await resolveRecoveredPricingSnapshot(
        container,
        cycle,
        input.subscription,
        appliedPendingChanges
      )
    : undefined

  const shouldClearPendingUpdate =
    Boolean(appliedPendingChanges) &&
    Boolean(input.subscription.pending_update_data) &&
    input.subscription.pending_update_data!.variant_id ===
      appliedPendingChanges!.variant_id &&
    input.subscription.pending_update_data!.frequency_interval ===
      appliedPendingChanges!.frequency_interval &&
    input.subscription.pending_update_data!.frequency_value ===
      appliedPendingChanges!.frequency_value

  await subscriptionModule.updateSubscriptions({
    id: input.subscription.id,
    variant_id: nextVariantId,
    frequency_interval: nextInterval,
    frequency_value: nextValue,
    ...(nextProductSnapshot ? { product_snapshot: nextProductSnapshot } : {}),
    ...(appliedPendingChanges
      ? { pricing_snapshot: nextPricingSnapshot ?? null }
      : {}),
    next_renewal_at: resolveNextRenewalAt(
      input.subscription,
      computedNextRenewalAt
    ),
    last_renewal_at: input.finished_at,
    pending_update_data: shouldClearPendingUpdate
      ? null
      : input.subscription.pending_update_data,
  })

  return {
    updated_cycle: true,
    previous_cycle: previousCycle,
    previous_subscription: previousSubscription,
  }
}
