import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { DunningCaseStatus } from "../../dunning/types"

export type DunningCaseOwnershipRecord = {
  id: string
  renewal_cycle_id: string
  status: DunningCaseStatus
}

// Every dunning status—including terminal `recovered` and `unrecovered`—means
// the failed cycle already spawned a renewal order and moved into Dunning, so
// `Renewals` must not re-run it and create duplicate orders or charge loops.
export const DUNNING_OWNED_CASE_STATUSES: readonly DunningCaseStatus[] = [
  DunningCaseStatus.OPEN,
  DunningCaseStatus.RETRY_SCHEDULED,
  DunningCaseStatus.RETRYING,
  DunningCaseStatus.AWAITING_MANUAL_RESOLUTION,
  DunningCaseStatus.RECOVERED,
  DunningCaseStatus.UNRECOVERED,
]

/**
 * Looks up non-deleted dunning cases for the given failed renewal cycle IDs.
 */
export async function listDunningCasesByRenewalCycleIds(
  container: MedusaContainer,
  renewalCycleIds: string[]
): Promise<Map<string, DunningCaseOwnershipRecord>> {
  const uniqueIds = Array.from(new Set(renewalCycleIds))

  if (!uniqueIds.length) {
    return new Map()
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "dunning_case",
    fields: ["id", "renewal_cycle_id", "status"],
    filters: {
      renewal_cycle_id: uniqueIds,
      status: [...DUNNING_OWNED_CASE_STATUSES],
    },
  })

  const byCycleId = new Map<string, DunningCaseOwnershipRecord>()

  for (const record of data as DunningCaseOwnershipRecord[]) {
    if (!byCycleId.has(record.renewal_cycle_id)) {
      byCycleId.set(record.renewal_cycle_id, record)
    }
  }

  return byCycleId
}

/**
 * Finds the dunning case owning a renewal cycle, if one exists.
 */
export async function findDunningCaseForRenewalCycle(
  container: MedusaContainer,
  renewalCycleId: string
): Promise<DunningCaseOwnershipRecord | null> {
  const byCycleId = await listDunningCasesByRenewalCycleIds(container, [
    renewalCycleId,
  ])

  return byCycleId.get(renewalCycleId) ?? null
}
