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
  },

  /** The one screen the console has until its first views ship. */
  shell: {
    title: 'The console is being set up',
    line: 'Its screens arrive in the next releases. Until then, use the torq command.',
  },

  projects: { title: 'Projects' },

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
  },
} as const
