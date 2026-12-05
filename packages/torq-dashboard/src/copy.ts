import { formatInt } from '@/lib/format'

/** `1 device`, `2,300 devices`. */
const devices = (n: number) => `${formatInt(n)} ${n === 1 ? 'device' : 'devices'}`

/** Picks the verb for a count: `move` for many, `moves` for one. */
const verb = (n: number, many: string, one: string) => (n === 1 ? one : many)

/**
 * Every string the console shows, in one place, to review against the Terms table (docs/designs/dashboard.md) and to
 * translate later. Version 1 is English only. Sentence case, verbs on buttons, no exclamation marks. Labels that open
 * a dialog end in "…". Numbers, dates and times are formatted at the call site through `Intl`.
 */
export const copy = {
  brand: 'Torq',
  documentTitle: (page?: string) => (page ? `${page} · Torq` : 'Torq'),
  skipToContent: 'Skip to content',

  actions: {
    close: 'Close',
    closeMenu: 'Close menu',
    cancel: 'Cancel',
    copy: 'Copy',
    copied: 'Copied',
    undo: 'Undo',
    tryAgain: 'Try again',
    retry: 'Retry',
    retrying: 'Retrying…',
    clearFilters: 'Clear filters',
    goToProjects: 'Go to projects',
    signOut: 'Sign out',
  },

  nav: {
    projects: 'Projects',
    allProjects: 'All projects',
    inbox: 'Inbox',
    feedback: 'Feedback',
    announcements: 'Announcements',
    settings: 'Settings',
    main: 'Main',
    menu: 'Menu',
    openMenu: 'Open menu',
    account: 'Account',
    findProject: 'Find a project',
    projectSwitcher: 'switch project',
    inboxOpen: (count: number) => `Inbox, ${count} open`,
    back: (to: string) => `‹ ${to}`,
  },

  account: {
    theme: 'Theme',
    light: 'Light',
    dark: 'Dark',
    system: 'System',
    keyboardShortcuts: 'Keyboard shortcuts',
    shortcuts: 'Shortcuts',
    passkeys: 'Passkeys',
    tokens: 'Tokens',
    roles: { owner: 'Owner', releaser: 'Releaser', viewer: 'Viewer' },
  },

  /** State badges: the Terms table's words. */
  state: {
    stopped: 'Stopped',
    paused: (percent: number) => `Paused at ${percent}%`,
    rollingOut: (percent: number) => `Rolling out ${percent}%`,
    live: 'Live',
    embedded: 'Embedded',
    alert: 'Alert',
    reminder: 'Reminder',
    report: 'Report',
    open: 'Open',
    acknowledged: 'Acknowledged',
    resolved: 'Resolved',
  },

  empty: {
    projects: { title: 'No projects yet', line: 'A project appears when its first release is published.' },
    channel: { title: 'No releases yet', line: 'Publish one from your project folder.' },
    inbox: { title: 'Nothing open', line: 'Alerts, reminders and feedback reports appear here.' },
    filtered: { title: 'No items match' },
    chart: { title: 'No data in this range' },
    forbidden: { title: 'Your role can’t open this.', line: 'Owners can.' },
  },

  errors: {
    copyFailed: 'Couldn’t copy. Select the text and copy it yourself.',
    loadFailed: (what: string) => `Couldn’t load ${what}.`,
    refreshFailed: (time: string) => `Couldn’t refresh. Showing data from ${time}.`,
    offline: (time: string) => `You’re offline. Showing data from ${time}.`,
    offlineTooltip: 'You’re offline.',
    notFound: {
      title: 'Nothing at this address',
      line: 'The link may be old, or it may belong to another deployment.',
    },
    checksLate: (time: string) => `Checks haven’t run since ${time}`,
    checksNever: 'Checks haven’t run yet',
    what: {
      session: 'your session',
      projects: 'projects',
      releases: 'releases',
      release: 'this release',
      binaries: 'binaries',
      activity: 'the charts',
      audit: 'the audit log',
      tokens: 'tokens',
      deployment: 'the deployment',
    },
    networkLine: 'The network is down, or the server didn’t answer.',
    /** The server's own message as a sentence: a capital first letter and one full stop. */
    serverSentence: (message: string) => {
      const text = message.trim()
      if (text === '') return text
      const sentence = text.charAt(0).toUpperCase() + text.slice(1)
      return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`
    },
  },

  projects: {
    title: 'Projects',
    channelCount: (n: number) => `${n} ${n === 1 ? 'channel' : 'channels'}`,
    columns: {
      channel: 'Channel',
      release: 'Release',
      state: 'State',
      adoption: 'Adoption',
      failureRate: 'Failure rate',
      alert: 'Alert',
    },
    noOpen: '0 open',
    adoptionWord: 'adoption',
    failuresWord: 'failures',
    storeBuild: 'Store build',
    noEnabled: 'No enabled release',
  },

  channel: {
    rollBack: 'Roll back…',
    releases: 'Releases',
    columns: { release: 'Release', published: 'Published', state: 'State', adoption: 'Adoption', message: 'Message' },
    storeBuildOf: 'Store build',
    embeddedLine: 'Embedded in the app',
    published: (when: string) => `Published ${when}`,
    sortBy: (column: string) => `Sort by ${column}`,
    binaries: 'Binaries',
    binaryColumns: { framework: 'Framework id', version: 'Version', firstSeen: 'First seen', gets: 'Gets' },
    getsStore: 'The store build',
    getsAt: (percent: number) => ` at ${percent}%, otherwise `,
    getsOnly: 'Gets',
    adoptionTitle: 'Adoption by release',
    adoptionChart: 'Share of active devices',
    olderReleases: 'Older releases',
    emptyBinaries: 'No binaries seen yet',
    emptyBinariesLine: 'A binary appears when an app that runs Torq first launches.',
  },

  release: {
    title: 'Release',
    published: 'Published ',
    publishedBy: ' by ',
    alertStrip: (number: number) => `Alert #${number}: failure rate above threshold`,
    alertOpen: 'Open',
    tiles: {
      rollout: 'Rollout',
      adoption: 'Adoption',
      failureRate: 'Failure rate',
      activeDevices: 'Active devices',
    },
    adoptionFact: (day: string) => `of active devices, ${day}`,
    intervalFact: (text: string) => `95% interval ${text}`,
    activeFact: (day: string) => `on ${day} (UTC)`,
    noCount: 'No count yet',
    smallSample: 'Small sample',
    smallSampleValue: (f: number, n: number) => `${f} of ${n}`,
    activity: 'Activity',
    range: 'Range',
    rangeDays: (n: number) => `${n}\u00a0days`,
    charts: {
      downloads: 'Downloads',
      healthy: 'Healthy first launches',
      active: 'Active devices',
      failureRate: 'Failure rate',
    },
    seriesNames: {
      downloads: 'Downloads',
      healthy: 'Healthy launches',
      active: 'Active devices',
      failureRate: 'Failure rate',
    },
    failureReasons: 'Failure reasons',
    noFailures: 'No failures in this range.',
    audit: 'Audit',
    viewAll: 'View all',
    details: 'Details',
    detailTerms: {
      size: 'Size',
      key: 'Signing key',
      framework: 'Framework id',
      bytecode: 'Bytecode version',
      message: 'Message',
    },
    comparison: {
      higher: ' points higher than ',
      lower: ' points lower than ',
      tiny: 'less than 0.1',
      same: 'No clear difference from ',
      tooFewBefore: 'Too few launches on ',
      tooFewAfter: ' to compare',
      aria: (words: string, id: string, rate: string, f: number, n: number) =>
        `${words} release ${id}, which is at ${rate}, ${f} of ${n}.`,
    },
  },

  chart: {
    stillArriving: 'Still arriving',
    utc: 'UTC',
    showTable: 'Show as table',
    showChart: 'Show as chart',
    previousKey: (id: string, rate: string) => `Previous release ${id}\u00a0${rate}`,
    previousTip: (rate: string, interval: string, f: string, n: string) =>
      `${rate}, 95% interval ${interval}, ${f} of ${n}, last 14 days`,
    previousCaption: (id: string, rate: string, interval: string, f: string, n: string) =>
      `Previous release ${id}: ${rate} (${interval}), ${f} of ${n}, last 14 days.`,
    olderEvents: 'Older events not shown.',
    andMore: (n: number) => `and ${n} more`,
    sampleSize: (n: string) => `n = ${n}`,
    events: 'Events',
    eventsAt: (n: number, day: string) => `${n} ${n === 1 ? 'event' : 'events'}, ${day}`,
    summary: (title: string, days: number, latest: string) => `${title}, ${days} days, latest ${latest}`,
    date: 'Date',
    thresholdKey: (percent: string) => `Alert when the lower bound passes ${percent}%`,
    empty: 'No data in this range',
  },

  audit: {
    created: 'Release published',
    rollout: (from: number | null, to: number | null) =>
      from === null || to === null ? 'Rollout changed' : `Rollout ${from}% → ${to}%`,
    paused: (percent: number | null) => (percent === null ? 'Paused' : `Paused at ${percent}%`),
    unpaused: (percent: number | null) => (percent === null ? 'Unpaused' : `Unpaused at ${percent}%`),
    stopped: 'Stopped',
    enabled: (percent: number | null) => (percent === null ? 'Re-enabled' : `Re-enabled at ${percent}%`),
    rollbackTo: (id: string) => `Rolled back to ${id}`,
    rollbackToStore: 'Rolled back to the store build',
    rollbackMadeLive: 'Made live by a rollback',
    alertOpened: (number: number | null, reopened: boolean) =>
      `Alert ${number === null ? '' : `#${number} `}${reopened ? 'reopened' : 'opened'}`,
    alertResolved: (number: number | null) => `Alert ${number === null ? '' : `#${number} `}resolved`,
    replied: (number: number) => `Replied to #${number}`,
    tokenCreated: (label: string | null) => (label ? `Created the token ${label}` : 'Created a token'),
    tokenRevoked: (label: string | null) => (label ? `Revoked the token ${label}` : 'Revoked a token'),
    joinedAs: (role: string) => `Joined as ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}`,
    empty: 'Nothing has changed on this release.',
    // The rest of the sentences (Settings → Audit). Items, members, tokens and settings come with their own screens, and
    // their rows read as these until then.
    other: {
      'item.updated': 'Changed an item',
      'item.reply': 'Replied to an item',
      'feedback.erased': 'Erased an install’s reports',
      'project.updated': 'Changed a project',
      'announcement.created': 'Published an announcement',
      'announcement.ended': 'Ended an announcement',
      'member.invited': 'Invited a member',
      'member.invite_revoked': 'Revoked an invite',
      'member.joined': 'Joined',
      'member.role': 'Changed a role',
      'member.removed': 'Removed a member',
      'owner.claimed': 'Claimed the deployment',
      'owner.recovered': 'Recovered the deployment',
      'passkey.added': 'Added a passkey',
      'passkey.removed': 'Removed a passkey',
      'token.created': 'Created a token',
      'token.revoked': 'Revoked a token',
      'settings.changed': 'Changed settings',
      'check_settings.changed': 'Changed check settings',
      'alert_target.changed': 'Changed a notification target',
      'alert_target.updated': 'Changed a notification target',
    } as Record<string, string>,
  },

  auditLog: {
    columns: { when: 'When', who: 'Who', what: 'What', on: 'On' },
    chip: 'Release',
    clearFilter: 'Clear filter',
    loadOlder: 'Load older',
    loadingOlder: 'Loading…',
    empty: { title: 'Nothing logged yet', line: 'Changes to releases, members and settings appear here.' },
    emptyFiltered: { title: 'Nothing logged for this release', line: 'Changes to it appear here.' },
    removedMember: 'removed member',
    table: 'Audit log',
  },

  /** Settings → Tokens (docs/designs/dashboard.md, Settings). */
  tokens: {
    personal: 'Personal tokens',
    service: 'Service tokens',
    create: 'Create token…',
    createService: 'Create service token…',
    columns: {
      label: 'Label',
      created: 'Created',
      lastUsed: 'Last used',
      role: 'Role',
      createdBy: 'Created by',
      actions: 'Actions',
    },
    never: 'Never',
    lastUsedNever: 'last used never',
    roles: { viewer: 'Viewer', releaser: 'Releaser' },
    removedMember: 'Removed member',
    actionsFor: (name: string) => `Actions for ${name}`,
    revokeItem: 'Revoke token…',
    kindName: { pat: 'personal token', svc: 'service token' },
    empty: { title: 'No tokens yet' },
    emptyService: { title: 'No service tokens yet' },
    form: {
      title: { pat: 'Create personal token', svc: 'Create service token' },
      label: 'Label',
      help: { pat: 'For example, the machine it lives on.', svc: 'For example, the pipeline that uses it.' },
      required: 'Enter a label.',
      tooLong: (max: number) => `Use ${max} characters or fewer.`,
      oneLine: 'Keep the label on one line.',
      role: 'Role',
      roles: {
        viewer: { name: 'Viewer', line: 'Can read everything.' },
        releaser: { name: 'Releaser', line: 'Can publish, raise, pause, stop and roll back.' },
      },
      confirm: 'Create token',
      busy: 'Creating…',
      failed: 'Couldn’t create the token.',
    },
    created: {
      title: 'Token created',
      field: 'Token',
      copy: 'Copy token',
      done: 'Done',
      // Each line is its words and its code, so the code can be set in mono.
      line: {
        pat: ['Shown once. Paste it into ', 'torq login', ', or set it as ', 'TORQ_TOKEN', '.'],
        svc: ['Shown once. Set it as ', 'TORQ_TOKEN', ' in CI.'],
      },
    },
    revoke: {
      title: 'Revoke token?',
      body: 'Anything that uses it gets a 401 on its next request. This can’t be undone.',
      confirm: 'Revoke token',
      busy: 'Revoking…',
      failed: 'Couldn’t revoke the token.',
      gone: 'That token was already revoked.',
    },
  },

  settings: {
    title: 'Settings',
    sections: 'Settings sections',
    names: {
      projects: 'Projects',
      members: 'Members',
      notifications: 'Notifications',
      checks: 'Checks',
      feedback: 'Feedback',
      passkeys: 'Passkeys',
      tokens: 'Tokens',
      audit: 'Audit',
      deployment: 'Deployment',
    },
    deployment: {
      name: 'Name',
      console: 'Console',
      consoleVersion: 'Console version',
      deviceVersion: 'Device Worker version',
      lastCheck: 'Last successful check run',
      skipped: 'Releases not checked',
      skippedLine:
        'Checks cover the newest 100 enabled releases, and a regression check needs a release’s previous release among them.',
      schema: (n: number) => `schema ${n}`,
      behind: 'Behind the console. Run',
      never: 'Never',
      unreachable: 'Not reachable',
    },
  },

  quiet: {
    host: 'Console',
    yourName: 'Your name',
    nameRequired: 'Enter your name.',
    waiting: 'Waiting for your passkey…',
    cancelled: 'Passkey sign-in was cancelled. Try again.',
    unsupported: 'This browser doesn’t support passkeys.',
    goToSignIn: 'Go to sign in',
    signIn: {
      heading: 'Sign in',
      button: 'Sign in with a passkey',
      foot: 'No account? Ask an owner for an invite link.',
    },
    claim: {
      heading: 'Claim this deployment',
      button: 'Create a passkey',
      foot: 'This link works once and expires 15 minutes after it was made.',
      dead: 'This link has expired or was already used. Run',
      deadAfter: 'again.',
      command: 'torq console claim',
      exists: 'This deployment already has an owner. Sign in, or run',
      existsAfter: 'if the owner lost their passkey.',
      existsCommand: 'torq console recover',
      welcome: 'You own this deployment.',
    },
    recover: {
      heading: 'Recover this deployment',
      sentence: 'You become an owner. Owners without a passkey are removed.',
      button: 'Create a passkey',
      foot: 'This link works once and expires 15 minutes after it was made.',
      dead: 'This link has expired or was already used. Run',
      deadAfter: 'again.',
      command: 'torq console recover',
      welcome: 'You own this deployment.',
    },
  },

  commands: { publish: 'torq publish' },

  time: {
    noCount: 'No count yet',
    now: 'now',
    empty: '—',
  },

  toast: {
    copied: 'Copied',
    pausedAt: (percent: number) => `Paused at ${percent}%.`,
    raisedTo: (percent: number) => `Raised to ${percent}%.`,
    resolved: (number: number) => `Resolved #${number}.`,
    inviteRevoked: 'Invite revoked.',
    unpause: 'Unpause…',
    unpausedAt: (percent: number) => `Unpaused at ${percent}%.`,
    reenabledAt: (percent: number) => `Re-enabled at ${percent}%.`,
    stopped: 'Stopped.',
    stoppedId: (id: string) => `Stopped ${id}.`,
    rolledBackTo: (id: string) => `Rolled back to ${id}.`,
    rolledBackToStore: 'Rolled back to the store build.',
    tokenRevoked: 'Token revoked.',
  },

  /** Release actions, their dialogs and sheets (docs/designs/dashboard.md, Dialogs and changes). */
  act: {
    labels: {
      stop: 'Stop release…',
      pause: 'Pause rollout…',
      raise: 'Raise rollout…',
      unpause: 'Unpause rollout…',
      enable: 'Re-enable release…',
      rollback: 'Roll back…',
      copy: 'Copy release id',
    },
    more: 'More actions',
    actions: 'Actions…',
    actionsTitle: 'Actions',
    actionsBar: 'Release actions',
    /** Why a control is disabled: the member's role can't use it. */
    roleSheet: 'Releasers and owners can change a release.',
    roleTip: {
      stop: 'Releasers and owners can stop a release.',
      pause: 'Releasers and owners can pause a rollout.',
      raise: 'Releasers and owners can raise a rollout.',
      unpause: 'Releasers and owners can unpause a rollout.',
      enable: 'Releasers and owners can re-enable a release.',
      rollback: 'Releasers and owners can roll back.',
    },
    offlineTip: 'You’re offline.',

    footnote: (day: string) =>
      `Based on active devices on ${day} (UTC). Devices send counts late, so recent days change.`,
    noCount: (day: string) => `This release is newer than ${day} (UTC), so there is no count yet.`,
    noCountMany: (day: string) => `A release in this rollback is newer than ${day} (UTC), so there is no count yet.`,
    alertRow: (number: number, rate: string, interval: string) =>
      `Alert #${number} is open: failure rate ${rate} (${interval}).`,
    /**
     * `when` is `formatRelative`'s answer: "now", "14 min. ago", "yesterday" or, after a week, "3 Dec". The design's
     * sentence is "paused this 14 min. ago"; a date can't follow "this", so it reads "paused this release on 3 Dec".
     */
    autoPaused: (when: string) => {
      const at =
        when === 'now'
          ? 'this just now'
          : when === 'yesterday' || when.endsWith('ago')
            ? `this ${when}`
            : `this release on ${when}`
      return `The failure-rate check paused ${at}. It won’t pause it again.`
    },
    alertOpen: (number: number) => `Alert #${number} is open.`,
    typeLabel: 'Type',
    typeLabelAfter: 'to confirm',
    typeFirst: (name: string) => `Type ${name} first.`,
    typeMatches: 'Matches',

    raise: {
      title: 'Raise rollout',
      current: (percent: number) => `Current ${percent}%`,
      slider: 'Rollout percent',
      valueText: (percent: number, more: string | null) => (more === null ? `${percent}%` : `${percent}%, ${more}`),
      moreDevices: (n: number) => `about ${formatInt(n)} more ${n === 1 ? 'device' : 'devices'}`,
      preset: (percent: number) => `${percent}%`,
      presets: 'Presets',
      paused: 'Takes effect when you unpause.',
      confirm: (percent: number) => `Raise to ${percent}%`,
      busy: 'Raising…',
      failed: 'Couldn’t raise.',
      stale: 'The rollout is already higher than that. A rollout only goes up.',
    },
    pause: {
      title: (percent: number) => `Pause rollout at ${percent}%?`,
      confirm: 'Pause rollout',
      busy: 'Pausing…',
      failed: 'Couldn’t pause.',
      noNew: ' No new device gets it.',
    },
    unpause: {
      title: (percent: number) => `Unpause rollout at ${percent}%?`,
      confirm: 'Unpause rollout',
      busy: 'Unpausing…',
      failed: 'Couldn’t unpause.',
      none: 'Every device in its rollout already has it. New devices can get it again.',
      noCountTail: ' New devices can get it again.',
    },
    enable: {
      title: 'Re-enable release?',
      confirm: 'Re-enable release',
      busy: 'Re-enabling…',
      failed: 'Couldn’t re-enable.',
      goesLive: (percent: number, alsoUnpauses: boolean) =>
        `It goes live at ${percent}%.${alsoUnpauses ? ' Re-enabling also unpauses it.' : ''}`,
      instead: 'Devices in',
      insteadAfter: '’s rollout get that one instead.',
    },
    stop: {
      title: 'Stop release?',
      confirm: 'Stop release',
      busy: 'Stopping…',
      failed: 'Couldn’t stop.',
    },
    rollback: {
      title: 'Roll back',
      nowLabel: 'now',
      newest: 'Stop the newest release',
      newestLine: 'Devices on it move to the next release their binary can run.',
      specific: 'A specific release',
      specificLine: 'Choose an enabled release.',
      specificPicked: 'Release to roll back to',
      choose: 'Choose a release',
      store: 'Store build',
      storeLine: (n: number) => `About ${devices(n)} ${verb(n, 'go', 'goes')} back to it.`,
      aboutDevices: (n: number) => `About ${devices(n)} ${verb(n, 'are', 'is')} on it.`,
      aboutDevicesTo: (n: number) => `About ${devices(n)} ${verb(n, 'move', 'moves')} to it.`,
      group: 'What to roll back to',
      confirmNewest: (id: string) => `Stop ${id}`,
      confirmTo: (id: string) => `Roll back to ${id}`,
      confirmStore: 'Roll back to the store build',
      chooseFirst: 'Choose an option first.',
      busy: 'Rolling back…',
      failed: 'Couldn’t roll back.',
    },
    sentence: {
      stop: {
        before: (n: number) => `About ${devices(n)} ${verb(n, 'move', 'moves')} off it on their next launch, to `,
        mid: ' where they are in its rollout, otherwise to the bundle in the store build.',
        store: 'the bundle in the store build.',
      },
      raise: (n: number) =>
        `Up to about ${formatInt(n)} more ${n === 1 ? 'device' : 'devices'} can get this release on their next launch.`,
      pause: (n: number) => `About ${devices(n)} ${verb(n, 'keep', 'keeps')} it. No new device gets it.`,
      enable: (n: number) => `Up to about ${devices(n)} can get this release again on their next launch.`,
    },
  },
} as const
