import type { LinkDefinition, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { RENEWAL_MODULE } from "../../modules/renewal"
import { SUBSCRIPTION_MODULE } from "../../modules/subscription"

export type EnsureRenewalOrderLinksInput = {
  renewal_cycle_id: string
  subscription_id: string
  order_id: string
}

/**
 * Ensures Medusa entity links exist between a renewal order and both its
 * originating renewal cycle and subscription without failing if already linked.
 */
export async function ensureRenewalOrderLinks(
  container: MedusaContainer,
  input: EnsureRenewalOrderLinksInput
): Promise<void> {
  const link = container.resolve(ContainerRegistrationKeys.LINK)

  const renewalOrderLink: LinkDefinition = {
    [RENEWAL_MODULE]: {
      renewal_cycle_id: input.renewal_cycle_id,
    },
    [Modules.ORDER]: {
      order_id: input.order_id,
    },
  }

  const subscriptionOrderLink: LinkDefinition = {
    [SUBSCRIPTION_MODULE]: {
      subscription_id: input.subscription_id,
    },
    [Modules.ORDER]: {
      order_id: input.order_id,
    },
  }

  const [existingRenewalLinks, existingSubscriptionLinks] = await Promise.all([
    link.list(renewalOrderLink),
    link.list(subscriptionOrderLink),
  ])

  const linksToCreate: LinkDefinition[] = []

  if (existingRenewalLinks.length === 0) {
    linksToCreate.push(renewalOrderLink)
  }

  if (existingSubscriptionLinks.length === 0) {
    linksToCreate.push(subscriptionOrderLink)
  }

  if (linksToCreate.length > 0) {
    await link.create(linksToCreate)
  }
}
