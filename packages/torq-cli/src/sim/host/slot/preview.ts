// What Android shows of a paste. When the clipboard is set it shows it in a corner of the screen for some seconds, over
// the app, when an app reads it a line that says so, and the keyboard offers the text above its keys. On a phone that is
// about what its owner did. Here it would put what a person pasted, a password even, into the recording and the
// screenshots.
//
// Android has a mark for a clipboard that nobody is to see, for a sim that mirrors another one, but scrcpy does not set
// it. So the programs that draw these may not read the clipboard while a paste goes, and Android then does not tell them
// of one. Only that long: what the app under test copies by itself is shown as on a phone. The keyboard does not get the
// right back, because it looks at the clipboard again whenever it comes up.
import type { Timers } from './input'

const HIDE = [
  'cmd appops set com.android.systemui READ_CLIPBOARD ignore',
  'settings put secure clipboard_show_access_notifications 0',
  'ime=$(settings get secure default_input_method)',
  'cmd appops set "${ime%%/*}" READ_CLIPBOARD ignore',
].join(' && ')
// Not `default`: Android tells only a program that has the mode `allow` of a new clipboard, and that is where it was.
const SHOW = [
  'cmd appops set com.android.systemui READ_CLIPBOARD allow',
  'settings delete secure clipboard_show_access_notifications',
].join('; ')
/** After the last paste, so that one letter after another does not switch it each time. */
const SHOW_AFTER_MS = 3000

export class PastePreview {
  hidden = false
  private queue = Promise.resolve()
  private stopTimer: () => void = () => undefined

  constructor(
    /** Runs a command on the sim, and says whether it worked. */
    private readonly run: (command: string) => Promise<boolean>,
    private readonly timers: Timers,
    private readonly log: (line: string) => void,
  ) {}

  /** Resolves when a paste can go. A command that fails holds none up: the text matters more. */
  hide(): Promise<void> {
    this.stopTimer()
    return this.next(async () => {
      if (this.hidden) return
      if (!(await this.run(HIDE))) this.log('Android may show what is pasted: the sim did not take the command')
      this.hidden = true
    })
  }

  /** Nothing is pasted any more. */
  rest(): void {
    this.stopTimer()
    if (!this.hidden) return
    this.stopTimer = this.timers.after(SHOW_AFTER_MS, () => {
      this.hidden = false
      void this.next(async () => void (await this.run(SHOW)))
    })
  }

  private next(work: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(work).catch(() => undefined)
    return this.queue
  }
}
