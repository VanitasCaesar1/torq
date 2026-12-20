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
    notifications: 'Notifications',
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
    targets: { title: 'No targets yet', line: 'Until you add one, alerts only show in the inbox.' },
  },

  errors: {
    signOutFailed: 'Couldn’t sign out. Try again.',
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
      compare: 'this comparison',
      experiment: 'this experiment',
      binaries: 'binaries',
      activity: 'the charts',
      audit: 'the audit log',
      tokens: 'tokens',
      members: 'members',
      passkeys: 'your passkeys',
      invites: 'invites',
      deployment: 'the deployment',
      inbox: 'the inbox',
      item: 'this item',
      feedback: 'the reports',
      checks: 'the check settings',
      settings: 'the feedback settings',
      targets: 'alert targets',
      emailSettings: 'the email sender',
      announcements: 'the announcements',
      announcement: 'this announcement',
      workflows: 'the workflows',
      workflow: 'this workflow',
      messages: 'the messages',
      message: 'this message',
      installs: 'the installs',
      credentials: 'the credentials',
      userKeys: 'the user keys',
      webhooks: 'the webhooks',
      errorGroups: 'the errors',
      ramp: 'the ramp',
      reasons: 'the failure reasons',
      details: 'the details',
    },
    dialogFailed: 'Couldn’t open this window.',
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
    alertLabel: (number: number) => `Alert #${number}`,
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
    emptyBinariesLine: 'A build appears when you register it with torq binaries register, or when it first launches.',
    notLaunchedYet: 'Not launched yet',
    registeredOn: (date: string) => `Registered ${date}`,
    registered: 'Registered',
    registeredFor: (channel: string) => `Not registered for this channel (first registered for ${channel})`,
    /** Under a build's version when no registration proved one: what its first device sent at launch, unchecked. */
    reportedBytecode: (version: number) => `Reported bytecode version ${version}`,
    reportedBytecodeTitle:
      'Sent by the first device that launched this build, and not checked. Registering the build records the version from the build itself.',
    /** The rollout cell's tag: "ramp 2/4", or "ramp held". Nothing once the ramp is done. */
    rampTag: (step: number, of: number) => `ramp ${step}/${of}`,
    rampHeldTag: 'ramp held',
  },

  release: {
    title: 'Release',
    published: 'Published ',
    publishedBy: ' by ',
    alertStrip: (number: number) => `Alert #${number}: failure rate above threshold`,
    alertOpen: 'Open',
    alertAge: ' · ',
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
    /** Launch answers a device refused because they were not signed for it (protocol v2). Shown only when there are some. */
    rejectedAnswers: 'Rejected answers',
    rejectedReasons: {
      unsigned: 'Not signed',
      bad_statement: 'Server key not vouched for',
      old_statement: 'Older server key statement',
      bad_signature: 'Signature did not match',
    } as Record<string, string>,
    audit: 'Audit',
    viewAll: 'View all',
    details: 'Details',
    detailTerms: {
      size: 'Size',
      key: 'Signing key',
      frameworkName: 'Framework',
      framework: 'Framework id',
      bytecode: 'Bytecode version',
      message: 'Message',
      sourceMap: 'Source map',
    },
    frameworkNames: { 'nitro-ui': 'NitroUI', 'react-native': 'React Native' } as Record<string, string>,
    noSourceMap: 'None',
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

  /** The Symbolicate a stack dialog (docs/designs/error-reports.md, "Symbolication in the console"). */
  symbolicate: {
    menu: 'Symbolicate a stack…',
    title: 'Symbolicate a stack',
    label: 'Stack',
    help: 'Paste a stack from a device. It stays in this browser; only the source map is downloaded.',
    placeholder: 'at checkout (address at main.hbc:1:3978)',
    result: 'Symbolicated stack',
    done: 'Done',
    loading: 'Loading the source map…',
    noFrames: 'No bytecode frames in this text. A frame ends in (address at main.hbc:1:3217).',
    counted: (resolved: number, frames: number) =>
      `${resolved} of ${frames} ${frames === 1 ? 'frame has' : 'frames have'} a source position.`,
    none: {
      title: 'No source map',
      line: 'Frames show bytecode offsets until one is stored. Store it with',
      command: 'torq source-map upload',
    },
    failed: 'Couldn’t load the source map.',
    unreadable: 'Couldn’t read the source map.',
  },

  /** Error groups on the release page and in the inbox (docs/designs/error-reports.md, "Error groups in the console"). */
  errorGroups: {
    title: 'Errors',
    topErrors: 'Top errors',
    /** The button and the `…` menu's items. The dialog's own words are `symbolicate`. */
    menu: 'Errors',
    clearItem: 'Clear groups…',
    ownersOnly: 'Owners can clear groups.',
    nothingToClear: 'There are no groups to clear.',
    bytecode: (offset: number) => `bytecode ${offset}`,
    /** "214 reports" for an exact count, "at most 214 reports" for a group that took over an evicted one's slot. */
    reports: (n: number, atMost: boolean) =>
      `${atMost ? 'at most ' : ''}${formatInt(n)} ${n === 1 ? 'report' : 'reports'}`,
    ended: (n: number) => `ended the update on ${formatInt(n)} ${n === 1 ? 'device' : 'devices'}`,
    sep: ' · ',
    frames: 'Frames',
    noMap: (name: string) => `${name} has no source map, so frames show bytecode offsets. Store one with`,
    noMapCommand: 'torq source-map upload',
    mapFailed: 'Couldn’t load the source map, so frames show bytecode offsets.',
    totals: (n: number) =>
      `${formatInt(n)} ${n === 1 ? 'error' : 'errors'} in all. Groups count launches, at most one per launch and error.`,
    list: 'Error groups',
    empty: {
      title: (name: string) => `No errors from ${name}`,
      line: (name: string) =>
        `Errors that devices report while running ${name} appear here, grouped by where they were thrown.`,
    },
    clear: {
      title: 'Clear error groups',
      body: (groups: number, name: string) =>
        `Clears ${groups} ${groups === 1 ? 'group' : 'groups'} of ${name}. Counts in Failure reasons stay.`,
      confirm: 'Clear groups',
      busy: 'Clearing…',
      failed: 'Couldn’t clear the groups.',
      toast: (cleared: number) => `Cleared ${cleared} ${cleared === 1 ? 'group' : 'groups'}.`,
    },
  },

  /** The Compare screen (docs/designs/dashboard.md, Screens → Compare). */
  compare: {
    title: 'Compare',
    open: 'Compare…',
    back: 'Compare releases',
    range: 'Range',
    /** "Counted over 22 Nov to 5 Dec (UTC)." */
    window: (since: string, until: string) => `Counted over ${since} to ${until} (UTC).`,
    table: 'Compare two releases',
    left: 'Release on the left',
    right: 'Release on the right',
    rows: {
      launches: 'Launches',
      failures: 'Failures',
      failureRate: 'Failure rate',
      jsErrors: 'JavaScript errors per 1,000 active device-days',
      jsErrorsShort: 'JS errors per 1,000 active device-days',
      notMarked: 'Not marked healthy',
    },
    intervalFact: (text: string) => `95% interval ${text}`,
    smallSample: 'Small sample',
    /** The verdict, "v22 fails more often than v21: 5.7 points higher." */
    higher: (a: string, b: string, points: string) => `${a} fails more often than ${b}: ${points} points higher.`,
    lower: (a: string, b: string, points: string) => `${a} fails less often than ${b}: ${points} points lower.`,
    tiny: 'less than 0.1',
    same: (a: string, b: string) => `No clear difference between ${a} and ${b}.`,
    tooFew: (name: string, n: number, min: number) => `Too few launches on ${name} to compare (${n} of ${min}).`,
    note: 'A rollout compares people updating with people installing.',
    jsNote: 'JavaScript errors count events, not devices, so they get no verdict.',
    charts: { failureRate: 'Failure rate', healthy: 'Healthy first launches' },
    noData: 'No launches in this range',
    notComparable: {
      title: 'Can’t compare these releases',
      line: 'Both must be on the same app, platform and channel.',
      action: 'Go to the channel',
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
    sourceMapStored: 'Stored a source map',
    sourceMapReplaced: 'Replaced the source map',
    rollout: (from: number | null, to: number | null) =>
      from === null || to === null ? 'Rollout changed' : `Rollout ${from}% → ${to}%`,
    paused: (percent: number | null) => (percent === null ? 'Paused' : `Paused at ${percent}%`),
    unpaused: (percent: number | null) => (percent === null ? 'Unpaused' : `Unpaused at ${percent}%`),
    stopped: 'Stopped',
    enabled: (percent: number | null) => (percent === null ? 'Re-enabled' : `Re-enabled at ${percent}%`),
    rollbackTo: (id: string) => `Rolled back to ${id}`,
    rollbackToStore: 'Rolled back to the store build',
    rollbackMadeLive: 'Made live by a rollback',
    experimentStarted: (name: string | null) => (name ? `Started experiment ${name}` : 'Started an experiment'),
    experimentRaised: (from: number | null, to: number | null) =>
      from === null || to === null ? 'Raised an experiment' : `Raised an experiment ${from}% → ${to}%`,
    experimentEnded: (name: string | null, outcome: string | null, rolledBack: boolean) => {
      const what = name ? `experiment ${name}` : 'an experiment'
      if (rolledBack) return `Ended ${what} by a rollback`
      return outcome === 'winner' ? `Ended ${what} with a winner` : `Ended ${what} with no winner`
    },
    alertOpened: (number: number | null, reopened: boolean) =>
      `Alert ${number === null ? '' : `#${number} `}${reopened ? 'reopened' : 'opened'}`,
    alertResolved: (number: number | null) => `Alert ${number === null ? '' : `#${number} `}resolved`,
    replied: (number: number) => `Replied to #${number}`,
    erased: (count: number) => `Erased an install’s reports (${count})`,
    tokenCreated: (label: string | null) => (label ? `Created the token ${label}` : 'Created a token'),
    tokenRevoked: (label: string | null) => (label ? `Revoked the token ${label}` : 'Revoked a token'),
    binaryRegistered: (version: string | null) =>
      version ? `Registered store build ${version}` : 'Registered a store build',
    binaryUnregistered: (version: string | null) =>
      version ? `Unregistered store build ${version}` : 'Unregistered a store build',
    /** Ship (docs/designs/ship.md): build numbers and store uploads. */
    buildNumberTaken: (number: number | null) =>
      number === null ? 'Took a build number' : `Took build number ${number}`,
    buildNumberRaised: (number: number | null) =>
      number === null ? 'Raised a build number' : `Raised the build number to ${number}`,
    storeUploadStarted: (version: string | null) =>
      version ? `Started uploading build ${version} to a store` : 'Started a store upload',
    storeUploadChanged: (state: string | null) => (state ? `A store upload is now ${state}` : 'Changed a store upload'),
    /** Ramps (docs/designs/guarded-rollouts.md, section 9): the `ramp.*` rows, and the ramp check's raise. */
    rampStarted: (steps: number[] | null, hours: string | null) =>
      steps === null
        ? 'Ramp started'
        : `Ramp started: ${steps.map((step) => `${step}%`).join(' → ')}${hours === null ? '' : `, ${hours} a step`}`,
    rampEdited: (steps: number[] | null, hours: string | null) =>
      steps === null
        ? 'Ramp changed'
        : `Ramp changed: ${steps.map((step) => `${step}%`).join(' → ')}${hours === null ? '' : `, ${hours} a step`}`,
    rampResumed: (percent: number | null, step: number | null) =>
      percent === null ? 'Ramp resumed' : `Ramp resumed at ${percent}%${step === null ? '' : ` (step ${step})`}`,
    rampMoved: (percent: number | null, step: number | null) =>
      percent === null || step === null
        ? 'Ramp moved'
        : `Ramp moved to ${percent}% (step ${step}) after a raise by hand`,
    rampHeld: (percent: number | null, reason: string | null) =>
      `Ramp held${percent === null ? '' : ` at ${percent}%`}${reason === null ? '' : `: ${reason}`}`,
    rampHeldReasons: { failure_cap: 'failure cap', failure_rate: 'failure rate' } as Record<string, string>,
    rampDone: (percent: number | null) => (percent === null ? 'Ramp finished' : `Ramp finished at ${percent}%`),
    rampEnded: (cause: string | null, percent: number | null) => {
      const at = percent === null ? '' : ` at ${percent}%`
      switch (cause) {
        case 'cancelled':
          return `Ramp cancelled${at}`
        case 'replaced':
          return `Ramp replaced by another ramp${at}`
        case 'superseded':
          return 'Ramp ended: a newer release reached 100%'
        case 'stopped':
          return 'Ramp ended: the release was stopped'
        default:
          return 'Ramp ended'
      }
    },
    /** The ramp check's raise: `release.rollout` by `guard`, with the step in its detail. */
    rampAdvanced: (to: number, step: number, of: number) => `Moved to ${to}% (ramp step ${step} of ${of})`,
    joinedAs: (role: string) => `Joined as ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}`,
    invitedAs: (role: string) => `Invited ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}`,
    // The row keeps the member's name from the day it was written. An older row has none, so the sentence says "a member".
    madeRole: (role: string, name: string | null) =>
      `Made ${name ?? 'a member'} ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}`,
    removedMember: (name: string) => `Removed ${name}`,
    /** A project's change (docs/designs/dashboard.md, Settings → Audit): its name, its feedback switch, or both. */
    projectRenamed: (name: string) => `Renamed the project to ${name}`,
    projectNameCleared: 'Cleared the project’s name',
    feedbackSwitched: (on: boolean) => `Turned feedback ${on ? 'on' : 'off'}`,
    errorReportsSwitched: (on: boolean) => `Turned error reports ${on ? 'on' : 'off'}`,
    errorsCleared: (cleared: number | null) =>
      cleared === null ? 'Cleared the error groups' : `Cleared ${cleared} error ${cleared === 1 ? 'group' : 'groups'}`,
    /**
     * A member's change to an item (`item.updated`). The server writes one row for each of a state, an assignee and a
     * set of tags. An older assignment has no name, so it reads "Assigned #12". The spec words the first four; the
     * reopen, the unassign and the untag are in the same style.
     */
    itemAcknowledged: (number: number) => `Acknowledged #${number}`,
    itemResolved: (number: number) => `Resolved #${number}`,
    itemReopened: (number: number) => `Reopened #${number}`,
    itemAssigned: (number: number, name: string | null) =>
      name ? `Assigned #${number} to ${name}` : `Assigned #${number}`,
    itemUnassigned: (number: number) => `Unassigned #${number}`,
    /** "billing", "billing and urgent", "billing, urgent and ios". */
    tagList: (tags: string[]) =>
      tags.length < 2 ? tags.join('') : `${tags.slice(0, -1).join(', ')} and ${tags.at(-1)}`,
    itemTagged: (number: number, tags: string) => `Tagged #${number} ${tags}`,
    itemUntagged: (number: number, tags: string) => `Untagged #${number} ${tags}`,
    // A row that added and removed tags: "Tagged #12 ios and untagged billing".
    itemTaggedAndUntagged: (number: number, added: string, removed: string) =>
      `Tagged #${number} ${added} and untagged ${removed}`,
    /**
     * An alert target (`alert_target.changed` and `.updated`). Its name is the one the owner typed, shown as it is.
     * A row without a name reads "an alert target".
     */
    targetAdded: (name: string | null) => (name ? `Added the target ${name}` : 'Added an alert target'),
    targetDeleted: (name: string | null) => (name ? `Deleted the target ${name}` : 'Deleted an alert target'),
    targetSwitched: (name: string | null, on: boolean) =>
      `Turned ${on ? 'on' : 'off'} ${name ? `the target ${name}` : 'an alert target'}`,
    targetSends: (name: string | null) => `Changed what ${name ?? 'an alert target'} sends`,
    // The second half of a row that did both: "Turned off the target #releases and changed what it sends".
    targetAlsoSends: 'changed what it sends',
    /** `alert_target.resent`: "Sent 3 messages to #releases again", "Sent 1 message to #releases again". */
    targetResent: (name: string | null, count: number) =>
      `Sent ${count} ${count === 1 ? 'message' : 'messages'} to ${name ?? 'an alert target'} again`,
    empty: 'Nothing has changed on this release.',
    // The rest of the sentences (Settings → Audit). Items, members, tokens and settings come with their own screens, and
    // their rows read as these until then.
    other: {
      'item.updated': 'Changed an item',
      'item.reply': 'Replied to an item',
      'feedback.erased': 'Erased an install’s reports',
      'project.updated': 'Changed a project',
      'ramp.started': 'Started a ramp',
      'ramp.edited': 'Changed a ramp',
      'ramp.resumed': 'Resumed a ramp',
      'ramp.ended': 'Ended a ramp',
      'ramp.moved': 'Moved a ramp',
      'ramp.held': 'Held a ramp',
      'ramp.done': 'Finished a ramp',
      'assets.uploaded': 'Uploaded update assets',
      'binary.registered': 'Registered a store build',
      'binary.unregistered': 'Unregistered a store build',
      'build_number.taken': 'Took a build number',
      'build_number.raised': 'Raised a build number',
      'store_upload.started': 'Started a store upload',
      'store_upload.changed': 'Changed a store upload',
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
      'server_statement.upload': 'Certified a server key',
      'settings.changed': 'Changed settings',
      'check_settings.changed': 'Changed check settings',
      'alert_target.changed': 'Changed an alert target',
      'alert_target.updated': 'Changed an alert target',
      'alert_target.resent': 'Sent messages again',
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
    roles: { viewer: 'Viewer', releaser: 'Releaser', notifier: 'Notifier' },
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
        // Offered only on a deployment that runs notifications.
        notifier: { name: 'Notifier', line: 'Can send notifications and nothing else.' },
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

  /** Settings → Alerts (docs/designs/dashboard.md, Settings → Notifications). */
  alerts: {
    table: 'Alert targets',
    add: 'Add target…',
    columns: {
      on: 'On',
      target: 'Target',
      kind: 'Kind',
      sends: 'Sends',
      lastDelivery: 'Last delivery',
      actions: 'Actions',
    },
    kinds: { slack: 'Slack', discord: 'Discord', webhook: 'Webhook', email: 'Email' },
    sends: {
      alert: 'Alerts',
      report: 'Feedback reports',
      both: 'Alerts and reports',
    },
    switchFor: (name: string) => `On for ${name}`,
    actionsFor: (name: string) => `Actions for ${name}`,
    sendTest: 'Send test',
    sendTestFor: (name: string) => `Send test to ${name}`,
    sending: 'Sending…',
    testSent: (name: string) => `Test sent to ${name}.`,
    testFailed: (reason: string) => `Couldn’t send the test. ${reason}`,
    updateFailed: (name: string, reason: string) => `Couldn’t update ${name}. ${reason}`,
    changeItem: 'Change what it sends…',
    deleteItem: 'Delete target',
    deleteFailed: (name: string, reason: string) => `Couldn’t delete ${name}. ${reason}`,
    /** "Failing. Last error 10:42: <error>". There is no count: the API doesn’t give one. */
    lastDelivery: (time: string | null, error: string) =>
      time === null ? `Failing. Last error: ${error}` : `Failing. Last error ${time}: ${error}`,
    /** "3 not delivered" after the last error, or alone: messages Torq gave up on in the last 7 days. The number is set apart. */
    notDelivered: 'not delivered',
    undeliveredHint: (count: number) =>
      `${count} ${count === 1 ? 'message' : 'messages'} in the last 7 days ${count === 1 ? 'was' : 'were'} not delivered.`,
    resendItem: 'Send again',
    resendOff: 'Switch the target on first',
    // A run sends 20 messages, so more than 20 take more than one run.
    resent: (count: number, name: string) =>
      `${count} ${count === 1 ? 'message' : 'messages'} queued for ${name}. ` +
      (count > 20
        ? 'They go out 20 at a time, every 15 minutes.'
        : `${count === 1 ? 'It goes' : 'They go'} out within 15 minutes.`),
    resentNothing: (name: string) => `Nothing to send again for ${name}.`,
    resendFailed: (reason: string) => `Couldn’t queue the messages. ${reason}`,
    reminders: 'Reminders show in the inbox only.',
    gone: 'That target was already deleted.',
    form: {
      title: 'Add target',
      kind: 'Kind',
      name: 'Name',
      nameRequired: 'Enter a name.',
      nameTooLong: (max: number) => `Use ${max} characters or fewer.`,
      url: 'Webhook URL',
      urlError: 'Use a link that starts with https://.',
      addresses: 'Addresses',
      addressesHelp: 'Up to 5, separated by commas.',
      addressesError: 'Enter 1 to 5 email addresses.',
      emailNeedsKey: 'Email needs a Resend key.',
      sends: 'Sends',
      sendsError: 'Choose at least one.',
      confirm: 'Add target',
      busy: 'Adding…',
      failed: 'Couldn’t add the target.',
    },
    added: {
      title: 'Target added',
      field: 'Secret',
      copy: 'Copy secret',
      done: 'Done',
      // The words and the code alternate, starting with words, so the header can be set in mono.
      line: ['Shown once. Use it to check the ', 'X-Torq-Signature', ' header.'],
    },
    change: {
      title: (name: string) => `What ${name} sends`,
      confirm: 'Save',
      busy: 'Saving…',
      failed: 'Couldn’t update the target.',
    },
    email: {
      title: 'Email',
      label: 'From address',
      help: 'Verified in Resend. Leave empty to turn email off.',
      error: 'Enter an email address, like alerts@example.com.',
      save: 'Save changes',
      saving: 'Saving…',
      saved: 'Email sender saved.',
      failed: (reason: string) => `Couldn’t save the email sender. ${reason}`,
    },
  },

  /** Settings → Members (docs/designs/dashboard.md, Settings). */
  members: {
    invite: 'Invite member…',
    columns: { member: 'Member', role: 'Role', passkeys: 'Passkeys', lastSeen: 'Last seen', actions: 'Actions' },
    you: '(you)',
    now: 'Now',
    never: 'Never',
    passkeyCount: (n: number) => `${n} ${n === 1 ? 'passkey' : 'passkeys'}`,
    lastSeen: 'last seen',
    roles: { viewer: 'Viewer', releaser: 'Releaser', owner: 'Owner' },
    /** The role with its article, for a sentence: "Sam is now a releaser." */
    roleSentence: { viewer: 'a viewer', releaser: 'a releaser', owner: 'an owner' },
    roleFor: (name: string) => `Role for ${name}`,
    actionsFor: (name: string) => `Actions for ${name}`,
    removeItem: (name: string) => `Remove ${name}…`,
    lastOwner: 'A deployment needs at least one owner.',
    removeSelf: 'Ask another owner to remove you.',
    invites: {
      title: 'Invites',
      empty: 'No pending invites',
      createdBy: (name: string) => `Created by ${name}`,
      removedMember: 'a removed member',
      expiresIn: (when: string) => `Expires in ${when}`,
      revoke: 'Revoke',
      revokeFor: (role: string, by: string) => `Revoke the ${role.toLowerCase()} invite by ${by}`,
      revokeFailed: 'Couldn’t revoke the invite.',
    },
    form: {
      title: 'Invite a member',
      role: 'Role',
      roles: {
        viewer: { name: 'Viewer', line: 'Can read everything.' },
        releaser: { name: 'Releaser', line: 'Can publish, raise, pause, stop and roll back.' },
        owner: { name: 'Owner', line: 'Can do all of that, and manage members, tokens and settings.' },
      },
      confirm: 'Create invite link',
      busy: 'Creating…',
      failed: 'Couldn’t create the invite.',
    },
    created: {
      title: 'Invite link',
      field: 'Invite link',
      copy: 'Copy link',
      done: 'Done',
      line: (when: string) => `Works once. Expires in ${when}.`,
    },
    change: {
      title: (name: string) => `Change ${name}’s role?`,
      body: (name: string, from: string, to: string) => `${name} goes from ${from} to ${to}.`,
      effect: {
        viewer: 'They can read everything and change nothing.',
        releaser: 'They can publish, raise, pause, stop and roll back.',
        owner: 'They can also manage members, tokens and settings.',
      },
      confirm: { viewer: 'Make viewer', releaser: 'Make releaser', owner: 'Make owner' },
      busy: 'Changing…',
      failed: 'Couldn’t change the role.',
      gone: 'That member was already removed.',
    },
    remove: {
      title: (name: string) => `Remove ${name}?`,
      body: 'They can’t sign in any more, and their personal tokens stop working. Invites they made that no one used are revoked. This can’t be undone.',
      confirm: (name: string) => `Remove ${name}`,
      busy: 'Removing…',
      failed: 'Couldn’t remove the member.',
      gone: 'That member was already removed.',
    },
  },

  /** Settings → Passkeys (docs/designs/dashboard.md, Settings). */
  passkeys: {
    add: 'Add a passkey',
    max: (n: number) => `A member can have up to ${n} passkeys.`,
    only: 'You can’t remove your only passkey.',
    added: 'Passkey added',
    lastUsed: 'Last used',
    remove: 'Remove',
    removeFor: (when: string) => `Remove the passkey added ${when}`,
    addCancelled: 'Adding the passkey was cancelled. Try again.',
    addFailed: 'Couldn’t add the passkey.',
    list: 'Your passkeys',
    removeDialog: {
      title: 'Remove this passkey?',
      body: 'You can’t sign in with it afterwards.',
      confirm: 'Remove passkey',
      busy: 'Removing…',
      failed: 'Couldn’t remove the passkey.',
      gone: 'That passkey was already removed.',
    },
  },

  settings: {
    title: 'Settings',
    sections: 'Settings sections',
    names: {
      projects: 'Projects',
      members: 'Members',
      alerts: 'Alerts',
      checks: 'Checks',
      feedback: 'Feedback',
      passkeys: 'Passkeys',
      tokens: 'Tokens',
      audit: 'Audit',
      deployment: 'Deployment',
    },
    /** Settings → Projects (docs/designs/dashboard.md, Settings → Projects). */
    projects: {
      table: 'Projects',
      columns: {
        project: 'Project',
        channels: 'Channels',
        feedback: 'Feedback',
        errorReports: 'Error reports',
        actions: 'Actions',
      },
      feedbackFor: (name: string) => `Feedback for ${name}`,
      errorReportsFor: (name: string) => `Error reports for ${name}`,
      actionsFor: (name: string) => `Actions for ${name}`,
      rename: 'Rename…',
      rowLine: (appId: string, channels: string) => `${appId} · ${channels}`,
      gone: 'That project no longer has a release.',
      renameDialog: {
        title: 'Rename project',
        label: 'Name',
        /** The help line, in three parts so the app id can be set in mono. */
        help: ['Shown in the console only. The app id stays ', '.'] as const,
        confirm: 'Save name',
        busy: 'Saving…',
        tooLong: (max: number) => `Use ${max} characters or fewer.`,
        failed: 'Couldn’t save the name.',
        renamed: (name: string) => `Renamed to ${name}.`,
      },
      on: {
        title: (name: string) => `Turn on feedback for ${name}?`,
        body: (days: number) =>
          `App users can send reports, with a screenshot, from inside the app. Reports are kept for ${days} ${days === 1 ? 'day' : 'days'}.`,
        footnote: 'Tell your app users what you collect.',
        link: 'What to tell app users',
        confirm: 'Turn on feedback',
        busy: 'Turning on…',
        failed: 'Couldn’t turn on feedback.',
        toast: (name: string) => `Feedback on for ${name}.`,
      },
      off: {
        title: (name: string) => `Turn off feedback for ${name}?`,
        body: 'New reports are refused. The reports you have stay until they expire.',
        confirm: 'Turn off feedback',
        busy: 'Turning off…',
        failed: 'Couldn’t turn off feedback.',
        toast: (name: string) => `Feedback off for ${name}.`,
      },
    },
    /** The Error reports switch's two confirmations (docs/designs/error-reports.md, Settings). */
    errorReports: {
      on: {
        title: (name: string) => `Turn on error reports for ${name}?`,
        body: 'Devices send where errors were thrown, as numbers, with no messages or user data.',
        confirm: 'Turn on error reports',
        busy: 'Turning on…',
        failed: 'Couldn’t turn on error reports.',
        toast: (name: string) => `Error reports on for ${name}.`,
      },
      off: {
        title: (name: string) => `Turn off error reports for ${name}?`,
        body: 'New errors are not grouped. The groups you have stay until you clear them.',
        confirm: 'Turn off error reports',
        busy: 'Turning off…',
        failed: 'Couldn’t turn off error reports.',
        toast: (name: string) => `Error reports off for ${name}.`,
      },
    },
    /** Settings → Feedback (docs/designs/dashboard.md, Settings → Feedback). */
    feedback: {
      lead: 'Turn feedback on or off for each project in',
      leadLink: 'Projects',
      fields: {
        retention: {
          label: 'Keep reports for',
          unit: 'days',
          help: 'Older reports and their screenshots are deleted once a day.',
        },
        reports: {
          label: 'Reports a day',
          help: 'For the whole deployment. Past this, new reports are refused until the next day (UTC).',
        },
        screenshots: {
          label: 'Screenshots a day',
          unit: 'MB',
          help: 'Past this, reports with a screenshot are refused until the next day (UTC).',
        },
        errors: {
          label: 'New error groups per day',
          help: 'For the whole deployment. Past this, devices add no new groups until the next day (UTC). 0 stops new groups.',
        },
        builds: {
          label: 'New builds a day',
          help: 'Launches record at most this many builds the server has not seen before. Registered builds are never refused.',
        },
        launchRows: {
          label: 'New launch counts a day',
          help: 'Launches of embedded bundles add at most this many new count rows. Existing rows keep counting.',
        },
      },
      error: 'Enter a whole number, 1 or more.',
      errorsError: 'Enter a whole number, 0 to 50,000.',
      buildsError: 'Enter a whole number, 1 to 100,000.',
      launchRowsError: 'Enter a whole number, 1 to 1,000,000.',
      save: 'Save changes',
      saving: 'Saving…',
      saved: 'Feedback settings saved.',
      failed: (reason: string) => `Couldn’t save the feedback settings. ${reason}`,
    },
    deployment: {
      name: 'Name',
      console: 'Console',
      consoleVersion: 'Console version',
      deviceVersion: 'Device Worker version',
      lastCheck: 'Last successful check run',
      skipped: 'Releases not checked',
      skippedLine:
        'Checks cover the newest 100 enabled releases, and a regression check needs a release’s previous release among them. A run that finds too many stats rows to read at once skips the oldest releases too.',
      schema: (n: number) => `schema ${n}`,
      behind: 'Behind the console. Run',
      never: 'Never',
      unreachable: 'Not reachable',
      sameProcess: 'Same process as the console',
      rename: {
        button: 'Rename…',
        title: 'Rename deployment',
        label: 'Name',
        help: 'Shown in the console and in alerts.',
        confirm: 'Save name',
        busy: 'Saving…',
        required: 'Enter a name.',
        tooLong: (max: number) => `Use ${max} characters or fewer.`,
        failed: 'Couldn’t save the name.',
        renamed: (name: string) => `Renamed to ${name}.`,
      },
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
    invite: {
      heading: 'Join this deployment',
      button: 'Create a passkey',
      foot: null,
      sentence: (invitedBy: string, role: 'viewer' | 'releaser' | 'owner') =>
        `${invitedBy} invited you as ${{ viewer: 'a viewer', releaser: 'a releaser', owner: 'an owner' }[role]}.`,
      dead: 'This invite has expired or was already used. Ask an owner for a new one.',
      signedInAs: (name: string) => `You’re signed in as ${name}.`,
      welcome: (role: 'viewer' | 'releaser' | 'owner') =>
        `Joined as ${{ viewer: 'a viewer', releaser: 'a releaser', owner: 'an owner' }[role]}.`,
    },
  },

  commands: { publish: 'torq publish' },

  time: {
    noCount: 'No count yet',
    now: 'now',
    empty: '—',
  },

  /** The copy buttons beside ids in tables: each label is followed by the id's first eight characters. */
  ids: {
    copyRelease: 'Copy release id',
    copyExperiment: 'Copy experiment id',
    copyFramework: 'Copy framework id',
  },

  toast: {
    copied: 'Copied',
    pausedAt: (percent: number) => `Paused at ${percent}%.`,
    raisedTo: (percent: number) => `Raised to ${percent}%.`,
    resolved: (number: number) => `Resolved #${number}.`,
    inviteRevoked: 'Invite revoked.',
    targetAdded: 'Target added.',
    targetDeleted: 'Target deleted.',
    targetUpdated: 'Target updated.',
    unpause: 'Unpause…',
    unpausedAt: (percent: number) => `Unpaused at ${percent}%.`,
    reenabledAt: (percent: number) => `Re-enabled at ${percent}%.`,
    stopped: 'Stopped.',
    rampStarted: 'Ramp started.',
    rampReplaced: (label: string) => `Ramp started. Ended the ramp of ${label}.`,
    rampSaved: 'Ramp saved.',
    rampCancelled: 'Ramp cancelled.',
    rampResumed: 'Ramp resumed.',
    stoppedId: (id: string) => `Stopped ${id}.`,
    rolledBackTo: (id: string) => `Rolled back to ${id}.`,
    rolledBackToStore: 'Rolled back to the store build.',
    tokenRevoked: 'Token revoked.',
    passkeyAdded: 'Passkey added.',
    passkeyRemoved: 'Passkey removed.',
    removedMember: (name: string) => `Removed ${name}.`,
    roleChanged: (name: string, role: string) => `${name} is now ${role}.`,
    experimentStarted: (name: string) => `Started experiment ${name}.`,
    experimentRaised: (percent: number) => `Raised the experiment to ${percent}%.`,
    experimentEndedWinner: (name: string, winner: string) => `Ended ${name}. ${winner} is the winner.`,
    experimentEndedNone: (name: string) => `Ended ${name} with no winner.`,
    experimentRolledBack: (name: string) => `Stopped experiment ${name}.`,
    endedExperiments: (names: string[]) =>
      names.length === 1 ? `Ended experiment ${names[0]}.` : `Ended experiments ${names.join(' and ')}.`,
  },

  /** The inbox (docs/designs/dashboard.md, Screens → Inbox). */
  inbox: {
    title: 'Inbox',
    list: 'Items',
    filter: 'Filter',
    filters: { open: 'Open', mine: 'Mine', alerts: 'Alerts', reports: 'Reports', reminders: 'Reminders' },
    deployment: 'Deployment',
    unassigned: 'Unassigned',
    assignedTo: (name: string) => `Assigned to ${name}`,
    opened: 'Opened ',
    sep: ' · ',
    back: 'Inbox',
    rowAssignee: (name: string) => `Assigned to ${name}`,
    moreTags: (n: number) => `+${n}`,
    acknowledge: 'Acknowledge',
    resolve: 'Resolve',
    reopen: 'Reopen',
    acknowledged: 'Acknowledged',
    more: 'More',
    assign: 'Assign…',
    tag: 'Tag…',
    closeDetail: 'Back to the list',
    detailFor: (n: number) => `Item #${n}`,
    roleTip: 'Releasers and owners can change an item.',
    clearFilters: 'Clear filters',
    capNote: (n: number) => `Showing the newest ${n}.`,
    release: {
      title: 'Release',
      failureRate: 'Failure rate',
      threshold: 'Threshold',
      previous: 'Previous release',
      downloads: 'Downloaded',
      healthy: 'Healthy launches',
      rollout: 'Rollout',
      waiting: 'Waiting',
      hoursLive: 'Live for',
      /** "(4.3–8.5)" after a rate. */
      interval: (text: string) => `(${text})`,
      stat: 'Failure rate',
      belowStat: (interval: string, threshold: string) => `${interval} · threshold ${threshold}`,
    },
    terms: {
      failed: 'Failed launches',
      window: 'Window',
      since: 'Above threshold since',
      opened: 'Opened',
      channel: 'Channel',
      project: 'Project',
      downloaded: 'Downloads',
      healthy: 'Healthy launches',
      live: 'Live for',
      deviceSchema: 'Device Worker',
      consoleSchema: 'Console',
      cause: 'Cause',
      rollout: 'Rollout',
      waiting: 'Waiting for',
      message: 'Message',
      previousRate: 'Previous release',
      step: 'Step',
      launches: 'Launches on this step',
      rate: 'Failure rate',
      threshold: 'Threshold',
      cap: 'Failure cap',
      compared: 'Compared with',
      errorGroup: 'Top group',
      reports: 'Reports',
      endedUpdate: 'Ended the update',
      provider: 'Provider',
    },
    /** `push_credential` items: the push credential of an app was refused (docs/designs/notifications.md, section 5). */
    credential: {
      heading: 'Push credential refused',
      providers: { apns: 'APNs', fcm: 'FCM' } as Record<string, string>,
      sentence: (provider: string, reason: string | null) =>
        `${provider} refused the credential${reason ? ` (${reason})` : ''}. Pushes for this app wait until it is uploaded again.`,
      close: 'Upload the credential to close this.',
    },
    /** `ramp_held` and `ramp_waiting` items (docs/designs/guarded-rollouts.md, section 9). */
    ramp: {
      heldTitle: 'Ramp held',
      waitingTitle: 'Ramp waiting',
      resume: 'Resume or cancel the ramp to close this.',
      stepOf: (step: number, of: number, percent: number) => `${step} of ${of} (${percent}%)`,
      failedOf: (f: number, n: number) => `${f} of ${n}`,
      compared: (label: string, rate: string) => `${label}, ${rate}`,
    },
    window: 'Last 14 days',
    failedOf: (f: number, n: number) => `${f} of ${n}`,
    hours: (h: number) => `${Math.round(h * 10) / 10} hr.`,
    serverKeysCause: {
      no_statement: 'The app has no statement on the server.',
      key_missing: 'The app’s statement names a key the server does not hold.',
    } as Record<string, string>,
    serverKeysFix: 'Run torq keys certify.',
    schema: (n: number | null) => (n === null ? 'No answer yet' : `Schema ${n}`),
    /** What didn't save, per change: "Couldn't resolve #12. <reason>" */
    failed: {
      acknowledge: (n: number, reason: string) => `Couldn’t acknowledge #${n}. ${reason}`,
      resolve: (n: number, reason: string) => `Couldn’t resolve #${n}. ${reason}`,
      reopen: (n: number, reason: string) => `Couldn’t reopen #${n}. ${reason}`,
      assign: (n: number, reason: string) => `Couldn’t assign #${n}. ${reason}`,
      tag: (n: number, reason: string) => `Couldn’t change the tags on #${n}. ${reason}`,
    },
    skeletonList: 'Loading items',
    assignDialog: {
      title: 'Assign',
      label: 'Assign to',
      unassigned: 'Unassigned',
      me: (name: string) => `${name} (you)`,
      confirm: 'Assign',
      /** A releaser can't read the members, so they can only take an item or let it go. */
      line: 'Choose who looks into this.',
    },
    tagDialog: {
      title: 'Tag',
      label: 'Tags',
      help: 'Press Enter or a comma to add a tag. Up to 20 tags, 32 characters each.',
      add: 'Add tag',
      remove: (tag: string) => `Remove ${tag}`,
      confirm: 'Save tags',
      tooLong: 'A tag is at most 32 characters.',
      tooMany: 'An item has at most 20 tags.',
    },
    notFound: { title: 'No such item', line: 'The link may be old, or it may belong to another deployment.' },
  },

  /** The Feedback page and the report detail (docs/designs/dashboard.md, Screens → Feedback and the report detail). */
  feedback: {
    title: 'Feedback',
    list: 'Reports',
    filter: 'Show',
    shows: { open: 'Open', mine: 'Mine', resolved: 'Resolved' },
    back: 'Feedback',
    detailFor: (n: number) => `Report #${n}`,
    off: {
      title: 'Feedback is off',
      /** The line is words, then code, then words: `Torq.sendFeedback()` is set as code. */
      owner: ['Turn it on for a project, then call ', 'Torq.sendFeedback()', ' in the app.'] as const,
      others: 'An owner can turn it on in Settings.',
      open: 'Open project settings',
    },
    none: { title: 'No reports yet', line: 'Reports appear when app users send feedback from the app.' },
    thread: 'Messages',
    appUser: 'App user',
    team: 'Team',
    reply: {
      label: 'Reply',
      help: 'The app user reads this in the app. Nothing is emailed.',
      send: 'Send reply',
      sending: 'Sending…',
      /** Read out by a screen reader once the message has joined the thread: there is no toast. */
      sent: 'Reply sent.',
      /** From this many characters the count shows. */
      countFrom: 3800,
      limit: 4000,
      failed: (reason: string) => `Couldn’t send. ${reason}`,
      viewerTip: 'Releasers and owners can reply.',
    },
    screenshot: {
      open: 'Open screenshot',
      alt: 'The screenshot the app user sent',
      lightbox: 'Screenshot',
      unavailable: 'The screenshot couldn’t be loaded.',
    },
    fields: {
      label: 'Device and install',
      channel: 'Channel',
      binary: 'Binary',
      release: 'Release',
      storeBuild: 'Store build',
      screen: 'Screen',
      device: 'Device',
      locale: 'Locale',
      email: 'Email',
      install: 'Install',
      copyInstall: 'Copy install id',
    },
    menu: { export: 'Export report', erase: 'Erase this install…' },
    erase: {
      title: 'Erase this install?',
      body: (appId: string) =>
        `Deletes every report this install sent to ${appId}, with its messages, tags and screenshots. This can’t be undone.`,
      confirm: 'Erase install',
      busy: 'Erasing…',
      failed: 'Couldn’t erase.',
      toast: (count: number) => `Erased ${count} ${count === 1 ? 'report' : 'reports'}.`,
    },
    exportFailed: (number: number, reason: string) => `Couldn’t export #${number}. ${reason}`,
  },

  /** Announcements (docs/designs/dashboard.md, Screens → Announcements). */
  announcements: {
    title: 'Announcements',
    list: 'Announcements',
    filter: 'Show',
    shows: { current: 'Current', ended: 'Ended' },
    new: 'New announcement…',
    viewerTip: 'Releasers and owners can publish announcements.',
    endViewerTip: 'Releasers and owners can end announcements.',
    columns: {
      announcement: 'Announcement',
      project: 'Project',
      shownOn: 'Shown on',
      fromBinary: 'From binary',
      shows: 'Shows',
      state: 'State',
      actions: 'Actions',
    },
    states: { showing: 'Showing', scheduled: 'Scheduled', ended: 'Ended' },
    everyPlatform: 'Every platform',
    everywhere: 'Everywhere',
    /** The lower-case forms read inside a sentence, and the suffix follows a platform in mono. */
    everyPlatformLower: 'every platform',
    everywhereLower: 'everywhere',
    everyChannelSuffix: ', every channel',
    from: (day: string) => `From ${day}`,
    range: (from: string, to: string) => `${from} to ${to}`,
    empty: { title: 'No announcements' },
    actionsFor: (title: string) => `Actions for ${title}`,
    duplicate: 'Duplicate…',
    end: 'End announcement…',
    loadMore: 'Load more',
    loadingMore: 'Loading…',
    gone: 'That announcement is gone.',
    back: 'Announcements',
    /** The form (`/announcements/new`). */
    form: {
      pageTitle: 'New announcement',
      forbiddenLine: 'Releasers and owners can publish announcements.',
      project: 'Project',
      everyPlatform: 'Every platform',
      everyChannel: 'Every channel',
      urlPlaceholder: 'https://',
      count: (n: number, max: number) => `${n} of ${max}`,
      title: { label: 'Title', error: 'Enter a title.' },
      body: { label: 'Body', error: 'Enter the text to show.' },
      url: { label: 'Link', error: 'Use a link that starts with https://.' },
      platform: { label: 'Platform' },
      channel: { label: 'Channel' },
      minBinary: {
        label: 'From binary version',
        help: 'Older binaries don’t get it. For example 2.3.0 or 2.3.0/41.',
        error: 'Use digits and dots, such as 2.3.0 or 2.3.0/41.',
      },
      starts: { label: 'Starts', help: 'Your local time.' },
      ends: {
        label: 'Ends',
        help: 'Leave empty to show it until you end it.',
        error: 'Choose a time after the start.',
        past: 'Choose a time in the future.',
      },
      /** "3 announcements already show on `ios/production`. Devices get the newest 3, so the oldest stops showing." */
      limit: {
        before: (count: number) => `${count} announcements already show `,
        after: '. Devices get the newest 3, so the oldest stops showing.',
      },
      cancel: 'Cancel',
      publish: 'Publish…',
      loadingFrom: 'Loading the announcement',
    },
    preview: {
      label: 'Preview',
      mode: 'Preview theme',
      light: 'Light',
      dark: 'Dark',
      stage: 'The banner on a stand-in for the app',
      caption: 'The SDK’s default banner. An app can draw its own.',
      title: 'Title',
      body: 'Body',
    },
    publish: {
      title: 'Publish announcement?',
      confirm: 'Publish announcement',
      busy: 'Publishing…',
      failed: 'Couldn’t publish.',
      /** "Apps on ios/production show it after their next launch, from 5 Dec, 14:00 until 6 Dec, 14:00." */
      lead: 'Apps ',
      show: ' show it after their next launch, ',
      until: (from: string, to: string | null) =>
        to === null ? `from ${from} until you end it.` : `from ${from} until ${to}.`,
      older: (version: string) => ` Binaries older than ${version} don’t get it.`,
      footnote: 'Apps built with an older SDK ignore it.',
      toast: 'Announcement published.',
    },
    endDialog: {
      title: 'End announcement?',
      body: (title: string) => `“${title}” stops showing after each app’s next launch.`,
      confirm: 'End announcement',
      busy: 'Ending…',
      failed: 'Couldn’t end.',
      toast: 'Announcement ended.',
    },
    /** `/announcements/:id`. */
    detail: {
      details: 'Details',
      project: 'Project',
      shownOn: 'Shown on',
      fromBinary: 'From binary version',
      starts: 'Starts',
      ends: 'Ends',
      noEnd: 'When you end it',
      link: 'Link',
      body: 'Body',
      publishedBy: 'Published by',
      published: 'Published',
      removedMember: 'A removed member',
    },
  },

  /** The shortcuts overlay (docs/designs/dashboard.md, Shell and navigation → The shortcuts overlay). */
  shortcuts: {
    title: 'Keyboard shortcuts',
    groups: { anywhere: 'Anywhere', list: 'In the inbox list' },
    then: 'then',
    switch: 'Single-key shortcuts',
    foot: 'No shortcut changes a release.',
    rows: {
      anywhere: [
        { text: 'Show this list', keys: ['?'] },
        { text: 'Open the inbox', keys: ['g', 'i'], seq: true },
        { text: 'Open projects', keys: ['g', 'p'], seq: true },
        { text: 'Focus the newest toast', keys: ['Alt', 'T'] },
        { text: 'Undo, while a toast offers it', keys: ['mod', 'Z'] },
        { text: 'Close a dialog or a menu', keys: ['Esc'] },
      ],
      list: [
        { text: 'Move down, move up', keys: ['j', 'k'] },
        { text: 'Open the item', keys: ['Enter'] },
        { text: 'Acknowledge', keys: ['a'] },
        { text: 'Resolve', keys: ['r'] },
      ],
    },
  },

  /** Settings → Checks (docs/designs/dashboard.md, Screens → Settings → Checks). */
  checks: {
    title: 'Checks',
    save: 'Save changes',
    saving: 'Saving…',
    saved: 'Check settings saved.',
    failed: (reason: string) => `Couldn’t save the check settings. ${reason}`,
    names: {
      failure_rate: 'Failure rate',
      regression: 'Regression',
      no_healthy_launches: 'No healthy launches',
      server_outdated: 'Server outdated',
      server_keys: 'Server keys',
      rollout_waiting: 'Rollout waiting',
      new_error_group: 'New error group',
    },
    lines: {
      failure_rate: 'Alerts when the lower bound of a release’s failure rate passes the threshold.',
      regression: 'Alerts when a release fails more often than the release before it.',
      no_healthy_launches: 'Alerts when a release is downloaded but never starts cleanly.',
      server_outdated: 'Alerts when the device Worker is older than the console.',
      server_keys: 'Alerts when the server cannot sign launch answers for an app that needs them.',
      rollout_waiting: 'Reminds you when a healthy rollout hasn’t changed for this long.',
      new_error_group:
        'Sends a report when a release gets a new error group with this many reports. It never pauses a release.',
    },
    dockerLine: 'Not used on Docker: one process serves both.',
    /** A note under a check's line (docs/designs/guarded-rollouts.md, section 9). */
    notes: {
      failure_rate:
        'New ramps start with this threshold and minimum. Ramps check their steps even when this check is off.',
      rollout_waiting: 'Releases on a ramp get a ramp reminder instead, a day after a step’s dwell ends.',
    } as Partial<Record<string, string>>,
    labels: {
      threshold: 'Threshold',
      minLaunches: 'Minimum launches',
      minDownloads: 'Minimum downloads',
      reports: 'Reports',
      after: 'After',
    },
    units: { percent: '%', hours: 'hr.' },
    autoPause: {
      name: 'Auto-pause',
      lines: [
        'Pauses a rollout when its failure-rate alert opens, at most once per alert.',
        'Keeps devices on the update. It only keeps new devices from getting it.',
        'Device counts aren’t signed, so a forged spike can pause a rollout. It can’t move a device off an update.',
      ],
    },
    errors: {
      percent: 'Enter a percentage from 0.1 to 99.9.',
      whole: 'Enter a whole number, 1 or more.',
      sample: 'Enter a whole number, 20 or more.',
      reports: 'Enter a whole number from 1 to 10,000.',
    },
    switchLabel: (name: string) => `${name} check`,
    ownerOnly: 'Owners can change the checks.',
  },

  /** Experiments (docs/designs/experiments.md, Console screens): the channel's row, Start, the Experiment screen. */
  experiment: {
    title: 'Experiment',
    storeBuild: 'the store build',
    /** The channel page's row: "Experiment checkout · Running · 20% · v21 50% / v22 50%". */
    row: (name: string) => `Experiment ${name}`,
    running: 'Running',
    ended: 'Ended',
    winner: 'Winner',
    armOf: (name: string) => `Arm of ${name}`,
    startAction: 'Start experiment…',
    roleTip: 'Releasers and owners can change an experiment.',
    past: 'Past experiments',
    outcome: {
      winner: (arm: string) => `Winner ${arm}`,
      none: 'No winner',
    },
    dates: (from: string, to: string | null) => (to === null ? `From ${from}` : `${from} to ${to}`),
    outside: (name: string) => `Devices outside the experiment run ${name}`,
    percentOf: 'Share of devices in the experiment',
    raise: {
      label: 'Raise…',
      title: 'Raise experiment',
      field: 'Percent',
      help: (current: number) => `Now ${current}%. An experiment only goes up.`,
      range: (current: number) => `Enter a whole number above ${current}, up to 100.`,
      confirm: (percent: number | null) => (percent === null ? 'Raise' : `Raise to ${percent}%`),
      busy: 'Raising…',
      failed: 'Couldn’t raise.',
    },
    end: {
      label: 'End experiment…',
      title: 'End experiment',
      group: 'How to end the experiment',
      winnerOption: (arm: string) => `${arm} wins`,
      none: 'No winner',
      noneLine: 'Stop every arm.',
      winnerLine: 'Keep this arm and stop the others.',
      paused: (arm: string) => `${arm} is paused. Unpause it from its Release page to pick it.`,
      stopped: (arm: string) => `${arm} is stopped, so it can’t win.`,
      winnerSentence: (winner: string, losers: string[], percent: number) =>
        losers.length === 1
          ? `${winner} takes over ${losers[0]}’s devices and stays at ${percent}%. Raise it from its Release page.`
          : `${winner} takes over the devices of ${losers.join(' and ')} and stays at ${percent}%. Raise it from its Release page.`,
      noneSentence: (arms: number, outside: string) =>
        `${arms === 2 ? 'Both arms are' : 'All three arms are'} stopped. Their devices go back to ${outside}.`,
      chooseFirst: 'Choose how to end it first.',
      confirmWinner: (arm: string) => `End with ${arm} as winner`,
      confirmNone: 'End with no winner',
      busy: 'Ending…',
      failed: 'Couldn’t end the experiment.',
    },
    start: {
      title: 'Start experiment',
      intro: 'Pick two or three stopped releases that no device has run. Devices get one of them for good.',
      armsGroup: 'Arms',
      weight: (arm: string) => `Weight of ${arm}`,
      weightUnit: '%',
      weightsWhole: 'Weights are whole numbers from 1.',
      weightsSum: (sum: number) => `Weights add up to ${sum}. They must add up to 100.`,
      weightsOk: 'Weights add up to 100.',
      percent: 'Percent of devices',
      percentHelp: 'The share of devices that take part. The rest keep what they run.',
      percentRange: 'Enter a whole number from 1 to 100.',
      name: 'Name',
      nameHelp: 'Letters a to z, digits and hyphens, up to 40.',
      nameRule: 'Use 1 to 40 characters: a to z, 0 to 9 and hyphens, starting with a letter or digit.',
      confirm: 'Start experiment',
      busy: 'Starting…',
      chooseFirst: 'Pick two or three arms first.',
      failed: 'Couldn’t start.',
      none: { title: 'No release to start with', line: 'Publish arms stopped, then come back:' },
      noneCommand: 'torq publish --stopped',
      startedTitle: 'Experiment started',
      startedLine: (name: string) => `Experiment ${name} is running.`,
      done: 'Done',
    },
    panel: {
      launches: 'Launches',
      failureRate: 'Failure rate',
      jsErrors: 'JavaScript errors per 1,000 active device-days',
      notMarked: 'Not marked healthy',
      arms: 'Arms',
      weightOf: (percent: number) => `${percent}% of the experiment`,
      paused: 'Paused',
      stopped: 'Stopped',
    },
    verdict: {
      higher: (a: string, b: string, points: number, tiny: boolean) =>
        `${a} fails more often than ${b}: ${tiny ? 'less than 0.1' : points.toFixed(1)} points higher.`,
      lower: (a: string, b: string, points: number, tiny: boolean) =>
        `${a} fails less often than ${b}: ${tiny ? 'less than 0.1' : points.toFixed(1)} points lower.`,
      same: (a: string, b: string) => `No clear difference between ${a} and ${b}.`,
      tooFew: (name: string, n: number, min: number) => `Too few launches on ${name} to compare (${n} of ${min}).`,
    },
    split: {
      paused: (arm: string) => `Split check not run: ${arm} is paused.`,
      stopped: (arm: string) => `Split check not run: ${arm} is stopped.`,
      tooFew: 'Split check not run: too few downloads yet.',
      uneven: (arm: string, share: number, weight: number) =>
        `The split looks uneven: ${arm} has ${share}% of downloads for a ${weight}% weight. A store build first seen during the experiment can cause this.`,
    },
    window: (from: string, to: string) => `${from} to ${to} (UTC)`,
    windowCapped: 'This experiment ran longer than 90 days. The numbers cover its last 90.',
    outcomeLine: {
      winner: (arm: string) => `Ended with ${arm} as the winner.`,
      none: 'Ended with no winner.',
    },
    charts: { title: 'Activity', downloads: 'Downloads', launches: 'Launches', failureRate: 'Failure rate' },
  },

  /** The Ramp panel and its dialogs (docs/designs/guarded-rollouts.md, section 9). */
  ramp: {
    title: 'Ramp',
    stepOf: (step: number, of: number) => `Step ${step} of ${of}`,
    trackLabel: 'Ramp steps',
    stepState: { passed: 'passed', current: 'current step', next: 'not reached yet' },
    asOf: (time: string) => `as of the ${time} check`,
    gatesLabel: 'Gates',
    gates: {
      failure_cap: 'Failure cap',
      failure_rate: 'Failure rate',
      regression: 'Regression',
      dwell: 'Dwell',
      sample: 'Launches',
      rate_high: 'Point rate',
    },
    gateMark: { passed: 'Passed', waiting: 'Waiting', failed: 'Failed' },
    /** The gate's numbers, one line each. */
    numbers: {
      none: 'Not checked yet',
      cap: (failed: number, now: number, atDwell: number) =>
        `${formatInt(failed)} failed, up to ${formatInt(now)} now and ${formatInt(atDwell)} when the dwell ends`,
      rate: (lower: string, threshold: string) => `At least ${lower}, limit ${threshold}`,
      rateWaiting: (n: number, minSample: number) =>
        `Not judged until ${formatInt(minSample)} launches (${formatInt(n)} so far)`,
      regression: (rate: string, other: string, label: string) => `${rate} against ${other} on ${label}`,
      regressionNone: 'No earlier release to compare with',
      regressionTooFew: (label: string) => `${label} has too few launches to compare`,
      dwell: (elapsed: string, dwell: string) => `${elapsed} of ${dwell}`,
      sample: (n: number, minSample: number) => `${formatInt(n)} of ${formatInt(minSample)} launches`,
      point: (rate: string, threshold: string) => `${rate} against ${threshold}`,
      pointNone: 'No launches yet',
    },
    next: (percent: number, devices: number | null) =>
      devices === null
        ? `Next: ${percent}%.`
        : `Next: ${percent}%, up to about ${formatInt(devices)} more ${devices === 1 ? 'device' : 'devices'}.`,
    pendingEnd: 'The ramp ends at the next check.',
    finished: (percent: number, when: string) => `Ramp finished at ${percent}% on ${when}`,
    cancelled: (name: string | null, when: string) => `Ramp cancelled${name ? ` by ${name}` : ''} on ${when}`,
    cancelledByUnpause: (release: string, name: string | null) =>
      `Ramp cancelled: ${release} was unpaused${name ? ` by ${name}` : ''}`,
    stopped: (release: string, name: string | null) => `Ramp ended: ${release} was stopped${name ? ` by ${name}` : ''}`,
    replaced: (when: string) => `Ramp replaced by another ramp for the same framework id on ${when}`,
    superseded: (when: string) => `Ramp ended: a newer release reached 100% on ${when}`,
    hours: (minutes: number) => (minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`),
    elapsed: (minutes: number) => {
      if (minutes < 60) return `${minutes} min`
      const h = Math.floor(minutes / 60)
      const m = minutes % 60
      return m === 0 ? `${h} h` : `${h} h ${m} min`
    },

    setup: {
      title: 'Set up ramp',
      editTitle: 'Edit ramp',
      steps: 'Steps',
      stepsHelp: 'Whole percents that rise, such as 1, 5, 25, 100.',
      stepsPresets: 'Plans',
      dwell: 'Dwell',
      dwellHelp: 'The least time a step lasts before it may move on.',
      dwellPresets: 'Dwell presets',
      dwellPreset: (hours: number) => `${hours} h`,
      dwellCustom: 'Custom hours',
      advanced: 'Advanced',
      minLaunches: 'Minimum launches',
      minHelp: (n: number) => `Default ${formatInt(n)}, from Settings → Checks.`,
      minHelpUnknown: 'Leave it empty to use the failure-rate check’s minimum.',
      capsTitle: 'Failure cap at the end of each dwell',
      cap: (percent: number, cap: number) => `${percent}%: ${formatInt(cap)}`,
      capsFrom: (devices: number) => `From about ${formatInt(devices)} active devices on this build.`,
      capsNoDevices: 'No active devices counted on this build yet.',
      warnNoDevices: (percent: number) =>
        `Step ${percent}% adds no devices: the release is already at ${percent}% or above.`,
      warnWait: (percent: number, expected: number, within: string, minSample: number) =>
        `Step ${percent}% may wait: about ${formatInt(expected)} ${expected === 1 ? 'launch' : 'launches'} expected within ${within}, it needs ${formatInt(minSample)}.`,
      warnLate: (percents: number[]) =>
        percents.length === 1
          ? `Step ${percents[0]}% expects fewer than 5 launches within its dwell, so the failure cap can’t act before it may move on.`
          : `Steps ${percents.slice(0, -1).join('%, ')}% and ${percents.at(-1)}% expect fewer than 5 launches within their dwell, so the failure cap can’t act before they may move on.`,
      goesTo: (release: string, percent: number) => `${release} goes to ${percent}% now.`,
      staysAt: (release: string, percent: number, step: number) => `${release} stays at ${percent}%, step ${step}.`,
      replacing: (other: string, percent: number) =>
        `${other} is on a ramp for this framework id. Starting this one ends it; ${other} stays at ${percent}%.`,
      start: 'Start ramp',
      save: 'Save ramp',
      replace: 'Replace ramp',
      busyStart: 'Starting…',
      busySave: 'Saving…',
      failedStart: 'Couldn’t start the ramp.',
      failedSave: 'Couldn’t save the ramp.',
      lastStep: (percent: number) => `The last step must be above the current ${percent}%.`,
      minSample: 'Minimum launches must be a whole number from 20 to 1,000,000.',
      dwellHours: 'The dwell must be whole hours, from 1 to 168.',
    },
    cancel: {
      title: 'Cancel ramp?',
      line: (release: string, percent: number) =>
        `${release} stays at ${percent}% and keeps its state. Nothing else changes.`,
      confirm: 'Cancel ramp',
      keep: 'Keep ramp',
      busy: 'Cancelling…',
      failed: 'Couldn’t cancel the ramp.',
    },
    resume: {
      title: (percent: number) => `Resume ramp at ${percent}%?`,
      line: (input: {
        paused: boolean
        release: string
        percent: number
        dwell: string
        launches: number
        next: number | null
      }) =>
        `${input.paused ? `Unpauses ${input.release} at ${input.percent}% and starts` : 'Starts'} this step again: at least ${input.dwell} and ${formatInt(input.launches)} launches before ${input.next === null ? 'the ramp finishes' : `${input.next}%`}.`,
      confirm: 'Resume ramp',
      busy: 'Resuming…',
      failed: 'Couldn’t resume the ramp.',
    },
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
      'ramp-setup': 'Set up ramp…',
      'ramp-edit': 'Edit ramp…',
      'ramp-cancel': 'Cancel ramp…',
      'ramp-resume': 'Resume ramp…',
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
      'ramp-setup': 'Releasers and owners can set up a ramp.',
      'ramp-edit': 'Releasers and owners can edit a ramp.',
      'ramp-cancel': 'Releasers and owners can cancel a ramp.',
      'ramp-resume': 'Releasers and owners can resume a ramp.',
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

    /** The ramp notes in the other release dialogs (docs/designs/guarded-rollouts.md, section 9). */
    ramp: {
      raiseActive: (release: string) =>
        `${release} is on a ramp. Raising by hand moves the ramp to the step at or below the new percent, and that step starts again.`,
      raiseHeld: 'The ramp stays held.',
      unpauseHeld: (release: string, percent: number) =>
        `Unpausing ends the ramp at the next check; ${release} stays at ${percent}% and nothing raises it. To let the ramp move on, resume it instead.`,
      pause: 'The ramp waits while the release is paused.',
      ends: (release: string) => `This ends ${release}’s ramp at the next check.`,
      endsMany: (releases: string[]) =>
        `This ends the ramp of ${releases.slice(0, -1).join(', ')}${releases.length > 1 ? ' and ' : ''}${releases.at(-1)} at the next check.`,
      unpauseHint: 'This ends the ramp.',
    },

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
      /** The first option while the newest release is an arm of a running experiment. */
      stopExperiment: (name: string, arms: string) => `Stop experiment ${name} (${arms})`,
      stopExperimentLine: (arms: string, name: string, outside: string) =>
        `Stops ${arms} and ends experiment ${name}. Their devices go back to ${outside}.`,
      confirmStopExperiment: (name: string) => `Stop experiment ${name}`,
      /** The other options: the experiments they end. */
      endsExperiments: (names: string[]) =>
        `Also ends experiment${names.length === 1 ? '' : 's'} ${names.join(' and ')}.`,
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
