// The live page's words, as in the design's mock-ups. Short and plain.
import type { DroppedInput, EndedBy, RefusedInput, Session, Settings } from '../../../torq-cli/src/sim/host/protocol'
import type { SimResultName } from '../../../torq-cli/src/sim/types'

export const HEADLINES: Record<SimResultName, string> = {
  healthy: 'Healthy',
  rolled_back: 'Rolled back',
  refused: 'Refused',
  broken_before_update: 'The app was broken before the update',
  needs_store_build: 'Needs a store build',
  inconclusive: 'No answer',
}

/** The titles of a check's screenshots, which are also their marks on the tape (sim/report/data.ts). */
export const SHOTS: Record<string, string> = {
  baseline: 'As built',
  'after-update': 'With the update',
  'rolled-back': 'After going back',
  hung: 'Hung',
  'not-in-front': 'What was in front',
  dark: 'Dark mode',
  'large-text': 'Large text',
  landscape: 'Landscape',
  offline: 'Offline',
}

/** What the phone's header has room for. */
export const SHORT: Partial<Record<SimResultName, string>> = {
  broken_before_update: 'Broken before',
  needs_store_build: 'Needs a build',
}

/** How a session ended, in the words of its report (sim/report/html.ts). */
const ENDINGS: Record<EndedBy, string> = {
  finished: 'The check finished',
  stopped: 'Stopped',
  idle: 'Ended because nobody used it',
  too_long: 'Ended at its limit',
  revoked: 'Ended because its token was revoked',
  failed: 'Failed',
  replaced: 'Ended to make room for a newer session',
  not_started: 'The sim did not start',
  slot_died: 'The sim stopped answering',
  gate_restarted: 'Ended because the host restarted',
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

const date = (iso: string): string =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })

const OUTCOME: Record<SimResultName, string> = {
  healthy: ', and the update was healthy',
  rolled_back: ', and the update was rolled back',
  refused: ', and the app refused the update',
  broken_before_update: ', and the app was broken before the update',
  needs_store_build: ', and the update needs a store build',
  inconclusive: ', and the check had no answer',
}

export const copy = {
  liveSim: 'Live sim',
  where: (session: Session) => `${session.slot} on ${session.host}`,
  watching: (n: number) => `${n === 1 ? '1 person' : `${n} people`} watching`,
  share: 'Share a link to watch',
  shareShort: 'Share a link',
  shared: 'Link copied',
  sharedSay: 'Link copied. It works until this session ends.',
  copyByHand: 'Copy this link',
  done: 'Done',
  stopSim: 'Stop the sim',
  stop: 'Stop',
  stoppingSim: 'Stopping in 5 seconds',
  undo: 'Undo',
  undoStop: 'Undo stop',
  keyboard: 'Keyboard',
  escape: 'Press Escape to leave the sim',
  update: 'Update',
  details: 'Update and log',

  title: {
    connecting: 'Opening the sim',
    starting: 'The sim is starting',
    checking: 'Checking the update',
    nobody: 'Nobody is driving',
    agent: 'The agent is driving',
    you: 'You are driving',
    other: 'Someone else is driving',
    stopping: 'Stopping the agent',
    lost: 'Connection lost',
  },
  say: {
    startingCheck: 'Android takes about half a minute. The check begins by itself.',
    startingOpen: 'Android takes about half a minute. The app opens by itself.',
    checking: 'Nobody can touch the sim until the update has a result.',
    nobody: 'Take over to use the sim.',
    you: 'The agent waits until you hand back. Closing this page hands back too.',
    stopping: 'Its last action is being ended. Then the sim is yours.',
    other: 'You can take over when they hand back.',
    watcher: 'You have a link to watch. It works until this session ends.',
    lost: 'Trying again. The session goes on, and the recording misses nothing.',
    back: 'The app is back on the code it came with.',
    idle: 'You did nothing for 2 minutes, so the sim is free again.',
  },
  take: 'Take over',
  give: 'Hand back',
  tryNow: 'Try now',
  shot: 'Save a screenshot',
  buttons: 'Buttons',
  back: 'Back',
  home: 'Home',
  rotate: 'Rotate',
  settings: {
    night: { label: 'Colours', values: { off: 'Light', on: 'Dark' } },
    text: { label: 'Text', values: { default: 'Default', large: 'Large', largest: 'Largest' } },
    network: { label: 'Network', values: { normal: 'Normal', offline: 'Offline' } },
  } satisfies { [N in Exclude<keyof Settings, 'rotate'>]: { label: string; values: Record<Settings[N], string> } },

  screen: 'The app on the sim',
  screenDriving: 'The app on the sim. Keys go to it. Press Escape to leave.',
  lockedCheck: 'Locked during the check',
  startingAndroid: 'Starting Android',
  lastPicture: (seconds: number) => `Last picture, ${count(seconds, 'second')} ago`,
  noPicture: 'No picture yet',
  onePicture: 'This browser shows one picture a second',

  noResult: 'No result yet',
  noCheck: 'No check in this session',
  noCheckSay: 'This sim was opened to use the app as it was built.',
  waiting: 'The update is signed and waiting on this host.',
  installing: 'Torq is installing the app and publishing the update.',
  opened: (seconds: number) =>
    `Torq opened the app on the update ${count(seconds, 'second')} ago. An update that throws or dies in its first 5 seconds is rolled back.`,
  healthySay: 'The update ran on this build and passed its health window.',
  facts: {
    running: 'Running',
    update: 'Update',
    failed: 'Failed',
    commit: 'Commit',
    build: 'Build',
    healthy: 'Healthy',
    check: 'Check',
    builtIn: 'The code in the build',
    dirty: 'with changes not committed',
    android: (version: string) => `Android ${version}`,
    afterOpening: (seconds: string) => `${seconds} s after opening`,
    took: (seconds: number) => `took ${seconds} s`,
  },

  log: 'Log',
  find: 'Find',
  findLabel: 'Find in the log',
  logEmpty: 'The app’s own lines appear here.',
  noMatch: (text: string) => `No line has “${text}”.`,

  recording: 'Recording',
  noVideo: 'No video yet',
  live: 'Live',
  endsIn: (minutes: number) => `Ends in ${count(minutes, 'minute')}`,
  tape: 'Recording',
  healthWindow: '5-second health window',
  lanes: 'Who was driving',
  tapAgent: (what: string, time: string) => `The agent: ${what} at ${time}`,
  tapPerson: (what: string, time: string) => `A person: ${what} at ${time}`,

  refused: {
    not_open: 'The sim is not open yet.',
    not_driving: 'Take over first.',
    stopping: 'The agent is still being stopped.',
    someone_drives: 'Someone else is driving.',
    too_much: 'That was too much at once. The sim got only the first part.',
    lost: 'The sim did not get what you typed last. Type it again.',
  } satisfies Record<RefusedInput | DroppedInput, string>,
  failed: 'The host did not answer. Try again.',

  ended: {
    title: 'This session has ended',
    ran: (session: Session) => {
      const minutes = Math.max(
        1,
        Math.round((Date.parse(session.endedAt ?? '') - Date.parse(session.createdAt)) / 60000),
      )
      const outcome = session.result === null ? '' : OUTCOME[session.result.result]
      const how = session.endedBy === null ? '' : ` ${ENDINGS[session.endedBy]}.`
      const why = session.endedBy === 'failed' && session.message !== null ? ` ${session.message}` : ''
      return `It ran for ${count(minutes, 'minute')}${outcome}.${how}${why}`
    },
    /** What is said of the report. Nothing for a session that has none. */
    then: (session: Session, controlling: boolean) => {
      if (session.report === false) return ''
      if (!controlling) return ' Ask the person who sent the link for the report.'
      return ` The report is kept until ${date(session.evidenceUntil)}.`
    },
    report: 'Open the report',
  },
  linkEnded: {
    title: 'This link has ended',
    text: 'Links work until the session ends. Ask the person who sent it for the report.',
  },
  full: {
    title: '10 people are watching already',
    text: 'There is room again when one of them leaves.',
    tabs: 'This page is open too many times',
    tabsText: 'Close the other tabs, then try again.',
    action: 'Try again',
  },
  old: { title: 'Load the page again', text: 'The host has a newer version of this page.', action: 'Load again' },
}
