import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { InviteOptionsExtra, MeResponse } from 'torq-protocol'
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

type Options = Parameters<typeof register>[0] & Partial<InviteOptionsExtra>
type Kind = 'claim' | 'recover' | 'invite'

/**
 * Claim, recover and invite are one card with three sets of words: each asks the server for registration options on
 * load (which also tells a dead link from a live one), then for a name, then for a passkey. A dead link keeps the
 * heading and the host and replaces the field and the button with one sentence and `Go to sign in`. A recovery link
 * uses the claim routes; an invite has its own, and its options say who invited the member, as which role.
 */
export function Claim({ kind }: { kind: Kind }) {
  const words = copy.quiet[kind]
  const route = kind === 'invite' ? 'invite' : 'claim'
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
  // An invite opened by someone who is signed in already: their name, once known. `undefined` while it is asked.
  const [signedAs, setSignedAs] = useState<string | null | undefined>(kind === 'invite' ? undefined : null)
  const field = useRef<HTMLInputElement | null>(null)
  const asked = useRef<string | null>(null)

  // A signed-in member has no use for an invite: the card says so and spends nothing. A plain request, not the cached
  // query: a 401 here is the normal case, and must not send the page to sign-in.
  useEffect(() => {
    if (kind !== 'invite') return
    let live = true
    api<MeResponse>('/v1/dash/me')
      .then((me) => live && setSignedAs(me.member?.name ?? null))
      .catch(() => live && setSignedAs(null))
    return () => {
      live = false
    }
  }, [kind])

  // One request for the options, even in development's double effect: the challenge cookie must match what we hold.
  useEffect(() => {
    // Not for an invite until we know the visitor isn't signed in.
    if (signedAs !== null) return
    if (asked.current === token) return
    asked.current = token
    api<Options>(`/v1/auth/${route}/options`, { method: 'POST', body: { token } })
      .then(setOptions)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 409) setDead('owner')
        else if (e instanceof ApiError && e.status === 404) setDead('gone')
        else setError(e instanceof Error ? e.message : copy.errors.networkLine)
      })
  }, [token, route, signedAs])

  const live = dead === null && !signedAs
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
      if (!current) current = await api<Options>(`/v1/auth/${route}/options`, { method: 'POST', body: { token } })
      const credential = await register(current)
      await api(`/v1/auth/${route}/finish`, { method: 'POST', body: { token, name: trimmed, credential } })
      // The passkey sheet used the options once; a retry after a failure asks for new ones.
      setOptions(null)
      await client.invalidateQueries({ queryKey: keys.me })
      await navigate({ to: '/' as never })
      const welcome = kind === 'invite' ? copy.quiet.invite.welcome(current.role ?? 'viewer') : copy.quiet[kind].welcome
      requestAnimationFrame(() => toast.show(welcome))
    } catch (e) {
      setOptions(null)
      setError(e instanceof PasskeyError ? e.message : e instanceof Error ? e.message : copy.quiet.cancelled)
      setBusy(false)
      // A retry needs a fresh challenge.
      api<Options>(`/v1/auth/${route}/options`, { method: 'POST', body: { token } })
        .then(setOptions)
        .catch((again: unknown) => {
          if (again instanceof ApiError && again.status === 404) setDead('gone')
          if (again instanceof ApiError && again.status === 409) setDead('owner')
        })
    }
  }

  return (
    <QuietCard heading={words.heading} hasForm={!signedAs}>
      {signedAs ? (
        <>
          <p className="t-body mt-6">{copy.quiet.invite.signedInAs(signedAs)}</p>
          <Button asChild variant="primary" className="t-button-touch mt-6 h-11 w-full">
            <Link href="/">{copy.actions.goToProjects}</Link>
          </Button>
        </>
      ) : signedAs === undefined ? null : dead === null ? (
        <form onSubmit={(e) => void submit(e)} noValidate>
          {kind === 'recover' ? <p className="t-body mt-6">{copy.quiet.recover.sentence}</p> : null}
          {kind === 'invite' && options?.invitedBy && options.role ? (
            <p className="t-body mt-6">{copy.quiet.invite.sentence(options.invitedBy, options.role)}</p>
          ) : null}
          <div className={kind === 'recover' || (kind === 'invite' && options?.invitedBy) ? 'mt-4' : 'mt-6'}>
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
          {words.foot ? <p className="t-secondary mt-4 text-balance">{words.foot}</p> : null}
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
              ) : kind === 'invite' ? (
                copy.quiet.invite.dead
              ) : (
                <>
                  {copy.quiet[kind].dead}{' '}
                  <CommandChip command={copy.quiet[kind].command} className="align-baseline leading-4" />{' '}
                  {copy.quiet[kind].deadAfter}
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

/** The invite link's page: `/invite/:token`. */
export const Invite = () => <Claim kind="invite" />

export const ClaimPage = () => <Claim kind="claim" />
