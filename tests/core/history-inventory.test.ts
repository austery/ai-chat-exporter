import { expect, it } from 'vitest'
import { updateRecentInventory } from '../../src/core/recent-chatgpt'

it('retains the oldest outstanding activity on overflow and removes only completed versions', () => {
  const previous = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [String(i), 1001 - i]))
  const next = updateRecentInventory(
    previous,
    undefined,
    3000,
    [{ id: 'new', updatedAt: 2000 }],
    id => (id === '0' ? 1001 : 0)
  )
  expect(next.windowGap).toBe(true)
  expect(Object.keys(next.pending)).toHaveLength(1000)
  expect(next.pending['1000']).toBe(1)
  expect(next.pending['0']).toBeUndefined()
  expect(previous['0']).toBe(1001)
})
