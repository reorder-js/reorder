import {
  IPaymentModuleService,
  Logger,
  MedusaContainer,
  PaymentCollectionDTO,
} from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createStep, StepResponse } from "@medusajs/framework/workflows-sdk"
import { BigNumberInput } from "@medusajs/types"
import {
  capturePaymentWorkflow,
  createOrUpdateOrderPaymentCollectionWorkflow,
  createPaymentSessionsWorkflow,
} from "@medusajs/medusa/core-flows"
import { DUNNING_MODULE } from "../../modules/dunning"
import type DunningModuleService from "../../modules/dunning/service"
import {
  DunningAttemptStatus,
  DunningCaseStatus,
  type DunningRetrySchedule,
} from "../../modules/dunning/types"
import { dunningErrors } from "../../modules/dunning/utils/errors"
import {
  classifyDunningFailure,
  createDunningCorrelationId,
  getDunningErrorMessage,
  isAlertableDunningFailure,
  logDunningEvent,
} from "../../modules/dunning/utils/observability"
import { calculateNextRetryAt } from "../../modules/dunning/utils/retry-schedule"
import { SUBSCRIPTION_MODULE } from "../../modules/subscription"
import type SubscriptionModuleService from "../../modules/subscription/service"
import {
  SubscriptionFrequencyInterval,
  type SubscriptionPendingUpdateData,
  type SubscriptionPricingSnapshot,
  SubscriptionStatus,
} from "../../modules/subscription/types"
import { subscriptionErrors } from "../../modules/subscription/utils/errors"
import { closeRecoveredRenewalCycle } from "../utils/close-recovered-renewal-cycle"
import {
  applyDunningDiscount,
  assertValidManualDunningDiscount,
  decideDunningDiscount,
  loadOfferDunningDiscount,
  type DunningDiscountApplication,
  type DunningDiscountRequest,
  type DunningDiscountSubscription,
} from "./dunning-discount"
import type { DunningDiscountSource } from "../../modules/dunning/types"

type SubscriptionRecord = DunningDiscountSubscription & {
  id: string
  status: SubscriptionStatus
  customer_id: string
  frequency_interval: SubscriptionFrequencyInterval
  frequency_value: number
  started_at: Date
  trial_ends_at: Date | null
  next_renewal_at: Date | null
  last_renewal_at: Date | null
  cancelled_at: Date | null
  pricing_snapshot: SubscriptionPricingSnapshot | null
  pending_update_data: SubscriptionPendingUpdateData | null
  payment_context: {
    payment_provider_id: string | null
    payment_method_reference: string | null
  } | null
}

type DunningCaseRecord = {
  id: string
  subscription_id: string
  renewal_cycle_id: string
  renewal_order_id: string | null
  status: DunningCaseStatus
  attempt_count: number
  max_attempts: number
  retry_schedule: DunningRetrySchedule | null
  next_retry_at: Date | null
  last_payment_error_code: string | null
  last_payment_error_message: string | null
  last_attempt_at: Date | null
  recovered_at: Date | null
  closed_at: Date | null
  recovery_reason: string | null
  discount_applied_at: Date | null
  metadata: Record<string, unknown> | null
  created_at?: Date | string
}

type DunningAttemptRecord = {
  id: string
  dunning_case_id: string
  attempt_no: number
  started_at: Date
  finished_at: Date | null
  status: DunningAttemptStatus
  error_code: string | null
  error_message: string | null
  payment_reference: string | null
  metadata: Record<string, unknown> | null
}

type RetryTransitionSnapshot = {
  status: DunningCaseStatus
  attempt_count: number
  next_retry_at: Date | null
  last_attempt_at: Date | null
  metadata: Record<string, unknown> | null
}

type OrderRecord = {
  id: string
  total?: number | string | null
}

type PaymentSessionRecord = {
  id: string
  status?: string | null
  context?: Record<string, unknown> | null
}

type PaymentRecord = {
  id: string
  amount: BigNumberInput
}

type PaymentRetryOutcome =
  | {
      kind: "recovery"
      payment_reference: string | null
      error_code: null
      error_message: null
    }
  | {
      kind: "temporary_failure" | "permanent_failure"
      payment_reference: string | null
      error_code: string
      error_message: string
    }

type PaymentRetryResult = PaymentRetryOutcome & {
  charged_amount: number | null
}

export type RunDunningRetryStepInput = {
  dunning_case_id: string
  now?: string | Date | null
  ignore_schedule?: boolean
  triggered_by?: string | null
  reason?: string | null
  correlation_id?: string | null
  // Manual Admin request to apply a dunning discount on this attempt.
  apply_discount?: DunningDiscountRequest | null
}

export type RunDunningRetryDiscountSummary = {
  percentage: number
  source: DunningDiscountSource
  discount_amount: number
  base_amount: number
  previous_total: number
  credit_line_id: string
  subscription: {
    id: string
    customer_id: string
    reference: string
    customer_name: string | null
    product_title: string | null
    variant_title: string | null
  }
}

export type RunDunningRetryStepOutput = {
  dunning_case_id: string
  subscription_id: string
  dunning_attempt_id: string
  outcome: "recovered" | "retry_scheduled" | "unrecovered"
  subscription_status: SubscriptionStatus
  correlation_id: string
  attempt_no: number
  time_to_recover_ms?: number | null
  charged_amount: number | null
  // Set only when a dunning discount was applied on this attempt.
  discount: RunDunningRetryDiscountSummary | null
}

function appendRetryAuditMetadata(
  metadata: Record<string, unknown> | null,
  input: RunDunningRetryStepInput,
  at: string
) {
  const nextMetadata: Record<string, unknown> = {
    ...(metadata ?? {}),
    last_retry_triggered_by: input.triggered_by ?? null,
    last_retry_reason: input.reason ?? null,
  }

  if (!input.ignore_schedule) {
    return nextMetadata
  }

  const existing = Array.isArray(metadata?.manual_actions)
    ? [...(metadata?.manual_actions as Record<string, unknown>[])]
    : []

  existing.push({
    action: "retry_now",
    who: input.triggered_by ?? null,
    when: at,
    reason: input.reason ?? null,
  })

  return {
    ...nextMetadata,
    manual_actions: existing,
    last_manual_action: existing[existing.length - 1],
  }
}

function normalizeNow(now?: string | Date | null) {
  if (!now) {
    return new Date()
  }

  const normalized = now instanceof Date ? now : new Date(now)

  if (Number.isNaN(normalized.getTime())) {
    throw dunningErrors.invalidData("Dunning retry 'now' must be a valid date")
  }

  return normalized
}

async function loadDunningCase(
  container: MedusaContainer,
  id: string
): Promise<DunningCaseRecord> {
  const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)

  try {
    return (await dunningModule.retrieveDunningCase(id)) as DunningCaseRecord
  } catch {
    throw dunningErrors.notFound("DunningCase", id)
  }
}

async function loadSubscription(
  container: MedusaContainer,
  id: string
): Promise<SubscriptionRecord> {
  const subscriptionModule =
    container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)

  try {
    // JSON snapshot columns are typed loosely by the model; the domain types
    // describe the shape the subscription workflows write into them.
    return (await subscriptionModule.retrieveSubscription(
      id
    )) as unknown as SubscriptionRecord
  } catch {
    throw subscriptionErrors.notFound("Subscription", id)
  }
}

async function getNextAttemptNo(
  container: MedusaContainer,
  dunningCase: DunningCaseRecord
) {
  const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)
  const attempts = (await dunningModule.listDunningAttempts({
    dunning_case_id: dunningCase.id,
  } as any)) as DunningAttemptRecord[]

  const highestAttemptNo = attempts.reduce((max, attempt) => {
    return Math.max(max, attempt.attempt_no ?? 0)
  }, 0)

  return Math.max(dunningCase.attempt_count, highestAttemptNo) + 1
}

async function loadOrderTotal(
  container: MedusaContainer,
  id: string
): Promise<number> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: ["id", "total"],
    filters: {
      id: [id],
    },
  })

  const order = (data as OrderRecord[])[0]

  if (!order) {
    throw dunningErrors.notFound("Order", id)
  }

  return Number(order.total ?? 0)
}

function validateRetryableCase(
  dunningCase: DunningCaseRecord,
  now: Date,
  ignoreSchedule?: boolean
) {
  if (dunningCase.status === DunningCaseStatus.RECOVERED) {
    throw dunningErrors.alreadyRecovered(dunningCase.id)
  }

  if (dunningCase.status === DunningCaseStatus.UNRECOVERED) {
    throw dunningErrors.alreadyUnrecovered(dunningCase.id)
  }

  if (dunningCase.status === DunningCaseStatus.RETRYING) {
    throw dunningErrors.retryAlreadyProcessing(dunningCase.id)
  }

  if (!dunningCase.renewal_order_id) {
    throw dunningErrors.invalidData(
      `DunningCase '${dunningCase.id}' is missing renewal_order_id`
    )
  }

  if (!dunningCase.retry_schedule) {
    throw dunningErrors.invalidData(
      `DunningCase '${dunningCase.id}' is missing retry_schedule`
    )
  }

  if (!ignoreSchedule && !dunningCase.next_retry_at) {
    throw dunningErrors.retryNotDue(dunningCase.id)
  }

  if (!ignoreSchedule && dunningCase.next_retry_at && dunningCase.next_retry_at > now) {
    throw dunningErrors.retryNotDue(dunningCase.id)
  }

  if (dunningCase.attempt_count >= dunningCase.max_attempts) {
    throw dunningErrors.maxAttemptsExceeded(dunningCase.id)
  }
}

function classifyPaymentRetryFailure(
  error: unknown,
  paymentSessionStatus?: string | null
): PaymentRetryOutcome {
  const message = getDunningErrorMessage(error)
  const normalizedMessage = message.toLowerCase()
  const normalizedStatus = String(paymentSessionStatus ?? "").toLowerCase()
  const normalizedErrorCode = readPaymentErrorCode(error)

  if (
    normalizedStatus === "requires_more" ||
    normalizedStatus === "canceled" ||
    normalizedStatus === "cancelled"
  ) {
    return {
      kind: "permanent_failure",
      payment_reference: null,
      error_code: normalizedStatus || "payment_requires_manual_action",
      error_message: message,
    }
  }

  if (
    normalizedErrorCode === "insufficient_funds" ||
    normalizedErrorCode === "generic_decline" ||
    normalizedErrorCode === "do_not_honor"
  ) {
    return {
      kind: "temporary_failure",
      payment_reference: null,
      error_code: normalizedErrorCode,
      error_message: message,
    }
  }

  if (
    normalizedMessage.includes("missing payment retry context") ||
    normalizedMessage.includes("doesn't have a collectible total") ||
    normalizedMessage.includes("no payment collection is available") ||
    normalizedMessage.includes("expired") ||
    normalizedMessage.includes("declined") ||
    normalizedMessage.includes("requires payment method") ||
    normalizedMessage.includes("requires more")
  ) {
    return {
      kind: "permanent_failure",
      payment_reference: null,
      error_code: normalizedStatus || "payment_declined",
      error_message: message,
    }
  }

  if (
    normalizedStatus === "pending" ||
    normalizedStatus === "error" ||
    normalizedMessage.includes("insufficient") ||
    normalizedMessage.includes("generic_decline") ||
    normalizedMessage.includes("do_not_honor") ||
    normalizedMessage.includes("timeout") ||
    normalizedMessage.includes("temporar") ||
    normalizedMessage.includes("network") ||
    normalizedMessage.includes("unavailable")
  ) {
    return {
      kind: "temporary_failure",
      payment_reference: null,
      error_code: normalizedStatus || "payment_retryable_error",
      error_message: message,
    }
  }

  return {
    kind: "temporary_failure",
    payment_reference: null,
    error_code:
      normalizedErrorCode || normalizedStatus || "payment_retry_failed",
    error_message: message,
  }
}

function readPaymentErrorCode(error: unknown, depth = 0): string | null {
  if (!error || typeof error !== "object" || depth > 3) {
    return null
  }

  const record = error as Record<string, unknown>
  const candidates = [
    record.code,
    record.decline_code,
    record.error,
    record.details,
    (record.cause as Record<string, unknown> | undefined)?.code,
    (record.cause as Record<string, unknown> | undefined)?.decline_code,
    (record.payment_intent as Record<string, unknown> | undefined)?.last_payment_error,
    (record.raw as Record<string, unknown> | undefined)?.code,
    (record.raw as Record<string, unknown> | undefined)?.decline_code,
  ]

  for (const candidate of candidates) {
    const value = readNestedErrorCode(candidate)

    if (value) {
      return value
    }
  }

  for (const nestedRecord of [record.error, record.cause, record.details]) {
    if (nestedRecord && typeof nestedRecord === "object") {
      const nestedCode = readPaymentErrorCode(nestedRecord, depth + 1)

      if (nestedCode) {
        return nestedCode
      }
    }
  }

  return null
}

function readNestedErrorCode(value: unknown): string | null {
  if (!value) {
    return null
  }

  if (typeof value === "string" && value.trim()) {
    return value.trim().toLowerCase()
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const candidates = [record.code, record.decline_code]

    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return candidate.trim().toLowerCase()
      }
    }
  }

  return null
}

async function executePaymentRetry(
  container: MedusaContainer,
  subscription: SubscriptionRecord,
  renewalOrderId: string
): Promise<PaymentRetryResult> {
  let paymentSession: PaymentSessionRecord | null = null
  let chargedAmount: number | null = null

  try {
    const paymentContext = subscription.payment_context

    if (
      !paymentContext?.payment_provider_id ||
      !paymentContext.payment_method_reference
    ) {
      throw dunningErrors.invalidData(
        `Subscription '${subscription.id}' is missing payment retry context`
      )
    }

    const total = await loadOrderTotal(container, renewalOrderId)

    if (total <= 0) {
      throw dunningErrors.invalidData(
        `Renewal order '${renewalOrderId}' doesn't have a collectible total`
      )
    }

    chargedAmount = total

    const paymentCollections =
      await createOrUpdateOrderPaymentCollectionWorkflow(container).run({
        input: {
          order_id: renewalOrderId,
          amount: total,
        },
      })

    const rawPaymentCollection = paymentCollections.result as
      | PaymentCollectionDTO
      | PaymentCollectionDTO[]
      | undefined
    const paymentCollection = Array.isArray(rawPaymentCollection)
      ? rawPaymentCollection[0]
      : rawPaymentCollection

    if (!paymentCollection) {
      throw dunningErrors.invalidData(
        `No payment collection is available for renewal order '${renewalOrderId}'`
      )
    }

    const paymentSessionResult = await createPaymentSessionsWorkflow(container).run({
      input: {
        payment_collection_id: paymentCollection.id,
        provider_id: paymentContext.payment_provider_id,
        customer_id: subscription.customer_id,
        data: {
          payment_method: paymentContext.payment_method_reference,
          off_session: true,
          confirm: true,
          capture_method: "automatic",
        },
      },
    })

    paymentSession = paymentSessionResult.result as PaymentSessionRecord

    const paymentModule =
      container.resolve<IPaymentModuleService>(Modules.PAYMENT)
    const payment = (await paymentModule.authorizePaymentSession(
      paymentSession.id,
      paymentSession.context ?? {}
    )) as PaymentRecord | null

    if (!payment?.id) {
      return {
        kind: "temporary_failure",
        payment_reference: paymentSession.id,
        error_code: "payment_authorization_missing",
        error_message: "Payment authorization did not return a payment reference",
        charged_amount: chargedAmount,
      }
    }

    await capturePaymentWorkflow(container).run({
      input: {
        payment_id: payment.id,
        amount: payment.amount,
      },
    })

    return {
      kind: "recovery",
      payment_reference: payment.id,
      error_code: null,
      error_message: null,
      charged_amount: chargedAmount,
    }
  } catch (error) {
    let paymentSessionStatus: string | null = paymentSession?.status ?? null

    if (paymentSession?.id) {
      const paymentModule =
        container.resolve<IPaymentModuleService>(Modules.PAYMENT)
      const sessions = (await paymentModule.listPaymentSessions({
        id: [paymentSession.id],
      })) as PaymentSessionRecord[]

      paymentSessionStatus = sessions[0]?.status ?? paymentSessionStatus
    }

    const outcome = classifyPaymentRetryFailure(error, paymentSessionStatus)

    return {
      ...outcome,
      payment_reference: paymentSession?.id ?? outcome.payment_reference,
      charged_amount: chargedAmount,
    }
  }
}

async function applyDunningDiscountForAttempt(params: {
  container: MedusaContainer
  logger: Pick<Logger, "info" | "warn" | "error">
  dunningModule: DunningModuleService
  dunningCase: DunningCaseRecord
  subscription: SubscriptionRecord
  attemptId: string
  attemptNo: number
  manualRequest: DunningDiscountRequest | null
  isScheduledRun: boolean
  now: Date
  correlationId: string
}): Promise<RunDunningRetryDiscountSummary | null> {
  const { dunningCase, subscription } = params
  const alreadyApplied = Boolean(dunningCase.discount_applied_at)
  const isAutomaticCandidate =
    !params.manualRequest &&
    params.isScheduledRun &&
    !alreadyApplied &&
    params.attemptNo >= dunningCase.max_attempts

  // The offer is only read when the automatic discount could apply.
  const offerDunningDiscount = isAutomaticCandidate
    ? await loadOfferDunningDiscount(params.container, subscription)
    : null

  const decision = decideDunningDiscount({
    manual_request: params.manualRequest,
    is_scheduled_run: params.isScheduledRun,
    attempt_no: params.attemptNo,
    max_attempts: dunningCase.max_attempts,
    already_applied: alreadyApplied,
    offer_dunning_discount: offerDunningDiscount,
  })

  if (!decision.apply) {
    return null
  }

  const application: DunningDiscountApplication = await applyDunningDiscount(
    params.container,
    {
      dunning_case_id: dunningCase.id,
      renewal_order_id: dunningCase.renewal_order_id!,
      subscription,
      decision,
      now: params.now,
    }
  )

  const logContext = {
    correlation_id: params.correlationId,
    dunning_case_id: dunningCase.id,
    subscription_id: dunningCase.subscription_id,
    renewal_cycle_id: dunningCase.renewal_cycle_id,
    attempt_no: params.attemptNo,
  }

  if (application.status === "skipped") {
    if (application.notification_error) {
      await params.dunningModule.updateDunningAttempts({
        id: params.attemptId,
        notification_error: application.notification_error,
      })
    }

    logDunningEvent(params.logger, "warn", {
      event: "dunning.discount",
      outcome: "blocked",
      ...logContext,
      message:
        application.notification_error ??
        `Dunning discount skipped: ${application.reason}`,
      metadata: {
        skip_reason: application.reason,
        discount_source: decision.source,
        discount_percentage: decision.percentage,
      },
    })

    return null
  }

  await params.dunningModule.updateDunningCases({
    id: dunningCase.id,
    discount_applied_at: params.now,
    discount_percentage: application.percentage,
    discount_amount: application.discount_amount,
    discount_source: application.source,
    discount_credit_line_id: application.credit_line_id,
  })

  await params.dunningModule.updateDunningAttempts({
    id: params.attemptId,
    discount_applied: true,
    customer_notified_at: application.customer_notified_at,
  })

  logDunningEvent(params.logger, "info", {
    event: "dunning.discount",
    outcome: "succeeded",
    ...logContext,
    metadata: {
      discount_source: application.source,
      discount_percentage: application.percentage,
      discount_amount: application.discount_amount,
      previous_total: application.previous_total,
    },
  })

  return {
    percentage: application.percentage,
    source: application.source,
    discount_amount: application.discount_amount,
    base_amount: application.base_amount,
    previous_total: application.previous_total,
    credit_line_id: application.credit_line_id,
    subscription: {
      id: subscription.id,
      customer_id: subscription.customer_id,
      reference: subscription.reference,
      customer_name: subscription.customer_snapshot?.full_name ?? null,
      product_title: subscription.product_snapshot?.product_title ?? null,
      variant_title: subscription.product_snapshot?.variant_title ?? null,
    },
  }
}

export const runDunningRetryStep = createStep(
  "run-dunning-retry",
  async function (
    input: RunDunningRetryStepInput,
    { container }
  ) {
    const logger = container.resolve("logger")
    const dunningModule = container.resolve<DunningModuleService>(DUNNING_MODULE)
    const subscriptionModule =
      container.resolve<SubscriptionModuleService>(SUBSCRIPTION_MODULE)
    const now = normalizeNow(input.now)
    const startedAtMs = Date.now()
    const correlationId =
      input.correlation_id ??
      createDunningCorrelationId(`dunning-retry-${input.ignore_schedule ? "manual" : "scheduled"}`)

    const dunningCase = await loadDunningCase(container, input.dunning_case_id)
    const attemptNo = await getNextAttemptNo(container, dunningCase)
    const transitionSnapshot: RetryTransitionSnapshot = {
      status: dunningCase.status,
      attempt_count: dunningCase.attempt_count,
      next_retry_at: dunningCase.next_retry_at,
      last_attempt_at: dunningCase.last_attempt_at,
      metadata: dunningCase.metadata ?? null,
    }
    let transitionedToRetrying = false

    logDunningEvent(logger, "info", {
      event: "dunning.retry",
      outcome: "started",
      correlation_id: correlationId,
      dunning_case_id: dunningCase.id,
      subscription_id: dunningCase.subscription_id,
      renewal_cycle_id: dunningCase.renewal_cycle_id,
      attempt_no: attemptNo,
      metadata: {
        triggered_by: input.triggered_by ?? null,
        reason: input.reason ?? null,
        ignore_schedule: Boolean(input.ignore_schedule),
      },
    })

    try {
      validateRetryableCase(dunningCase, now, input.ignore_schedule)

      const manualDiscountRequest = input.apply_discount ?? null

      if (manualDiscountRequest) {
        assertValidManualDunningDiscount({
          dunning_case_id: dunningCase.id,
          request: manualDiscountRequest,
          discount_applied_at: dunningCase.discount_applied_at,
        })
      }

      const subscription = await loadSubscription(
        container,
        dunningCase.subscription_id
      )

      if (
        subscription.status !== SubscriptionStatus.PAST_DUE &&
        subscription.status !== SubscriptionStatus.ACTIVE
      ) {
        throw subscriptionErrors.invalidState(
          subscription.id,
          "run dunning retry",
          subscription.status
        )
      }

      const startedAt = now

      await dunningModule.updateDunningCases({
        id: dunningCase.id,
        status: DunningCaseStatus.RETRYING,
        attempt_count: attemptNo,
        next_retry_at: null,
        last_attempt_at: startedAt,
        metadata: appendRetryAuditMetadata(
          dunningCase.metadata,
          input,
          startedAt.toISOString()
        ),
      } as any)
      transitionedToRetrying = true

      const attempt = (await dunningModule.createDunningAttempts({
        dunning_case_id: dunningCase.id,
        attempt_no: attemptNo,
        started_at: startedAt,
        finished_at: null,
        status: DunningAttemptStatus.PROCESSING,
        error_code: null,
        error_message: null,
        payment_reference: null,
        metadata: {
          triggered_by: input.triggered_by ?? null,
          reason: input.reason ?? null,
          correlation_id: correlationId,
        },
      } as any)) as DunningAttemptRecord

      const discountSummary = await applyDunningDiscountForAttempt({
        container,
        logger,
        dunningModule,
        dunningCase,
        subscription,
        attemptId: attempt.id,
        attemptNo,
        manualRequest: manualDiscountRequest,
        isScheduledRun: !input.ignore_schedule,
        now: startedAt,
        correlationId,
      })

      const outcome = await executePaymentRetry(
        container,
        subscription,
        dunningCase.renewal_order_id!
      )
      const finishedAt = new Date()

      if (outcome.kind === "recovery") {
        await dunningModule.updateDunningAttempts({
          id: attempt.id,
          finished_at: finishedAt,
          status: DunningAttemptStatus.SUCCEEDED,
          error_code: null,
          error_message: null,
          payment_reference: outcome.payment_reference,
          charged_amount: outcome.charged_amount,
        } as any)

        const updatedCase = await dunningModule.updateDunningCases({
          id: dunningCase.id,
          status: DunningCaseStatus.RECOVERED,
          next_retry_at: null,
          last_attempt_at: finishedAt,
          last_payment_error_code: null,
          last_payment_error_message: null,
          recovered_at: finishedAt,
          closed_at: finishedAt,
          recovery_reason: "payment_recovered",
        } as any)
        // Never revert a recovered case back to retrying if post-capture updates fail.
        transitionedToRetrying = false

        if (subscription.status === SubscriptionStatus.PAST_DUE) {
          await subscriptionModule.updateSubscriptions({
            id: subscription.id,
            status: SubscriptionStatus.ACTIVE,
          })
        }

        await closeRecoveredRenewalCycle(container, {
          renewal_cycle_id: dunningCase.renewal_cycle_id,
          renewal_order_id: dunningCase.renewal_order_id,
          subscription,
          finished_at: finishedAt,
        })

        const createdAt = updatedCase.created_at
          ? new Date(updatedCase.created_at)
          : dunningCase.created_at
            ? new Date(dunningCase.created_at)
            : null
        const timeToRecoverMs = createdAt
          ? finishedAt.getTime() - createdAt.getTime()
          : null

        logDunningEvent(logger, "info", {
          event: "dunning.retry",
          outcome: "succeeded",
          correlation_id: correlationId,
          dunning_case_id: updatedCase.id,
          subscription_id: updatedCase.subscription_id,
          renewal_cycle_id: updatedCase.renewal_cycle_id,
          attempt_no: attemptNo,
          duration_ms: Date.now() - startedAtMs,
          success_count: 1,
          recovered_count: 1,
          avg_attempts: attemptNo,
          avg_time_to_recover_ms: timeToRecoverMs ?? undefined,
          metadata: {
            retry_outcome: "recovered",
            payment_reference: outcome.payment_reference,
          },
        })

        return new StepResponse<RunDunningRetryStepOutput>({
          dunning_case_id: updatedCase.id,
          subscription_id: subscription.id,
          dunning_attempt_id: attempt.id,
          outcome: "recovered",
          subscription_status: SubscriptionStatus.ACTIVE,
          correlation_id: correlationId,
          attempt_no: attemptNo,
          time_to_recover_ms: timeToRecoverMs,
          charged_amount: outcome.charged_amount,
          discount: discountSummary,
        })
      }

      await dunningModule.updateDunningAttempts({
        id: attempt.id,
        finished_at: finishedAt,
        status: DunningAttemptStatus.FAILED,
        error_code: outcome.error_code,
        error_message: outcome.error_message,
        payment_reference: outcome.payment_reference,
        charged_amount: outcome.charged_amount,
      } as any)

      const shouldCloseAsUnrecovered =
        outcome.kind === "permanent_failure" ||
        attemptNo >= dunningCase.max_attempts

      if (shouldCloseAsUnrecovered) {
        const updatedCase = await dunningModule.updateDunningCases({
          id: dunningCase.id,
          status: DunningCaseStatus.UNRECOVERED,
          next_retry_at: null,
          last_attempt_at: finishedAt,
          last_payment_error_code: outcome.error_code,
          last_payment_error_message: outcome.error_message,
          closed_at: finishedAt,
          recovery_reason:
            outcome.kind === "permanent_failure"
              ? "permanent_payment_failure"
              : "retry_limit_exhausted",
        } as any)
        transitionedToRetrying = false

        logDunningEvent(logger, "warn", {
          event: "dunning.retry",
          outcome: "failed",
          correlation_id: correlationId,
          dunning_case_id: updatedCase.id,
          subscription_id: updatedCase.subscription_id,
          renewal_cycle_id: updatedCase.renewal_cycle_id,
          attempt_no: attemptNo,
          duration_ms: Date.now() - startedAtMs,
          failure_count: 1,
          unrecovered_count: 1,
          avg_attempts: attemptNo,
          failure_kind: "retry_exhausted",
          alertable: outcome.kind === "permanent_failure",
          message: outcome.error_message,
          metadata: {
            retry_outcome: "unrecovered",
            error_code: outcome.error_code,
            payment_reference: outcome.payment_reference,
          },
        })

        return new StepResponse<RunDunningRetryStepOutput>({
          dunning_case_id: updatedCase.id,
          subscription_id: subscription.id,
          dunning_attempt_id: attempt.id,
          outcome: "unrecovered",
          subscription_status: subscription.status,
          correlation_id: correlationId,
          attempt_no: attemptNo,
          charged_amount: outcome.charged_amount,
          discount: discountSummary,
        })
      }

      const nextRetryAt = calculateNextRetryAt(
        dunningCase.retry_schedule!,
        attemptNo,
        finishedAt
      )

      if (!nextRetryAt) {
        const updatedCase = await dunningModule.updateDunningCases({
          id: dunningCase.id,
          status: DunningCaseStatus.UNRECOVERED,
          next_retry_at: null,
          last_attempt_at: finishedAt,
          last_payment_error_code: outcome.error_code,
          last_payment_error_message: outcome.error_message,
          closed_at: finishedAt,
          recovery_reason: "retry_schedule_exhausted",
        } as any)
        transitionedToRetrying = false

        logDunningEvent(logger, "warn", {
          event: "dunning.retry",
          outcome: "failed",
          correlation_id: correlationId,
          dunning_case_id: updatedCase.id,
          subscription_id: updatedCase.subscription_id,
          renewal_cycle_id: updatedCase.renewal_cycle_id,
          attempt_no: attemptNo,
          duration_ms: Date.now() - startedAtMs,
          failure_count: 1,
          unrecovered_count: 1,
          avg_attempts: attemptNo,
          failure_kind: "retry_exhausted",
          alertable: false,
          message: outcome.error_message,
          metadata: {
            retry_outcome: "unrecovered",
            error_code: outcome.error_code,
            payment_reference: outcome.payment_reference,
          },
        })

        return new StepResponse<RunDunningRetryStepOutput>({
          dunning_case_id: updatedCase.id,
          subscription_id: subscription.id,
          dunning_attempt_id: attempt.id,
          outcome: "unrecovered",
          subscription_status: subscription.status,
          correlation_id: correlationId,
          attempt_no: attemptNo,
          charged_amount: outcome.charged_amount,
          discount: discountSummary,
        })
      }

      const updatedCase = await dunningModule.updateDunningCases({
        id: dunningCase.id,
        status: DunningCaseStatus.RETRY_SCHEDULED,
        next_retry_at: nextRetryAt,
        last_attempt_at: finishedAt,
        last_payment_error_code: outcome.error_code,
        last_payment_error_message: outcome.error_message,
        recovered_at: null,
        closed_at: null,
        recovery_reason: null,
      } as any)
      transitionedToRetrying = false

      logDunningEvent(logger, "warn", {
        event: "dunning.retry",
        outcome: "failed",
        correlation_id: correlationId,
        dunning_case_id: updatedCase.id,
        subscription_id: updatedCase.subscription_id,
        renewal_cycle_id: updatedCase.renewal_cycle_id,
        attempt_no: attemptNo,
        duration_ms: Date.now() - startedAtMs,
        failure_count: 1,
        rescheduled_count: 1,
        avg_attempts: attemptNo,
        failure_kind: "unexpected_error",
        alertable: outcome.kind === "temporary_failure",
        message: outcome.error_message,
        metadata: {
          retry_outcome: "retry_scheduled",
          error_code: outcome.error_code,
          payment_reference: outcome.payment_reference,
          next_retry_at: nextRetryAt.toISOString(),
        },
      })

      return new StepResponse<RunDunningRetryStepOutput>({
        dunning_case_id: updatedCase.id,
        subscription_id: subscription.id,
        dunning_attempt_id: attempt.id,
        outcome: "retry_scheduled",
        subscription_status: subscription.status,
        correlation_id: correlationId,
        attempt_no: attemptNo,
        charged_amount: outcome.charged_amount,
        discount: discountSummary,
      })
    } catch (error) {
      const failureKind = classifyDunningFailure(error)
      logDunningEvent(logger, isAlertableDunningFailure(failureKind) ? "error" : "warn", {
        event: "dunning.retry",
        outcome: isAlertableDunningFailure(failureKind) ? "failed" : "blocked",
        correlation_id: correlationId,
        dunning_case_id: dunningCase.id,
        subscription_id: dunningCase.subscription_id,
        renewal_cycle_id: dunningCase.renewal_cycle_id,
        attempt_no: attemptNo,
        duration_ms: Date.now() - startedAtMs,
        failure_count: 1,
        failure_kind: failureKind,
        alertable: isAlertableDunningFailure(failureKind),
        message: getDunningErrorMessage(error),
        metadata: {
          triggered_by: input.triggered_by ?? null,
          reason: input.reason ?? null,
          ignore_schedule: Boolean(input.ignore_schedule),
        },
      })

      if (transitionedToRetrying) {
        await dunningModule.updateDunningCases({
          id: dunningCase.id,
          status: transitionSnapshot.status,
          attempt_count: transitionSnapshot.attempt_count,
          next_retry_at: transitionSnapshot.next_retry_at,
          last_attempt_at: transitionSnapshot.last_attempt_at,
          metadata: transitionSnapshot.metadata,
        } as any)
      }

      throw error
    }
  }
)
