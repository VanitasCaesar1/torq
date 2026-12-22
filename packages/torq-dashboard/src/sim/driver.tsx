// Who drives the sim, and what the person who drives also gets.
import { ArrowLeft, Camera, Hand, House, Keyboard, Lock, RotateCw, Undo2 } from 'lucide-react'
import { useState } from 'react'
import { Icon } from '@/components/icon'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useMedia } from '@/lib/platform'
import type { PageMessage, Settings } from '../../../torq-cli/src/sim/host/protocol'
import { copy } from './copy'
import { useGuard } from './guard'
import type { Phase } from './state'

export function Controls({ settings, send }: { settings: Settings; send: (message: PageMessage) => void }) {
  const rotated = settings.rotate === 'portrait' ? 'landscape' : 'portrait'
  return (
    <div className="sim-keys">
      <div className="line">
        <span>{copy.buttons}</span>
        <span className="row">
          <Button size="icon" aria-label={copy.back} title={copy.back} onClick={() => send({ t: 'key', key: 'back' })}>
            <Icon icon={ArrowLeft} />
          </Button>
          <Button size="icon" aria-label={copy.home} title={copy.home} onClick={() => send({ t: 'key', key: 'home' })}>
            <Icon icon={House} />
          </Button>
          <Button
            size="icon"
            aria-label={copy.rotate}
            title={copy.rotate}
            onClick={() => send({ t: 'setting', name: 'rotate', value: rotated })}
          >
            <Icon icon={RotateCw} />
          </Button>
        </span>
      </div>
      {(['night', 'text', 'network'] as const).map((name) => {
        const { label, values } = copy.settings[name]
        return (
          <div className="line" key={name}>
            <span>{label}</span>
            <ToggleGroup
              aria-label={label}
              value={settings[name]}
              onValueChange={(value) => send({ t: 'setting', name, value } as PageMessage)}
              className="sim-seg"
            >
              {Object.entries(values).map(([value, text]) => (
                <ToggleGroupItem key={value} value={value}>
                  {text}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        )
      })}
    </div>
  )
}

export function Driver({
  phase,
  may,
  say,
  now,
  note,
  send,
  retry,
  save,
  controls,
}: {
  phase: Phase
  may: 'watch' | 'control'
  say: string | null
  now: { dot: 'agent' | 'you' | null; text: string } | null
  /** What was just refused or done. */
  note: string | null
  send: (message: PageMessage) => void
  retry: () => void
  save: (() => void) | null
  controls: React.ReactNode
}) {
  const mine = phase === 'you' || phase === 'stopping'
  const open = phase === 'nobody' || phase === 'agent' || phase === 'other' || mine
  // While the connection is lost the button stays, saying what it said, so that the keyboard keeps its place.
  const [kept, setKept] = useState(mine)
  if (phase !== 'lost' && kept !== mine) setKept(mine)
  const driving = phase === 'lost' ? kept : mine
  const fresh = useGuard(driving)
  const touch = useMedia('(pointer: coarse)')
  return (
    <section className="sim-driver">
      <div className="sim-who">
        <div aria-live="polite">
          <h1>{copy.title[phase]}</h1>
          {say ? <p className="say">{say}</p> : null}
        </div>
        {now ? (
          <div className="now">
            {now.dot ? <i className={`sim-dot ${now.dot}`} aria-hidden="true" /> : null}
            <span className="mono-12 num">{now.text}</span>
          </div>
        ) : null}
        <p className="note t-secondary" role="status">
          {note}
        </p>
      </div>
      <div className="row">
        {phase === 'lost' ? <Button onClick={retry}>{copy.tryNow}</Button> : null}
        {may === 'control' && (open || phase === 'checking' || phase === 'lost') ? (
          // One element for both, so that the keyboard keeps its place.
          <Button
            data-control
            variant={phase === 'checking' || phase === 'other' ? 'secondary' : 'primary'}
            size="default"
            className="sim-main"
            disabled={phase === 'checking' || phase === 'other' || phase === 'lost'}
            // A held Enter is one press.
            onKeyDown={(event) => event.repeat && event.preventDefault()}
            onClick={() => fresh() && send({ t: driving ? 'give' : 'take' })}
          >
            <Icon icon={phase === 'checking' ? Lock : driving ? Undo2 : Hand} />
            {driving ? copy.give : copy.take}
          </Button>
        ) : null}
        {may === 'control' && phase === 'you' && touch ? (
          // A phone raises its keyboard only for a field focused inside the tap itself.
          <Button
            size="icon"
            aria-label={copy.keyboard}
            title={copy.keyboard}
            onClick={() => document.querySelector<HTMLElement>('.sim-typing')?.focus({ preventScroll: true })}
          >
            <Icon icon={Keyboard} />
          </Button>
        ) : null}
        {may === 'control' && open && save ? (
          <Button size="icon" className="wide-only" aria-label={copy.shot} title={copy.shot} onClick={save}>
            <Icon icon={Camera} />
          </Button>
        ) : null}
      </div>
      {controls}
    </section>
  )
}
