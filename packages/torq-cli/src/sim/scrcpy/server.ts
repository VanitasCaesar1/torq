// Starts scrcpy's server on a sim and reads its video. The server file is scrcpy's own release build, shipped with Torq
// and checked by its SHA-256. It needs no root and installs nothing: one file in /data/local/tmp, run by the adb shell.
import { randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { sha256Hex } from 'torq-protocol'
import { CliError } from '../../errors'
import type { AdbProgram } from '../adb'
import { StreamReader, type StreamItem } from './packets'

export const SCRCPY_VERSION = '5.1'
export const SCRCPY_SHA256 = '7adb82c9634e015df3b34d7eef44a2a0fde4cd2a5d302a886e438e47f15c1739'
const REMOTE = '/data/local/tmp/torq-scrcpy-server.jar'

export interface VideoOptions {
  serial: string
  adb: AdbProgram
  /** The server file on this machine. */
  jar: string
  maxFps: number
  maxSize: number
  bitRate: number
  /** How long to wait for the server's first byte. A sim that freezes takes the connection and never answers. */
  answerMs?: number
  onItem: (item: StreamItem) => void
  /** Called once when the stream ends by itself or breaks. Not called by `stop`. */
  onEnd: (error: Error | null) => void
}

export interface Video {
  stop(): Promise<void>
}

/** The server's arguments. No sound, no input: it only sends pictures. */
export const serverCommand = (scid: string, options: Pick<VideoOptions, 'maxFps' | 'maxSize' | 'bitRate'>): string =>
  [
    `CLASSPATH=${REMOTE}`,
    'app_process / com.genymobile.scrcpy.Server',
    SCRCPY_VERSION,
    `scid=${scid}`,
    'log_level=warn',
    'tunnel_forward=true',
    'audio=false',
    'control=false',
    'send_device_meta=false',
    'video_codec=h264',
    `max_size=${options.maxSize}`,
    `max_fps=${options.maxFps}`,
    `video_bit_rate=${options.bitRate}`,
    // A picture that stands alone every 2 seconds: a player can start there, and a killed run loses no more than that.
    'video_codec_options=i-frame-interval=2',
  ].join(' ')

const START_MS = 20_000
const RETRY_MS = 250
const ANSWER_MS = 5_000
const TIMEOUT_MS = 30_000

export async function startVideo(options: VideoOptions): Promise<Video> {
  const { serial, adb: program } = options
  const bytes = new Uint8Array(await readFile(options.jar))
  if ((await sha256Hex(bytes)) !== SCRCPY_SHA256)
    throw new CliError(`${options.jar} is not the screen recorder that came with this torq-cli. Install torq-cli again`)
  const adb = async (args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await program.run(['-s', serial, ...args], TIMEOUT_MS)
    if (code !== 0) throw new CliError(`the screen recorder did not start: adb ${args[0]}: ${stderr.trim()}`)
    return new TextDecoder().decode(stdout).trim()
  }
  await adb(['push', options.jar, REMOTE])
  const scid = randomInt(1, 0x7fffffff).toString(16).padStart(8, '0')
  const port = Number(await adb(['forward', 'tcp:0', `localabstract:scrcpy_${scid}`]))
  const server = program.background(['-s', serial, 'shell', serverCommand(scid, options)])
  let stopped = false
  let socket: Socket | null = null
  const stop = async (): Promise<void> => {
    stopped = true
    socket?.destroy()
    server.kill()
    await program.run(['-s', serial, 'forward', '--remove', `tcp:${port}`], TIMEOUT_MS).catch(() => undefined)
  }
  let gone = false
  void server.exited.then(() => (gone = true))
  try {
    const until = Date.now() + START_MS
    while (socket === null) {
      if (gone) throw new CliError('the screen recorder did not start: its process ended')
      if (Date.now() >= until) throw new CliError('the screen recorder did not start in time')
      socket = await open(port, options.answerMs ?? ANSWER_MS)
      if (socket === null) await Bun.sleep(RETRY_MS)
    }
  } catch (error) {
    await stop()
    throw error
  }
  const reader = new StreamReader()
  let ended = false
  const end = (error: Error | null): void => {
    if (ended || stopped) return
    ended = true
    socket?.destroy()
    options.onEnd(error)
  }
  socket.on('data', (chunk: Buffer) => {
    try {
      for (const item of reader.feed(chunk)) options.onItem(item)
    } catch (error) {
      end(error instanceof Error ? error : new Error(String(error)))
    }
  })
  socket.on('error', (error) => end(error))
  socket.on('close', () => end(null))
  socket.resume()
  return { stop }
}

/**
 * A connection the server answered, or null. `adb forward` takes a connection also while nothing listens on the sim and
 * then closes it, so only the server's first byte, which it sends for this, proves that it is there.
 */
function open(port: number, answerMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' })
    const fail = (): void => {
      clearTimeout(late)
      socket.destroy()
      resolve(null)
    }
    const late = setTimeout(fail, answerMs)
    socket.once('error', fail)
    socket.once('close', fail)
    socket.once('data', (first: Buffer) => {
      clearTimeout(late)
      socket.pause()
      socket.off('error', fail)
      socket.off('close', fail)
      socket.unshift(first)
      resolve(socket)
    })
  })
}
