import { describe, expect, it } from 'vitest'
import { WindowedScrollerRowSizes } from '../src/windowedScrollerRowSizes'

/** A fixed pseudo-random sequence of whole numbers below `end`. */
function numbers(seed: number) {
  let state = seed
  return (end: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 2147483648 * end) }
}

describe('WindowedScrollerRowSizes', () => {
  it('random changes: the sums, the sizes and the rows are those of the plain list', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const next = numbers(seed)
      const list = Array.from({ length: next(300) }, () => 1 + next(900))
      let sizes = WindowedScrollerRowSizes.of(list)
      for (let change = 0; change < 60; change++) {
        const at = next(list.length + 1), removed = Math.min(list.length - at, next(next(4) === 0 ? 120 : 3))
        const added = Array.from({ length: next(next(4) === 0 ? 150 : 3) }, () => 1 + next(900))
        const before = sizes, length = list.length
        sizes = sizes.replaced(at, removed, added)
        list.splice(at, removed, ...added)
        expect(before.length).toBe(length)                      // the sizes from before stay what they were
        const whole = WindowedScrollerRowSizes.of(list)
        expect(sizes.length).toBe(list.length)
        for (let row = 0; row <= list.length; row++) expect(sizes.before(row)).toBe(whole.before(row))
        for (let row = 0; row < list.length; row++) {
          expect(sizes.sizeAt(row)).toBe(list[row])
          expect(sizes.rowAt(whole.before(row))).toBe(row)
          expect(sizes.rowAt(whole.before(row + 1) - 0.5)).toBe(row)
        }
      }
    }
  })
  it('a row put in, taken out or sized anew writes as many rows in a long list as in a short one', () => {
    const written = [32, 1_000_000].map((length) => {
      const sizes = WindowedScrollerRowSizes.of(new Float64Array(length).fill(1000))
      return [sizes.replaced(5, 0, [900]), sizes.replaced(5, 1, []), sizes.replaced(5, 1, [900])].map((after) => after.rowsWritten)
    })
    expect(written[1]).toEqual(written[0])
    expect(Math.max(...written[0]!)).toBeLessThanOrEqual(64)
  })
  it('many changes in one place leave no more pieces than the rows need', () => {
    let sizes = WindowedScrollerRowSizes.of(new Float64Array(640).fill(10))
    for (let k = 0; k < 500; k++) sizes = sizes.replaced(100, 0, [k])
    for (let k = 0; k < 500; k++) sizes = sizes.replaced(100, 1, [])
    expect(sizes.before(640)).toBe(6400)
    expect((sizes as unknown as { pieces: unknown[] }).pieces.length).toBeLessThanOrEqual(45)
  })
})
