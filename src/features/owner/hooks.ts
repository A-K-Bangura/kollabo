import { useQuery } from '@tanstack/react-query'
import { useProjectKeys, useProjectScope } from '@/features/scope/useScope'
import { notificationSettingsApi, ownerApi, whatsappApi } from '@/lib/api'

/** Who owns this Collabo, and whether a hand-over is waiting. Manual refresh like everything else. */
export function useOwnershipQuery() {
  const keys = useProjectKeys()
  return useQuery({ queryKey: keys.ownership, queryFn: ownerApi.get })
}

/** The acting member's own WhatsApp setup. Only asked for once they have chosen who they are. */
export function useWhatsappQuery() {
  const keys = useProjectKeys()
  const { me } = useProjectScope()
  return useQuery({
    queryKey: [...keys.whatsapp, me?.id ?? 'nobody'],
    queryFn: () => whatsappApi.get(me!.id),
    enabled: me !== null,
  })
}

export function useNotificationSettingsQuery() {
  const keys = useProjectKeys()
  return useQuery({ queryKey: keys.notificationSettings, queryFn: notificationSettingsApi.get })
}
