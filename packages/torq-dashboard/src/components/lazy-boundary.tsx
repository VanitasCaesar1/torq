import { Component, lazy, type ComponentProps, type ComponentType, type ReactNode } from 'react'

const lazies = new Set<{ reset: () => void }>()

/**
 * `React.lazy` that can load again. `lazy` remembers a rejected load until the page reloads, so a short network drop
 * would leave the component broken. This one swaps in a fresh `lazy` on `resetFailedLazies()`, and only if its own load
 * failed: one that loaded is left alone, so a mounted component is never remounted.
 */
export function retryableLazy<C extends ComponentType<any>>(load: () => Promise<{ default: C }>): C {
  let failed = false
  const make = () =>
    lazy(() =>
      load().catch((error: unknown) => {
        failed = true
        throw error
      }),
    )
  let current = make()
  const reset = () => {
    if (!failed) return
    failed = false
    current = make()
  }
  lazies.add({ reset })
  const Retryable = (props: ComponentProps<C>) => {
    const Current = current as ComponentType<ComponentProps<C>>
    return <Current {...props} />
  }
  return Retryable as unknown as C
}

/** Gives every lazy component whose load failed a fresh load. */
export function resetFailedLazies(): void {
  for (const entry of lazies) entry.reset()
}

/**
 * Catches a lazy section or dialog that failed to load (or to render), so the rest of the page stays. It shows
 * `fallback` with a `retry` that loads the code again and renders the children afresh. React's own `onCaughtError`
 * logs the error, so the boundary doesn't.
 */
export class LazyBoundary extends Component<
  { children: ReactNode; fallback: (retry: () => void) => ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  retry = (): void => {
    resetFailedLazies()
    this.setState({ failed: false })
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback(this.retry) : this.props.children
  }
}
