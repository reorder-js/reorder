import { Input, Label, Switch, Text } from "@medusajs/ui"
import type { UseFormRegisterReturn } from "react-hook-form"
import { z } from "zod"
import type { PlanOfferAdminRules } from "../../../../types/plan-offer"

export const DUNNING_DISCOUNT_MIN_PERCENTAGE = 1
export const DUNNING_DISCOUNT_MAX_PERCENTAGE = 99

export const dunningDiscountFormFields = {
  dunning_discount_enabled: z.boolean(),
  dunning_discount_percentage: z.number().int().nullable(),
}

export type DunningDiscountFormValues = {
  dunning_discount_enabled: boolean
  dunning_discount_percentage: number | null
}

export const dunningDiscountFormDefaults: DunningDiscountFormValues = {
  dunning_discount_enabled: false,
  dunning_discount_percentage: null,
}

export function refineDunningDiscountForm(
  values: DunningDiscountFormValues,
  ctx: z.RefinementCtx
) {
  if (!values.dunning_discount_enabled) {
    return
  }

  const percentage = values.dunning_discount_percentage

  if (percentage === null) {
    ctx.addIssue({
      code: "custom",
      message: "Discount percentage is required when the dunning discount is enabled",
      path: ["dunning_discount_percentage"],
    })

    return
  }

  if (
    percentage < DUNNING_DISCOUNT_MIN_PERCENTAGE ||
    percentage > DUNNING_DISCOUNT_MAX_PERCENTAGE
  ) {
    ctx.addIssue({
      code: "custom",
      message: `Discount percentage must be between ${DUNNING_DISCOUNT_MIN_PERCENTAGE} and ${DUNNING_DISCOUNT_MAX_PERCENTAGE}`,
      path: ["dunning_discount_percentage"],
    })
  }
}

export function toDunningDiscountPayload(
  values: DunningDiscountFormValues
): NonNullable<PlanOfferAdminRules["dunning_discount"]> {
  return values.dunning_discount_enabled
    ? { enabled: true, percentage: values.dunning_discount_percentage }
    : { enabled: false, percentage: null }
}

export function fromDunningDiscountRules(
  rules: Pick<PlanOfferAdminRules, "dunning_discount"> | null | undefined
): DunningDiscountFormValues {
  const dunningDiscount = rules?.dunning_discount

  if (!dunningDiscount?.enabled) {
    return dunningDiscountFormDefaults
  }

  return {
    dunning_discount_enabled: true,
    dunning_discount_percentage: dunningDiscount.percentage,
  }
}

export function parseNullablePercentage(value: unknown) {
  if (value === "" || value === undefined || value === null) {
    return null
  }

  const parsed = Number(value)

  return Number.isNaN(parsed) ? null : parsed
}

type DunningDiscountFieldsProps = {
  enabled: boolean
  onEnabledChange: (enabled: boolean) => void
  percentageInputProps: UseFormRegisterReturn
  percentageError?: string
}

export const DunningDiscountFields = ({
  enabled,
  onEnabledChange,
  percentageInputProps,
  percentageError,
}: DunningDiscountFieldsProps) => {
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between rounded-lg border border-ui-border-base px-4 py-3">
        <div className="flex flex-col">
          <Text size="small" leading="compact" weight="plus">
            Dunning discount
          </Text>
          <Text size="small" leading="compact" className="text-ui-fg-subtle">
            Reduce the amount charged on the final scheduled payment retry.
          </Text>
        </div>
        <Switch checked={enabled} onCheckedChange={onEnabledChange} />
      </div>

      <div className="grid gap-2">
        <Label htmlFor="dunning-discount-percentage">
          Discount percentage
        </Label>
        <Input
          id="dunning-discount-percentage"
          type="number"
          min={DUNNING_DISCOUNT_MIN_PERCENTAGE}
          max={DUNNING_DISCOUNT_MAX_PERCENTAGE}
          step={1}
          disabled={!enabled}
          {...percentageInputProps}
        />
        {percentageError ? (
          <Text size="small" leading="compact" className="text-ui-fg-error">
            {percentageError}
          </Text>
        ) : null}
        <Text size="small" leading="compact" className="text-ui-fg-subtle">
          Percentage of the base price, before subscription discounts. The
          customer is emailed before the discounted charge. Without an email
          notification provider, the discount is skipped and the full amount is
          charged.
        </Text>
      </div>
    </div>
  )
}
