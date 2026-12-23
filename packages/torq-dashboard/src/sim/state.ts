// Everything the page knows, from the messages of the live connection alone: one reducer. The picture never passes
// through here.
import type {
  ControlState,
  DroppedInput,
  LiveMessage,
  Mark,
  RefusedInput,
  Session,
  Settings,
} from '../../../torq-cli/src/sim/host/protocol'
import type { CLOSE as CLOSE_CODES } from '../../../torq-cli/src/sim/host/protocol'

export const CLOSE = {
  viewEnded: 4401,
  noSession: 4404,
  tooMany: 4408,
  oldPage: 4409,
} as const satisfies typeof CLOSE_CODES

/** The lines of the log the page keeps. */
export const LOG_LINES = 500

export interface State {
  /** `gone` pages do not connect again by themselves. */
  link: 'connecting' | 'live' | 'lost' | 'link-ended' | 'full' | 'tabs' | 'old'
  session: Session | null
  may: 'watch' | 'control'
  control: ControlState
  /** This page was the last person to drive. */
  drove: boolean
  settings: Settings
  marks: Mark[]
  shots: string[]
  log: string[] | null
  /** The gate's clock minus this one's. */
  skew: number
  /** When the connection was lost, on this clock. */
  lostAt: number | null
  refused: { why: RefusedInput | DroppedInput; at: number } | null
}

export const START: State = {
  link: 'connecting',
  session: null,
  may: 'watch',
  control: { by: 'nobody', you: false, stopping: false },
  drove: false,
  settings: { night: 'off', text: 'default', rotate: 'portrait', network: 'normal' },
  marks: [],
  shots: [],
  log: null,
  skew: 0,
  lostAt: null,
  refused: null,
}

export type Action =
  | { type: 'message'; message: LiveMessage; at: number }
  | { type: 'closed'; code: number; reason: string; at: number }
  | { type: 'retry' }
  | { type: 'link-ended' }
  | { type: 'full' }
  | { type: 'refused'; why: RefusedInput | null; at: number }

const droveNow = (state: State, control: ControlState): boolean =>
  control.you || (control.by !== 'person' && state.drove)

function received(state: State, message: LiveMessage, at: number): State {
  switch (message.t) {
    case 'hello':
      return {
        ...state,
        link: 'live',
        session: message.session,
        may: message.you.may,
        control: message.control,
        drove: droveNow(state, message.control),
        settings: message.settings,
        marks: message.marks,
        shots: message.shots,
        log: message.log === null ? null : message.log.slice(-LOG_LINES),
        skew: message.now - at,
        lostAt: null,
      }
    case 'session':
      return { ...state, session: message.session }
    case 'control': {
      const { by, you, stopping } = message
      return { ...state, control: { by, you, stopping }, drove: droveNow(state, message) }
    }
    case 'setting':
      return { ...state, settings: { ...state.settings, [message.name]: message.value } }
    case 'mark': {
      // A mark that `hello` had already is not told twice.
      if (message.mark.n <= (state.marks.at(-1)?.n ?? 0)) return state
      return { ...state, marks: [...state.marks, message.mark] }
    }
    case 'log':
      return state.log === null ? state : { ...state, log: [...state.log, ...message.lines].slice(-LOG_LINES) }
    case 'refused':
      return { ...state, refused: { why: message.why, at } }
    default:
      return state
  }
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'message':
      return received(state, action.message, action.at)
    case 'closed': {
      // An ended session stays ended, whatever happens to the connection.
      if (state.session?.state === 'ended') return state
      if (action.code === CLOSE.viewEnded || action.code === CLOSE.noSession) return { ...state, link: 'link-ended' }
      if (action.code === CLOSE.oldPage) return { ...state, link: 'old' }
      if (action.code === CLOSE.tooMany) return { ...state, link: action.reason.includes('browser') ? 'tabs' : 'full' }
      return { ...state, link: 'lost', lostAt: state.lostAt ?? action.at }
    }
    case 'retry':
      return { ...state, link: state.lostAt === null ? 'connecting' : 'lost' }
    case 'link-ended':
      return { ...state, link: 'link-ended' }
    case 'full':
      return { ...state, link: 'full' }
    case 'refused':
      return { ...state, refused: action.why === null ? null : { why: action.why, at: action.at } }
  }
}

// ---- what follows from it -------------------------------------------------------------------------------------------

export type Phase = 'connecting' | 'starting' | 'checking' | 'nobody' | 'agent' | 'you' | 'other' | 'stopping' | 'lost'

export function phaseOf({ link, session, control }: State): Phase {
  if (link === 'lost') return 'lost'
  if (session === null) return 'connecting'
  if (session.state === 'starting' || session.state === 'checking') return session.state
  if (control.by !== 'person') return control.by
  if (!control.you) return 'other'
  return control.stopping ? 'stopping' : 'you'
}

/** Whether what the person does reaches the sim now. */
export const drives = (state: State): boolean => state.link === 'live' && phaseOf(state) === 'you'
