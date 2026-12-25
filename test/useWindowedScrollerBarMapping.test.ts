import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { useWindowedScrollerBarMapping } from '../src/useWindowedScrollerBarMapping'
import { WindowedScrollerRowSizes } from '../src/windowedScrollerRowSizes'

/** A list of `count` rows, `rowHeight` tall, with the window [start, end) mounted. */
function makeList(count: number, rowHeight: number, start: number, end: number) {
  const viewport = { scrollTop: 0, scrollHeight: (end - start) * rowHeight, clientHeight: 400 }
  const windowStart = ref(start)
  const windowEnd = ref(end)
  const tiers = ref<number[][]>([[0, Math.floor(count / 2)]])
  const mapping = useWindowedScrollerBarMapping({
    count: () => count,
    viewport: () => viewport as unknown as HTMLElement,
    windowStart,
    windowEnd,
    rowElement: (index) =>
      index >= windowStart.value && index < windowEnd.value
        ? ({ offsetTop: (index - windowStart.value) * rowHeight, offsetHeight: rowHeight } as HTMLElement)
        : null,
    findRowIndexAt: (top) => windowStart.value + Math.floor(top / rowHeight),
    landAt: async () => {},
    landmarkTiers: () => tiers.value,
    rowWeights: () => null,
  })
  return { viewport, windowStart, windowEnd, tiers, mapping }
}

describe('useWindowedScrollerBarMapping.syncFromViewport', () => {
  it('keeps the total and the landmark tiers (same array) across scroll ticks within one window', () => {
    const { viewport, mapping } = makeList(1000, 20, 100, 140)
    mapping.syncFromViewport()
    const total = mapping.totalHeight.value
    const tiers = mapping.landmarkTiers.value
    expect(total).toBe(1000 * 20)
    expect(tiers).toEqual([[0, 500 * 20]])
    for (let tick = 1; tick <= 50; tick++) {
      viewport.scrollTop = tick * 7
      mapping.syncFromViewport()
      expect(mapping.totalHeight.value).toBe(total)
      expect(mapping.landmarkTiers.value).toBe(tiers)
      expect(mapping.position.value).toBe(100 * 20 + tick * 7)
    }
  })

  it('recomputes when the window moves, the rows resize or the landmarks change', () => {
    const { viewport, windowStart, windowEnd, tiers, mapping } = makeList(1000, 20, 100, 140)
    mapping.syncFromViewport()
    const first = mapping.landmarkTiers.value

    windowStart.value = 120
    windowEnd.value = 160
    mapping.syncFromViewport()
    const afterWindowMove = mapping.landmarkTiers.value
    // The rows are exactly as estimated, so no landmark moved: the bar keeps its arrays.
    expect(afterWindowMove).toBe(first)

    viewport.scrollHeight = 40 * 20 + 100
    mapping.syncFromViewport()
    const afterResize = mapping.landmarkTiers.value
    expect(afterResize).not.toBe(afterWindowMove)
    // Above the window: unchanged; below it: shifted by the window's real minus estimated height.
    expect(afterResize[0]![0]).toBe(0)
    expect(afterResize[0]![1]).toBeGreaterThan(500 * 20)
    expect(mapping.totalHeight.value).toBeGreaterThan(1000 * 20)

    tiers.value = [[0, 250, 750]]
    mapping.syncFromViewport()
    expect(mapping.landmarkTiers.value).not.toBe(afterResize)
    expect(mapping.landmarkTiers.value[0]).toHaveLength(3)
  })

  it('treats a fresh empty tier list as unchanged', () => {
    const { viewport, tiers, mapping } = makeList(1000, 20, 100, 140)
    tiers.value = []
    mapping.syncFromViewport()
    const empty = mapping.landmarkTiers.value
    tiers.value = []
    viewport.scrollTop = 5
    mapping.syncFromViewport()
    expect(mapping.landmarkTiers.value).toBe(empty)
  })
})

describe('useWindowedScrollerBarMapping rowSizes', () => {
  /** Rows of known, unequal sizes (a page every 1000 px, a spread of two every tenth row) with [start, end) mounted. */
  function makeSizedList(count: number, start: number, end: number) {
    let sizes = WindowedScrollerRowSizes.of(Float64Array.from({ length: count }, (_, index) => (index % 10 === 0 ? 2000 : 1000)))
    const offsetOf = (index: number) => { let top = 0; for (let k = start; k < index; k++) top += sizes.sizeAt(k); return top }
    const viewport = { scrollTop: 0, scrollHeight: offsetOf(end), clientHeight: 800, clientWidth: 600 }
    const windowStart = ref(start)
    const windowEnd = ref(end)
    const mapping = useWindowedScrollerBarMapping({
      count: () => count,
      viewport: () => viewport as unknown as HTMLElement,
      windowStart,
      windowEnd,
      rowElement: (index) =>
        index >= windowStart.value && index < windowEnd.value
          ? ({ offsetTop: offsetOf(index), offsetHeight: sizes.sizeAt(index) } as HTMLElement)
          : null,
      findRowIndexAt: () => windowStart.value,
      landAt: async () => {},
      landmarkTiers: () => [],
      rowWeights: () => null,
      rowSizes: () => sizes,
    })
    return { viewport, mapping, setSizes: (next: WindowedScrollerRowSizes) => { sizes = next } }
  }

  it('sums the exact sizes: the total and the rows outside the window are where they really are', () => {
    const { mapping } = makeSizedList(100, 40, 50)
    mapping.syncFromViewport()
    // 10 rows of 2000 and 90 of 1000
    expect(mapping.totalHeight.value).toBe(110_000)
    // rows 0..39: 4 of 2000 and 36 of 1000 above the window
    expect(mapping.position.value).toBe(44_000)
    // below the window: row 50 (2000 px) then 51 (1000 px); 3500 px past the window is in row 52
    expect(mapping.indexForPosition(44_000 + 11_000 + 3_500)).toBe(52)
  })

  it('takes new sizes (a zoom) without the window moving', () => {
    const { viewport, mapping, setSizes } = makeSizedList(100, 40, 50)
    mapping.syncFromViewport()
    setSizes(WindowedScrollerRowSizes.of(new Float64Array(100).fill(500)))
    viewport.scrollTop = 1
    mapping.syncFromViewport()
    expect(mapping.position.value).toBe(40 * 500 + 1)
  })
  it('takes a change of a few rows, above the window and below it', () => {
    const { mapping, setSizes } = makeSizedList(100, 40, 50)
    mapping.syncFromViewport()
    let sizes = WindowedScrollerRowSizes.of(new Float64Array(100).fill(1000))
    setSizes(sizes)
    mapping.syncFromViewport()
    expect(mapping.position.value).toBe(40_000)
    setSizes((sizes = sizes.replaced(3, 1, [3000])))
    mapping.syncFromViewport()
    expect(mapping.position.value).toBe(42_000)
    setSizes(sizes.replaced(90, 1, [3000]))
    mapping.syncFromViewport()
    expect(mapping.position.value).toBe(42_000)
    // the ten rows shown are 11,000 px (the list's sizes when it was made)
    expect(mapping.totalHeight.value).toBe(42_000 + 11_000 + 52_000)
  })
})
