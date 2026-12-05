import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { CommandChip } from '@/components/command-chip'
import { Link } from '@/components/link'
import { CritRow, QuietCard } from '@/components/quiet'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { copy } from '@/copy'
import { ApiError, api, keys } from '@/lib/api'
import { PasskeyError, passkeysSupported, register } from '@/lib/passkeys'
import { usePage } from '@/lib/page'
import { toast } from '@/lib/toast'

type Options = Parameters<typeof register>[0]
type Kind = 'claim' | 'recover'

/**
 * Claim and recover are one card with two sets of words: both ask the server for registration options on load (which
 * also tells a dead link from a live one), then for a name, then for a passkey. A dead link keeps the heading and the
 * host and replaces the field and the button with one sentence and `Go to sign in`.
 */
export function Claim({ kind }: { kind: Kind }) {
  const words = copy.quiet[kind]
  usePage(words.heading)
  const { token } = useParams({ strict: false }) as { token: string }
  const navigate = useNavigate()
  const client = useQueryClient()
  const [options, setOptions] = useState<Options | null>(null)
  const [dead, setDead] = useState<'gone' | 'owner' | null>(null)
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const field = useRef<HTMLInputElement | null>(null)
  const asked = useRef<string | null>(null)

  // One request for the options, even in development's double effect: the challenge cookie must match what we hold.
  useEffect(() => {
    if (asked.current === token) return
    asked.current = token
    api<Options>('/v1/auth/claim/options', { method: 'POST', body: { token } })
      .then(setOptions)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 409) setDead('owner')
        else if (e instanceof ApiError && e.status === 404) setDead('gone')
        else setError(e instanceof Error ? e.message : copy.errors.networkLine)
      })
  }, [token])

  const live = dead === null
  useEffect(() => {
    if (live) field.current?.focus()
  }, [live, options])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    if (trimmed === '') {
      setNameError(true)
      field.current?.focus()
      return
    }
    setNameError(false)
    setError(null)
    if (!passkeysSupported()) return setError(copy.quiet.unsupported)
    setBusy(true)
    try {
      let current = options
      if (!current) current = await api<Options>('/v1/auth/claim/options', { method: 'POST', body: { token } })
      const credential = await register(current)
      await api('/v1/auth/claim/finish', { method: 'POST', body: { token, name: trimmed, credential } })
      // The passkey sheet used the options once; a retry after a failure asks for new ones.
      setOptions(null)
      await client.invalidateQueries({ queryKey: keys.me })
      await navigate({ to: '/' as never })
      requestAnimationFrame(() => toast.show(words.welcome))
    } catch (e) {
      setOptions(null)
      setError(e instanceof PasskeyError ? e.message : e instanceof Error ? e.message : copy.quiet.cancelled)
      setBusy(false)
      // A retry needs a fresh challenge.
      api<Options>('/v1/auth/claim/options', { method: 'POST', body: { token } })
        .then(setOptions)
        .catch((again: unknown) => {
          if (again instanceof ApiError && again.status === 404) setDead('gone')
          if (again instanceof ApiError && again.status === 409) setDead('owner')
        })
    }
  }

  return (
    <QuietCard heading={words.heading} hasForm>
      {dead === null ? (
        <form onSubmit={(e) => void submit(e)} noValidate>
          {kind === 'recover' ? <p className="t-body mt-6">{copy.quiet.recover.sentence}</p> : null}
          <div className={kind === 'recover' ? 'mt-4' : 'mt-6'}>
            <Label htmlFor="name" className="mb-2 block">
              {copy.quiet.yourName}
            </Label>
            <Input
              ref={field}
              id="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="name"
              autoCapitalize="words"
              maxLength={60}
              aria-invalid={nameError || undefined}
              aria-describedby={nameError ? 'name-error' : undefined}
              className="h-11"
            />
            {nameError ? (
              <p id="name-error" className="mt-1.5 text-[12px] leading-4 text-crit-text">
                {copy.quiet.nameRequired}
              </p>
            ) : null}
          </div>
          {error ? (
            <div className="mt-6">
              <CritRow>{error}</CritRow>
            </div>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            className="t-button-touch mt-6 h-11 w-full"
            busy={busy}
            busyLabel={copy.quiet.waiting}
          >
            {words.button}
          </Button>
          <p className="t-secondary mt-4 text-balance">{words.foot}</p>
        </form>
      ) : (
        <>
          <div className="mt-6">
            <CritRow>
              {dead === 'owner' ? (
                <>
                  {copy.quiet.claim.exists}{' '}
                  <CommandChip command={copy.quiet.claim.existsCommand} className="align-baseline leading-4" />{' '}
                  {copy.quiet.claim.existsAfter}
                </>
              ) : (
                <>
                  {words.dead} <CommandChip command={words.command} className="align-baseline leading-4" />{' '}
                  {words.deadAfter}
                </>
              )}
            </CritRow>
          </div>
          <Button asChild variant="secondary" className="t-button-touch mt-4 h-11 w-full">
            <Link href="/sign-in">{copy.quiet.goToSignIn}</Link>
          </Button>
        </>
      )}
    </QuietCard>
  )
}

/** The recover link's page: the same card with its own words. */
export const Recover = () => <Claim kind="recover" />

export const ClaimPage = () => <Claim kind="claim" />
