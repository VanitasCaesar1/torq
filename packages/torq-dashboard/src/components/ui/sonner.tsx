import { Toaster as Sonner } from 'sonner'
import { useIsPhone } from '@/lib/platform'

/**
 * The toaster: bottom left on desktop, 24 px from the edges; bottom centre on a phone, 12 px above the action bar or
 * the safe area. At most three show, 8 px apart, expanded rather than fanned. The toasts themselves are our own
 * markup (see lib/toast.tsx); sonner keeps their timers, their stacking and their pause on hover and focus.
 */
export function Toaster() {
  const phone = useIsPhone()
  return (
    <Sonner
      position={phone ? 'bottom-center' : 'bottom-left'}
      visibleToasts={3}
      gap={8}
      expand
      offset={24}
      mobileOffset={{ bottom: 'calc(12px + var(--toast-bottom, env(safe-area-inset-bottom)))', left: 16, right: 16 }}
      hotkey={['altKey', 'KeyT']}
      toastOptions={{ unstyled: true }}
      className="toaster"
    />
  )
}
