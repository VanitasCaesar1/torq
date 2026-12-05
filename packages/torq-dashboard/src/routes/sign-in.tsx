import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { CritRow, QuietCard } from '@/components/quiet'
import { Button } from '@/components/ui/button'
import { copy } from '@/copy'
import { api, keys, meQuery, safeNext } from '@/lib/api'
import { PasskeyError, authenticate } from '@/lib/passkeys'
import { usePage } from '@/lib/page'

type Options = Parameters<typeof authenticate>[0]

/** Sign in with a passkey (a discoverable one: the card asks for no name). Afterwards, back to where the member was going. */
export function SignIn() {
  usePage(copy.quiet.signIn.heading)
  const next = safeNext((useSearch({ strict: false }) as { next?: string }).next)
  const navigate = useNavigate()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)

  // Someone who is already signed in has no use for this card.
  useEffect(() => {
    let live = true
    client
      .fetchQuery({ ...meQuery(), staleTime: 0, retry: false })
      .then(() => live && void navigate({ to: (next ?? '/') as never, replace: true }))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [client, navigate, next])

  const signIn = async () => {
    setBusy(true)
    setError(null)
    try {
      const options = await api<Options>('/v1/auth/signin/options', { method: 'POST', body: {} })
      const credential = await authenticate(options)
      await api('/v1/auth/signin/finish', { method: 'POST', body: { credential } })
      await client.invalidateQueries({ queryKey: keys.me })
      await navigate({ to: (next ?? '/') as never })
    } catch (e) {
      setError(e instanceof PasskeyError ? e.message : e instanceof Error ? e.message : copy.quiet.cancelled)
      setBusy(false)
      button.current?.focus()
    }
  }

  return (
    <QuietCard heading={copy.quiet.signIn.heading}>
      {error ? (
        <div className="mt-6">
          <CritRow>{error}</CritRow>
        </div>
      ) : null}
      <Button
        ref={button}
        variant="primary"
        className="t-button-touch mt-6 h-11 w-full"
        busy={busy}
        busyLabel={copy.quiet.waiting}
        onClick={() => void signIn()}
      >
        {copy.quiet.signIn.button}
      </Button>
      <p className="t-secondary mt-4">{copy.quiet.signIn.foot}</p>
    </QuietCard>
  )
}
