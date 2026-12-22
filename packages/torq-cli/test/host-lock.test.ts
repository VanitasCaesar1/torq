// The lock on a tunnel's record (src/sim/host/lock.ts).
import { beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withLock, type LockDeps } from '../src/sim/host/lock'

let folder: string
let file: string
/** pid to start time: the processes that run. */
let table: Map<number, string>
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'torq-lock-'))
  file = join(folder, 'vps.lock')
  table = new Map()
})

const as = (pid: number, start = `start-${pid}`): LockDeps => {
  table.set(pid, start)
  return {
    pid,
    processStart: async (of) => {
      await Bun.sleep(Math.random() * 2)
      return table.get(of) ?? null
    },
    sleep: () => Bun.sleep(1),
  }
}

test('one at a time, also when all see the same holder that was killed', async () => {
  // The pid is another process's by now.
  writeFileSync(file, JSON.stringify({ pid: 99, start: 'before' }))
  table.set(99, 'someone else')
  // Whoever was taking that lock away was killed too.
  writeFileSync(`${file}.gone`, JSON.stringify({ pid: 98, start: 'before' }))
  let inside = 0
  let most = 0
  let ran = 0
  await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      withLock(file, as(100 + index), async () => {
        most = Math.max(most, ++inside)
        await Bun.sleep(1)
        inside--
        ran++
      }),
    ),
  )
  expect([most, ran]).toEqual([1, 12])
  expect(readdirSync(folder)).toEqual([])
})

test('is given back after an error', async () => {
  await expect(withLock(file, as(1000), () => Promise.reject(new Error('no')))).rejects.toThrow('no')
  expect(await withLock(file, as(1001), async () => 'yes')).toBe('yes')
})

test('does not wait for good for a process that stays, and leaves it the lock', async () => {
  table.set(99, 'here')
  writeFileSync(file, JSON.stringify({ pid: 99, start: 'here' }))
  await expect(withLock(file, as(1000), async () => 'never')).rejects.toThrow('another torq command is busy')
  expect(readdirSync(folder)).toEqual(['vps.lock'])
})
