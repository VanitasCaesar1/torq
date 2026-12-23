import { expect, test } from 'bun:test'
import { defaultContext } from '../src/context'

test('a prompt without a terminal says what its caller says to do instead', async () => {
  const before = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY')
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true })
  try {
    await expect(defaultContext().readSecret('Token: ', 'Set IT instead')).rejects.toThrow(
      'standard input is not a terminal. Set IT instead',
    )
  } finally {
    if (before === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY
    else Object.defineProperty(process.stdin, 'isTTY', before)
  }
})
