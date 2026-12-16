import {
  createWorkflow,
  transform,
  when,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk"
import { acquireLockStep, releaseLockStep } from "@medusajs/medusa/core-flows"
import { ensureNextRenewalCycleStep } from "./steps/ensure-next-renewal-cycle"
import {
  runDunningRetryStep,
  type RunDunningRetryStepInput,
} from "./steps/run-dunning-retry"
import { createSubscriptionLogEventStep } from "./steps/create-subscription-log-event"
import { roundDunningAmount } from "./steps/dunning-discount"
import { normalizeActivityLogEvent } from "../modules/activity-log/utils/normalize-log-event"
import {
  ActivityLogActorType,
  ActivityLogEventType,
} from "../modules/activity-log/types"
import { DunningDiscountSource } from "../modules/dunning/types"

export const runDunningRetryWorkflow = createWorkflow(
  "run-dunning-retry",
  function (input: RunDunningRetryStepInput) {
    const lockKey = transform({ input }, function ({ input }) {
      return `dunning:${input.dunning_case_id}`
    })

    acquireLockStep({
      key: lockKey,
      timeout: 5,
      ttl: 120,
    })

    const result = runDunningRetryStep(input)

    // Recovery closes the originating cycle and advances the subscription, so
    // the next upcoming cycle must be scheduled while holding the case lock.
    when({ result }, function ({ result }) {
      return result.outcome === "recovered"
    }).then(function () {
      const ensureInput = transform({ result }, function ({ result }) {
        return {
          subscription_id: result.subscription_id,
        }
      })

      ensureNextRenewalCycleStep(ensureInput)
    })

    releaseLockStep({
      key: lockKey,
    })

    when({ result }, function ({ result }) {
      return Boolean(result.discount)
    }).then(function () {
      const logInput = transform(
        { result, input },
        function ({ result, input }) {
          const discount = result.discount!
          const isManual = discount.source === DunningDiscountSource.MANUAL

          return {
            log_event: normalizeActivityLogEvent({
              subscription_id: discount.subscription.id,
              customer_id: discount.subscription.customer_id,
              event_type: ActivityLogEventType.DUNNING_DISCOUNT_APPLIED,
              actor_type: isManual
                ? ActivityLogActorType.USER
                : ActivityLogActorType.SCHEDULER,
              actor_id: isManual ? input.triggered_by ?? null : null,
              display: {
                subscription_reference: discount.subscription.reference,
                customer_name: discount.subscription.customer_name,
                product_title: discount.subscription.product_title,
                variant_title: discount.subscription.variant_title,
              },
              previous_state: {
                amount_due: discount.previous_total,
              },
              new_state: {
                amount_due: roundDunningAmount(
                  discount.previous_total - discount.discount_amount
                ),
                discount_percentage: discount.percentage,
                discount_amount: discount.discount_amount,
                discount_source: discount.source,
              },
              reason: input.reason ?? null,
              metadata: {
                dunning_case_id: result.dunning_case_id,
                attempt_no: result.attempt_no,
                source: discount.source,
              },
              correlation_id: result.correlation_id,
              dedupe: {
                scope: "dunning_case",
                target_id: result.dunning_case_id,
              },
            }),
          }
        }
      )

      createSubscriptionLogEventStep(logInput)
    })

    return new WorkflowResponse(result)
  }
)

export default runDunningRetryWorkflow
