import { Bell, Check, ChevronRight, Inbox, Lock, RotateCw, WifiOff } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { Initials } from '@/components/initials'
import { Icon } from '@/components/icon'
import { AppShell } from '@/components/app-shell'
import { ActionBar } from '@/components/action-bar'
import { AccountMenu } from '@/components/account-menu'
import { BarList } from '@/components/bar-list'
import { CommandChip } from '@/components/command-chip'
import { Mono, Num } from '@/components/num'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { PhoneMenu } from '@/components/phone-menu'
import { ProjectSwitcher } from '@/components/project-switcher'
import { Region } from '@/components/region'
import { RelTime } from '@/components/rel-time'
import { RolloutMeter } from '@/components/rollout-meter'
import { Sparkline } from '@/components/sparkline'
import { ItemState, StateBadge, type BadgeState } from '@/components/state-badge'
import { Tile } from '@/components/tile'
import { TopBar } from '@/components/top-bar'
import { Alert } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Badge, CountBadge, type Tone } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogTarget,
  DialogTitle,
  DialogTrigger,
  DialogClose,
} from '@/components/ui/dialog'
import { floatingClass, menuItemClass } from '@/components/ui/dropdown-menu'
import { Empty } from '@/components/ui/empty'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup } from '@/components/ui/input-group'
import { Kbd } from '@/components/ui/kbd'
import { NativeSelect } from '@/components/ui/native-select'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Separator } from '@/components/ui/separator'
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHandle,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip } from '@/components/ui/tooltip'
import type { DashBinary, ReleaseListItem } from 'torq-protocol'
import { Binaries } from '@/routes/channel'
import { copy } from '@/copy'
import { usePage } from '@/lib/page'
import { useThemePref, type ThemePref } from '@/lib/theme'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import './kit.css'

const MEMBER = { name: 'Chakra Sen', role: 'owner' } as const
const PROJECTS = [
  { name: 'my-app', alerts: 3 },
  { name: 'test-app', alerts: 1 },
  { name: 'field-notes', alerts: 0 },
]
const LINKS = [
  { id: 'inbox' as const, href: '/inbox' },
  { id: 'feedback' as const, href: '/feedback' },
  { id: 'announcements' as const, href: '/announcements' },
  { id: 'settings' as const, href: '/settings' },
]
const NOW = new Date('2026-12-05T10:42:00Z')

function Section({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  const id = `kit-${title.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <section aria-labelledby={id} className="mt-10 first:mt-0">
      <h2 id={id} className="t-section">
        {title}
      </h2>
      {note ? <p className="t-secondary mt-1 mb-3">{note}</p> : <div className="mb-3" />}
      {children}
    </section>
  )
}

function Box({ className, children }: { className?: string; children: ReactNode }) {
  return <Panel className={cn('p-4', className)}>{children}</Panel>
}

/** The hover and pressed fills a variant takes, so the kit can hold them still. */
const FORCED: Record<
  'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-solid',
  { hover: string; pressed: string }
> = {
  primary: { hover: 'bg-primary-hover', pressed: 'bg-primary-pressed scale-(--press-scale)' },
  secondary: { hover: 'bg-accent', pressed: 'bg-muted scale-(--press-scale)' },
  ghost: { hover: 'bg-accent text-foreground', pressed: 'bg-muted text-foreground scale-(--press-scale)' },
  danger: { hover: 'bg-crit-tint', pressed: 'bg-crit-tint scale-(--press-scale)' },
  'danger-solid': { hover: 'bg-destructive-hover', pressed: 'bg-destructive-pressed scale-(--press-scale)' },
}

const BUTTONS = [
  ['primary', 'Primary', 'Pause rollout', 'Pausing…'],
  ['secondary', 'Secondary', 'Raise rollout…', 'Raising…'],
  ['ghost', 'Ghost', 'Remove member…', 'Removing…'],
  ['danger', 'Danger', 'Remove member…', 'Removing…'],
  ['danger-solid', 'Danger solid', 'Stop release', 'Stopping…'],
] as const

function Buttons() {
  const heads = ['Default', 'Hover', 'Pressed', 'Focus-visible', 'Disabled', 'In flight']
  return (
    <Box className="overflow-x-auto">
      <div className="kit-grid">
        <div />
        {heads.map((h) => (
          <div key={h} className="t-secondary">
            {h}
          </div>
        ))}
        {BUTTONS.map(([variant, name, label, busy]) => (
          <div key={variant} className="contents">
            <div className="t-secondary">{name}</div>
            <div>
              <Button variant={variant}>{label}</Button>
            </div>
            <div>
              <Button variant={variant} className={FORCED[variant].hover}>
                {label}
              </Button>
            </div>
            <div>
              <Button variant={variant} className={FORCED[variant].pressed}>
                {label}
              </Button>
            </div>
            <div>
              <Button variant={variant} className="force-focus">
                {label}
              </Button>
            </div>
            <div>
              <Button variant={variant} disabled>
                {label}
              </Button>
            </div>
            <div>
              <Button variant={variant} busy busyLabel={busy}>
                {label}
              </Button>
            </div>
          </div>
        ))}
      </div>
      <Separator className="my-4" />
      <div className="flex flex-wrap items-center gap-3">
        <Button>
          <Icon icon={Check} />
          With icon
        </Button>
        <Button size="icon" aria-label="More">
          <Icon icon={ChevronRight} />
        </Button>
        <Button size="sm">Small</Button>
        <Button size="lg" variant="primary">
          Touch, 44 px
        </Button>
      </div>
    </Box>
  )
}

const BADGES: BadgeState[] = ['stopped', 'paused', 'rolling', 'live', 'embedded', 'alert', 'reminder', 'report']

function Badges() {
  const tones: Tone[] = ['good', 'warn', 'crit', 'info', 'neutral']
  return (
    <Box className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {BADGES.map((state) => (
          <StateBadge key={state} state={state} percent={state === 'paused' ? 25 : 10} />
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {tones.map((tone) => (
          <Badge key={tone} tone={tone}>
            {tone}
          </Badge>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <ItemState state="open" />
        <ItemState state="acknowledged" />
        <ItemState state="resolved" />
        <CountBadge count={8} tone="crit" label="8 open" />
        <CountBadge count={12} />
        <CountBadge count={134} />
      </div>
    </Box>
  )
}

function Inputs() {
  const [version, setVersion] = useState('')
  return (
    <Box className="grid gap-5 sm:grid-cols-3">
      <Field label="Name" htmlFor="k-name">
        <Input id="k-name" placeholder="Name" />
      </Field>
      <Field label="Hover" htmlFor="k-hover">
        <Input id="k-hover" defaultValue="Chakra" className="border-input-hover" />
      </Field>
      <Field label="Focus" htmlFor="k-focus">
        <Input id="k-focus" defaultValue="Chakra" className="force-focus" />
      </Field>
      <Field label="Invalid" htmlFor="k-bad" error="Enter a name with at least 3 characters.">
        <Input id="k-bad" defaultValue="ax" aria-invalid="true" aria-describedby="k-bad-error" />
      </Field>
      <Field label="Disabled" htmlFor="k-dis">
        <Input id="k-dis" defaultValue="Locked" disabled />
      </Field>
      <Field label="Release select" htmlFor="k-sel" help="Owners can change roles.">
        <NativeSelect id="k-sel" defaultValue="releaser">
          <option value="releaser">Releaser</option>
          <option value="viewer">Viewer</option>
        </NativeSelect>
      </Field>
      <Field label="Confirmation" optional htmlFor="k-conf">
        <InputGroup
          id="k-conf"
          value={version}
          onChange={(event) => setVersion(event.target.value)}
          placeholder="ios/production"
          adornment={version === 'ios/production' ? <Icon icon={Check} /> : null}
        />
      </Field>
      <Field label="Note" htmlFor="k-note" className="sm:col-span-3">
        <Textarea id="k-note" rows={3} placeholder="What changed in this release?" />
      </Field>
    </Box>
  )
}

function Selection() {
  const [percent, setPercent] = useState(25)
  const [range, setRange] = useState('14')
  return (
    <Box className="grid gap-6 sm:grid-cols-3">
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Toggle group</div>
        <ToggleGroup value={range} onValueChange={setRange} aria-label="Range" className="self-start">
          {['7', '14', '30', '90'].map((days) => (
            <ToggleGroupItem key={days} value={days}>
              {days} days
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Tabs</div>
        <Tabs defaultValue="releases">
          <TabsList>
            <TabsTrigger value="releases">Releases</TabsTrigger>
            <TabsTrigger value="binaries">Binaries</TabsTrigger>
            <TabsTrigger value="adoption">Adoption</TabsTrigger>
          </TabsList>
          {['releases', 'binaries', 'adoption'].map((tab) => (
            <TabsContent key={tab} value={tab} className="sr-only">
              {tab}
            </TabsContent>
          ))}
        </Tabs>
      </div>
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Switch, checkbox, radio</div>
        <div className="flex items-center gap-4">
          <Switch aria-label="Off" />
          <Switch defaultChecked aria-label="On" />
          <Checkbox aria-label="Off" />
          <Checkbox defaultChecked aria-label="On" />
          <RadioGroup defaultValue="b" className="flex gap-3" aria-label="Choice">
            <RadioGroupItem value="a" aria-label="A" />
            <RadioGroupItem value="b" aria-label="B" />
          </RadioGroup>
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:col-span-2">
        <div className="t-secondary">Slider with a hatched floor, now {percent}%</div>
        <Slider floor={10} value={percent} onValueChange={setPercent} aria-label="Rollout percent" />
      </div>
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Keys</div>
        <div className="flex gap-2">
          <Kbd>g</Kbd>
          <Kbd>i</Kbd>
          <Kbd>⌘</Kbd>
          <Kbd>Esc</Kbd>
        </div>
      </div>
    </Box>
  )
}

/** Menu surfaces drawn open and still, with the same classes the live menus use. */
function StaticMenu({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn(floatingClass, 'w-60 p-1', className)}>{children}</div>
}

function Floating() {
  return (
    <Box className="grid gap-6 sm:grid-cols-3">
      <div className="flex flex-col items-start gap-2">
        <div className="t-secondary">Tooltip</div>
        <Tooltip content="Releasers and owners can pause a release.">
          <Button variant="secondary">Pause rollout</Button>
        </Tooltip>
      </div>
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Action menu</div>
        <StaticMenu>
          {['Raise rollout…', 'Roll back…', 'Copy release id'].map((label, index) => (
            <div key={label} className={cn(menuItemClass, index === 0 && 'bg-accent')}>
              {label}
            </div>
          ))}
        </StaticMenu>
      </div>
      <div className="flex flex-col gap-2">
        <div className="t-secondary">Switcher and account</div>
        <div className="flex items-center gap-3">
          <ProjectSwitcher current="my-app" projects={PROJECTS} />
          <AccountMenu member={MEMBER} />
        </div>
      </div>
    </Box>
  )
}

function Layers() {
  const [sheet, setSheet] = useState(false)
  return (
    <Box className="flex flex-wrap items-center gap-3">
      <Dialog>
        <DialogTrigger asChild>
          <Button>Dialog</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogTitle>Raise rollout to 50%?</DialogTitle>
          <DialogTarget parts={['01JQ8Z2M…', 'ios/production']} />
          <DialogBody>About 1,200 more devices can get this release.</DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button>{copy.actions.cancel}</Button>
            </DialogClose>
            <Button variant="primary">Raise rollout</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button variant="danger">Alert dialog</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogTitle>Stop release?</AlertDialogTitle>
          <AlertDialogDescription>
            Devices that have it keep running it. No device gets it after this.
          </AlertDialogDescription>
          <DialogFooter>
            <AlertDialogCancel>{copy.actions.cancel}</AlertDialogCancel>
            <AlertDialogAction variant="danger-solid">Stop release</AlertDialogAction>
          </DialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Sheet open={sheet} onOpenChange={setSheet}>
        <SheetTrigger asChild>
          <Button>Bottom sheet</Button>
        </SheetTrigger>
        <SheetContent side="bottom" onOpenChange={setSheet} aria-describedby={undefined}>
          <SheetHandle />
          <SheetTitle>Actions</SheetTitle>
          <SheetDescription className="sr-only">Actions for this release</SheetDescription>
          <div className="mt-3 flex flex-col gap-2">
            <Button size="lg">Raise rollout…</Button>
            <Button size="lg">Roll back…</Button>
          </div>
          <SheetFooter>
            <SheetClose asChild>
              <Button size="lg" variant="ghost">
                {copy.actions.cancel}
              </Button>
            </SheetClose>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <PhoneMenu
        member={MEMBER}
        active="projects"
        links={[
          { id: 'projects', label: 'Projects', href: '/' },
          ...LINKS.map((l) => ({ ...l, label: copy.nav[l.id] })),
        ]}
        inboxCount={8}
        inboxHasAlert
        host="console.example.com"
      />
    </Box>
  )
}

function Toasts() {
  return (
    <Box className="flex flex-wrap items-center gap-3">
      <Button onClick={() => toast.show(copy.toast.copied)}>Plain</Button>
      <Button
        onClick={() =>
          toast.withAction(copy.toast.pausedAt(10), {
            label: copy.toast.unpause,
            onAction: () => toast.show('Unpaused.'),
          })
        }
      >
        With action
      </Button>
      <Button onClick={() => toast.error('Couldn’t pause the release. The server answered with 503.')}>Error</Button>
    </Box>
  )
}

function Meters() {
  return (
    <Box className="grid gap-6 sm:grid-cols-3">
      <div className="flex flex-col gap-3">
        <RolloutMeter percent={10} label="Rolling out, 10%" />
        <RolloutMeter percent={25} tone="warn" label="Paused at 25%" />
        <RolloutMeter percent={50} tone="stopped" label="Stopped at 50%" />
      </div>
      <div className="flex flex-col gap-2">
        <CommandChip command="torq publish" />
        <Mono>01JQ8Z2M4K7XRT5N</Mono>
        <span className="t-cell">
          <RelTime at="2026-12-05T10:12:00Z" now={NOW} /> · <Num>1,284</Num> devices
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        {['Chakra Sen', 'Ada Lovelace', 'Grace Hopper', 'Linus T', 'Ken Thompson', 'Dennis R'].map((name) => (
          <Initials key={name} name={name} />
        ))}
      </div>
      <div className="sm:col-span-3">
        <BarList
          label="Devices by version"
          items={[
            { label: '2.4.0', count: 3870, share: 0.82 },
            { label: '2.3.2', count: 640, share: 0.14 },
            { label: '2.3.0', count: 190, share: 0.04 },
          ]}
        />
      </div>
    </Box>
  )
}

const KIT_FRAMEWORK = '9c0e'.padEnd(64, '0')
const KIT_OLD_FRAMEWORK = '5d27'.padEnd(64, '0')
const KIT_RELEASE_ID = '01JG8Q2M3K5N7P9R2T4V6X8Z0B'
const KIT_BINARY = {
  framework: 'nitro-ui',
  engine: 'nitro-ui@0.3.0',
  bytecodeVersion: 96,
  bundleSha256: 'a'.repeat(64),
}
const KIT_BINARIES: DashBinary[] = [
  {
    ...KIT_BINARY,
    frameworkId: KIT_FRAMEWORK,
    binaryVersion: '2.4.0/45',
    source: 'registered',
    firstSeen: null,
    registeredAt: '2026-12-11T09:00:00.000Z',
    channel: 'production',
    getsNow: KIT_RELEASE_ID,
  },
  {
    ...KIT_BINARY,
    frameworkId: KIT_FRAMEWORK,
    binaryVersion: '2.4.0/44',
    source: 'registered',
    firstSeen: null,
    registeredAt: '2026-12-10T09:00:00.000Z',
    channel: 'beta',
    getsNow: null,
  },
  {
    ...KIT_BINARY,
    frameworkId: KIT_FRAMEWORK,
    binaryVersion: '2.3.1/42',
    source: 'reported',
    firstSeen: '2026-12-08T09:00:00.000Z',
    registeredAt: '2026-12-07T09:00:00.000Z',
    channel: 'production',
    getsNow: null,
  },
  {
    ...KIT_BINARY,
    frameworkId: KIT_OLD_FRAMEWORK,
    binaryVersion: '2.3.0/41',
    source: 'reported',
    firstSeen: '2026-11-20T09:00:00.000Z',
    registeredAt: null,
    channel: null,
    engine: null,
    getsNow: null,
  },
]
const KIT_RELEASES: ReleaseListItem[] = [
  {
    seq: 14,
    id: KIT_RELEASE_ID,
    label: 14,
    appId: 'my-app',
    platform: 'ios',
    channel: 'production',
    frameworkId: KIT_FRAMEWORK,
    manifest: '',
    signature: '',
    bundleSha256: 'a'.repeat(64),
    bundleSize: 1_258_291,
    rolloutPercent: 100,
    enabled: true,
    paused: false,
    state: 'live',
    message: null,
    createdAt: '2026-12-10T12:00:00.000Z',
    updatedAt: null,
    openAlert: null,
    summary: {
      releaseId: KIT_RELEASE_ID,
      embedded: false,
      downloaded: 0,
      applied: 0,
      activeDeviceDays: 0,
      failed: 0,
      incompatible: 0,
      failureRate: null,
      notYetRun: null,
      adoptionPercent: null,
      adoptionDay: '2026-12-11',
      notMarked: 0,
      failedJsError: 0,
      hookNotRun: 0,
      warnings: [],
    },
  },
]

/** The Binaries table and cards with a build not launched yet, one registered for another channel and a launched one. */
function StoreBuilds() {
  return (
    <Binaries
      binaries={KIT_BINARIES}
      releases={KIT_RELEASES}
      channel="production"
      now={new Date('2026-12-12T10:42:00Z')}
    />
  )
}

function Loading() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), 1200)
    return () => window.clearTimeout(timer)
  }, [])
  const skeleton = (
    <div className="grid gap-3 sm:grid-cols-3">
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-[116px] w-full" />
      ))}
    </div>
  )
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button onClick={() => setReady(false)}>Reload the region</Button>
        <Button onClick={() => setReady(true)}>Show content</Button>
      </div>
      <Region ready={ready} skeleton={skeleton}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Tile
            label="Failure rate"
            value="6.1"
            unit="%"
            fact="8.5 points higher than 0.2%"
            badge={<StateBadge state="alert" />}
          >
            <div className="mt-2">
              <Sparkline values={[1, 2, 2, 3, 6, 5, 7, 6]} label="Failure rate, last 8 hours" />
            </div>
          </Tile>
          <Tile label="Devices" value="4,700" fact="Last 14 days" />
          <Tile label="Latest" value={null} fact={copy.time.noCount} />
        </div>
      </Region>
      <div className="grid gap-4 sm:grid-cols-3">
        <Panel>
          <Empty icon={Inbox} title={copy.empty.inbox.title}>
            {copy.empty.inbox.line}
          </Empty>
        </Panel>
        <Panel>
          <Empty
            icon={RotateCw}
            tone="crit"
            title={copy.errors.loadFailed('releases')}
            action={<Button>{copy.actions.tryAgain}</Button>}
          >
            The server answered with 503.
          </Empty>
        </Panel>
        <Panel>
          <Empty icon={Lock} title={copy.empty.forbidden.title}>
            {copy.empty.forbidden.line}
          </Empty>
        </Panel>
      </div>
      <Panel className="overflow-hidden">
        <Alert tone="neutral" icon={<Icon icon={WifiOff} />} action={<Button size="sm">{copy.actions.retry}</Button>}>
          {copy.errors.offline('10:42')}
        </Alert>
        <Alert
          tone="warn"
          icon={<Icon icon={Bell} />}
          action={
            <a href="/_kit" className="underline-offset-2 hover:underline">
              Deployment
            </a>
          }
        >
          {copy.errors.checksLate('10:42')}
        </Alert>
        <Alert tone="crit" icon={<Icon icon={Bell} />}>
          {copy.errors.refreshFailed('10:42')}
        </Alert>
      </Panel>
    </div>
  )
}

const TYPE = [
  ['t-display', 'Nothing at this address', 'Display, Hedvig 28/32'],
  ['t-title', 'Release 01JQ8Z2M', 'Page title, 20/28 600'],
  ['t-section', 'Failure reasons', 'Section, 16/24 600'],
  ['t-body', 'Up to 2,300 more devices can get this release.', 'Body, 14/20 400'],
  ['t-cell', 'Raised to 50% on 5 Dec at 10:42 UTC', 'Cell and button, 13/20'],
  ['t-label', 'Failure rate', 'Label, 12/16 500'],
  ['t-secondary', 'Updated 6 days ago', 'Secondary, 12/16 400'],
  ['t-micro', 'Threshold', 'Micro, 11/16 400'],
  ['t-stat num', '82.0%', 'Stat, 28/32 500, tabular'],
  ['mono', '01JQ8Z2M4K7XRT5N', 'Mono, Plex 13/20'],
] as const

const SWATCHES = [
  ['bg-background', 'Page'],
  ['bg-card', 'Surface'],
  ['bg-popover', 'Raised'],
  ['bg-muted', 'Strip'],
  ['bg-accent', 'Hover'],
  ['bg-selected', 'Selected row'],
  ['bg-primary', 'Accent'],
  ['bg-destructive', 'Danger fill'],
  ['bg-good-fill', 'Good'],
  ['bg-warn-fill', 'Warning'],
  ['bg-crit-fill', 'Critical'],
  ['bg-info-fill', 'Info'],
  ['bg-neutral-fill', 'Neutral'],
  ['bg-series-1', 'Series 1'],
  ['bg-series-2', 'Series 2'],
  ['bg-series-3', 'Series 3'],
  ['bg-series-older', 'Older'],
  ['bg-series-store', 'Store build'],
] as const

export default function Kit() {
  usePage('Kit')
  const [pref, setPref] = useThemePref()
  return (
    <AppShell
      topBar={
        <TopBar
          switcher={{ current: 'my-app', projects: PROJECTS }}
          trail={[{ label: 'production', href: '/_kit' }]}
          links={LINKS}
          active="projects"
          inboxCount={8}
          inboxHasAlert
          member={MEMBER}
          host="console.example.com"
        />
      }
    >
      <PageHeader
        title="Kit"
        actions={
          <ToggleGroup
            value={pref}
            onValueChange={(value) => setPref(value as ThemePref)}
            aria-label={copy.account.theme}
          >
            <ToggleGroupItem value="light">{copy.account.light}</ToggleGroupItem>
            <ToggleGroupItem value="dark">{copy.account.dark}</ToggleGroupItem>
            <ToggleGroupItem value="system">{copy.account.system}</ToggleGroupItem>
          </ToggleGroup>
        }
      />
      <p className="t-secondary -mt-6 mb-8">Dev build only.</p>
      <Section
        title="Buttons"
        note="32 px high; 44 px under coarse pointers. The primary is the one filled button on a screen."
      >
        <Buttons />
      </Section>
      <Section title="State badges and counts">
        <Badges />
      </Section>
      <Section title="Inputs">
        <Inputs />
      </Section>
      <Section title="Selection and toggles">
        <Selection />
      </Section>
      <Section title="Floating layers">
        <Floating />
      </Section>
      <Section title="Dialogs and sheets">
        <Layers />
      </Section>
      <Section title="Toasts">
        <Toasts />
      </Section>
      <Section title="Meter, chip, initials">
        <Meters />
      </Section>
      <Section title="Loading, empty, error">
        <Loading />
      </Section>
      <Section title="Store builds" note="The channel page's Binaries: a registered build, launched and not yet.">
        <StoreBuilds />
      </Section>
      <Section title="ActionBar">
        <div className="relative h-[72px] overflow-hidden rounded-8 border border-border">
          <ActionBar
            label="Pause rollout"
            actionKey="pause"
            onPress={() => toast.show(copy.toast.pausedAt(10))}
            className="!absolute !flex"
          />
        </div>
      </Section>
      <Section title="Type">
        <Box className="flex flex-col gap-4">
          {TYPE.map(([cls, sample, note]) => (
            <div key={note} className="grid items-baseline gap-1 sm:grid-cols-[260px_1fr] sm:gap-6">
              <span className="t-secondary">{note}</span>
              <span className={cls}>{sample}</span>
            </div>
          ))}
        </Box>
      </Section>
      <Section title="Colour">
        <Box className="grid grid-cols-2 gap-3 sm:grid-cols-6">
          {SWATCHES.map(([cls, name]) => (
            <div key={cls} className="flex flex-col gap-1.5">
              <span className={cn(cls, 'h-10 rounded-6 border border-border')} />
              <span className="t-secondary">{name}</span>
            </div>
          ))}
        </Box>
      </Section>
    </AppShell>
  )
}
