import { describe, expect, it } from 'vitest'
import { useWindowedScrollerWindow } from '../src/useWindowedScrollerWindow'

/**
 * A list whose count can change while a landing waits for its rows — a document whose length is
 * an estimate until its rows are read. Rows are 20 px tall and laid out from the window start.
 * Only the landing's own fetches succeed (`landingFetches`); the extension that follows a landing
 * finds its rows unavailable, so the test sees exactly what the landing mounted (this fake has no
 * anchor-holding update hooks to keep an extension's layout honest).
 */
function makeList(initialCount: number, countAfterFetch: number, landingFetches: number) {
  let count = initialCount
  let fetches = 0
  const rowHeight = 20
  const viewport = {
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 400,
    getBoundingClientRect: () => ({ top: 0 }),
  }
  const window = useWindowedScrollerWindow({
    count: () => count,
    viewport: () => viewport as unknown as HTMLElement,
    rowElement: (index) =>
      index >= window.windowStart.value && index < window.windowEnd.value && index < count
        ? ({
            offsetTop: (index - window.windowStart.value) * rowHeight,
            offsetHeight: rowHeight,
            getBoundingClientRect: () => ({ bottom: (index - window.windowStart.value + 1) * rowHeight }),
          } as unknown as HTMLElement)
        : null,
    ensureRows: async () => {
      if (++fetches > landingFetches) throw new Error('rows unavailable')
      // Reading the rows tells the real length.
      count = countAfterFetch
    },
  })
  return { window, getCount: () => count }
}

describe('useWindowedScrollerWindow landAt', () => {
  it('re-lands on the new last row when fetching the rows shrinks the count past the target', async () => {
    const { window, getCount } = makeList(1_000, 800, 2)
    await window.landAt(999)            // the estimated end
    expect(getCount()).toBe(800)
    expect(window.windowEnd.value).toBe(800)
    expect(window.windowStart.value).toBeLessThan(800)
    expect(window.isRowInWindow(799)).toBe(true)
  })

  it('never mounts rows past a count that shrank under a landing that still fits', async () => {
    const { window } = makeList(1_000, 790, 1)
    await window.landAt(770)            // still inside the new count, but its rows-below reach past it
    expect(window.windowEnd.value).toBeLessThanOrEqual(790)
    expect(window.isRowInWindow(770)).toBe(true)
  })

  it('lands normally when the count does not change', async () => {
    const { window } = makeList(1_000, 1_000, 1)
    await window.landAt(500)
    expect(window.isRowInWindow(500)).toBe(true)
    expect(window.windowEnd.value).toBeLessThanOrEqual(1_000)
  })
})

describe('useWindowedScrollerWindow replaceRows (rows inserted / removed mid-list)', () => {
  function withViewport(start: number, end: number, readerRow: number, measured = false) {
    const rowHeight = 20
    const viewport = { scrollTop: (readerRow - start) * rowHeight, get scrollHeight() { return measured ? (window.windowEnd.value - window.windowStart.value) * rowHeight : 0 }, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }) }
    const window = useWindowedScrollerWindow({
      count: () => 2_000,
      viewport: () => viewport as unknown as HTMLElement,
      rowElement: (index) =>
        index >= window.windowStart.value && index < window.windowEnd.value
          ? ({ offsetTop: (index - window.windowStart.value) * rowHeight, offsetHeight: rowHeight, getBoundingClientRect: () => ({ top: (index - window.windowStart.value) * rowHeight - viewport.scrollTop }) } as unknown as HTMLElement)
          : null,
      ensureRows: async () => {},
    })
    window.windowStart.value = start
    window.windowEnd.value = end
    return Object.assign(window, { viewport })
  }
  it('moves the whole window by the change when it lies above the window', () => {
    const window = withViewport(100, 160, 120)
    window.replaceRows(10, 0, 500)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([600, 660])
    window.replaceRows(10, 500, 0)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([100, 160])
  })

  it('leaves the window alone when the change is below it', () => {
    const window = withViewport(100, 160, 120)
    window.replaceRows(160, 0, 30)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([100, 160])
  })

  it('restarts the window after a change above the reader inside the window', () => {
    const window = withViewport(100, 160, 130)
    // 5 rows at 110 became 5000: the reader's row 130 is now 5125.
    window.replaceRows(110, 5, 5000)
    expect(window.windowStart.value).toBe(5110)
    expect(window.windowEnd.value).toBe(5155)
    expect(window.isRowInWindow(5125)).toBe(true)
  })

  it('keeps the top and mounts a bounded slice of a large insert below the reader', () => {
    const window = withViewport(100, 160, 110)
    window.replaceRows(120, 0, 30_000)
    expect(window.windowStart.value).toBe(100)
    // as many rows as were mounted (60): fill grows it as the reader goes
    expect(window.windowEnd.value).toBe(100 + 60)
  })

  it('a large insert under the reader mounts what covers the viewport and its edge when that is more than was mounted', () => {
    // 60 rows of 20 px mounted (1200 px), the reader 10 rows down, a 400 px viewport: the viewport plus the 1200 px edge
    // needs (200 + 400 + 1200) / 20 = 90 rows - a tree node of 100 children opened there shows no blank space
    const window = withViewport(100, 160, 110, true)
    window.replaceRows(120, 0, 100)
    expect(window.windowStart.value).toBe(100)
    expect(window.windowEnd.value).toBe(100 + 90)
  })

  it('small replacements over and over (pages laid out around a jump) never widen the window past what covers the viewport', () => {
    const window = withViewport(100, 160, 110, true)
    for (let step = 0; step < 50; step++) window.replaceRows(130, 1, 3)
    expect(window.windowEnd.value - window.windowStart.value).toBeLessThanOrEqual(90)
  })

  it('fill trims rows mounted far below the viewport when nothing needs to grow', () => {
    const window = withViewport(100, 400, 170, true)
    window.fill()
    // the far side keeps 1.5 edges (1800 px) below the 400 px viewport at 1400 px: (1400 + 400 + 1800) / 20 = 180 rows
    expect(window.windowEnd.value - window.windowStart.value).toBeLessThanOrEqual(182)
    expect(window.windowStart.value).toBe(100)
  })

  it('fill trims rows mounted far above the viewport when nothing needs to grow', () => {
    const window = withViewport(100, 400, 300, true)
    window.fill()
    // the reader 4000 px down, the near side keeps 1800 px: rows ending above 2200 px (110 rows) go
    expect(window.windowStart.value).toBeGreaterThanOrEqual(200)
    expect(window.windowEnd.value).toBe(400)
  })

  it('a change starting above the window (at < start < changeEnd): bounded from the new start, the visible rows kept', () => {
    const window = withViewport(100, 160, 100, true)
    // 25 rows from 80 become 65; the viewport plus its edge cover (0 + 400 + 1200) / 20 = 80 rows from the new start (80),
    // and the reader's last visible row (119) stays
    window.replaceRows(80, 25, 65)
    expect(window.windowStart.value).toBe(80)
    expect(window.windowEnd.value).toBe(80 + 80)
    expect(window.windowEnd.value).toBeGreaterThanOrEqual(120)
  })

  it('never takes out a row the reader sees, whatever the average size says (mixed heights, sizes known)', () => {
    const heights = (index: number) => (index < 110 ? 20 : 200)
    const top = (index: number) => { let y = 0; for (let i = window.windowStart.value; i < index; i++) y += heights(i); return y }
    const viewport = {
      scrollTop: 0, clientHeight: 400, getBoundingClientRect: () => ({ top: 0 }),
      get scrollHeight() { return top(window.windowEnd.value) },
    }
    const window = useWindowedScrollerWindow({
      count: () => 5_000,
      rowSize: heights,
      viewport: () => viewport as unknown as HTMLElement,
      rowElement: (index) => index >= window.windowStart.value && index < window.windowEnd.value
        ? ({ offsetTop: top(index), offsetHeight: heights(index), getBoundingClientRect: () => ({ top: top(index) - viewport.scrollTop }) } as unknown as HTMLElement)
        : null,
      ensureRows: async () => {},
    })
    window.windowStart.value = 100
    window.windowEnd.value = 160
    // rows 100-109 (200 px) and 110 (200 px) fill the 400 px viewport; the average (170 px) alone would keep only 10 rows
    window.replaceRows(130, 0, 1_000)
    expect(window.windowEnd.value).toBeGreaterThanOrEqual(111)
  })

  it('before any layout (nothing measured) a large insert keeps the mounted count', () => {
    const window = withViewport(100, 160, 110)
    window.replaceRows(120, 0, 30_000)
    expect(window.windowEnd.value - window.windowStart.value).toBe(60)
  })

  it('fill takes no rows out above while the reader scrolls (a fling, PageDown, a smooth scroll)', () => {
    const window = withViewport(100, 400, 250, true)
    window.fill()                                    // at rest: below is within the keep, the top is trimmed
    const trimmedStart = window.windowStart.value
    window.windowStart.value = 100                   // mounted again, then the reader moves 400 px at once
    window.viewport.scrollTop += 400
    window.fill()
    expect(trimmedStart).toBeGreaterThan(100)
    expect(window.windowStart.value).toBe(100)
  })

  it('a relayout that replaces many rows step by step keeps the mounted count (pages: no pile-up in the DOM)', () => {
    const window = withViewport(100, 110, 105)
    for (let step = 0; step < 20; step++) window.replaceRows(100, 120, 150)
    expect(window.windowEnd.value - window.windowStart.value).toBeLessThanOrEqual(10)
  })

  it('keeps the rows after a small insert below the reader', () => {
    const window = withViewport(100, 160, 110)
    window.replaceRows(120, 0, 10)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([100, 170])
  })

  it('collapsing below the reader drops the removed rows from the window', () => {
    const window = withViewport(100, 160, 110)
    window.replaceRows(120, 20, 0)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([100, 140])
  })
})

/**
 * The window must never be left short of rows with nothing set to ask again: a viewport at
 * the very end of the mounted rows does not scroll, so no scroll event would come to do it.
 * Rows are 20 px tall; every request for rows is answered by hand.
 */
describe('useWindowedScrollerWindow never left unable to grow', () => {
  function makeWindowAtItsBottomEdge() {
    const rowHeight = 20
    const requests: { start: number; end: number; resolve: () => void; reject: (reason: Error) => void }[] = []
    const viewport = {
      scrollTop: 400,
      clientHeight: 400,
      get scrollHeight() { return (window.windowEnd.value - window.windowStart.value) * rowHeight },
      getBoundingClientRect: () => ({ top: 0 }),
    }
    const rowTop = (index: number) => (index - window.windowStart.value) * rowHeight
    const window = useWindowedScrollerWindow({
      count: () => 1_000,
      viewport: () => viewport as unknown as HTMLElement,
      rowElement: (index) =>
        index >= window.windowStart.value && index < window.windowEnd.value
          ? ({
              offsetTop: rowTop(index),
              offsetHeight: rowHeight,
              getBoundingClientRect: () => ({ top: rowTop(index) - viewport.scrollTop, bottom: rowTop(index) + rowHeight - viewport.scrollTop }),
            } as unknown as HTMLElement)
          : null,
      ensureRows: (start, end) => new Promise<void>((resolve, reject) => { requests.push({ start, end, resolve, reject }) }),
    })
    // Rows 0-39 mounted (800 px), the viewport scrolled to their very end.
    window.windowStart.value = 0
    window.windowEnd.value = 40
    return { window, requests, viewport }
  }
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  it('asks again on the next fill after the rows could not be had, and not before', async () => {
    const { window, requests } = makeWindowAtItsBottomEdge()
    window.fill()
    requests[0]!.reject(new Error('rows unavailable'))
    await settled()
    expect(requests).toHaveLength(1)
    window.fill()                       // the reader pushes against the edge
    expect(requests[1]).toMatchObject({ start: 40 })
    requests[1]!.resolve()
    await settled()
    expect(window.windowEnd.value).toBeGreaterThan(40)
  })

  it('a request that never answers does not stop the window growing after a jump', async () => {
    const { window, requests } = makeWindowAtItsBottomEdge()
    window.fill()                       // requests[0] is never answered
    const landed = window.landAt(500)
    requests[1]!.resolve()
    expect(await landed).toBe(true)
    expect(window.isRowInWindow(500)).toBe(true)
    await settled()
    expect(requests[2]).toMatchObject({ start: window.windowEnd.value })
  })

  it('fills the new window when the window changed under an extension in flight', async () => {
    const { window, requests } = makeWindowAtItsBottomEdge()
    window.fill()
    window.replaceRows(0, 0, 10)        // ten rows inserted above: the window is now 10-49
    requests[0]!.resolve()
    await settled()
    expect(window.windowEnd.value).toBe(50)
    expect(requests[1]).toMatchObject({ start: 50 })
  })

  it('fills the window the reader is still in when a landing fails', async () => {
    const { window, requests } = makeWindowAtItsBottomEdge()
    const landed = window.landAt(500)
    window.fill()                       // held back while the landing's rows are fetched
    expect(requests).toHaveLength(1)
    requests[0]!.reject(new Error('rows unavailable'))
    expect(await landed).toBe(false)
    expect(requests[1]).toMatchObject({ start: 40 })
  })

  it('fills the window the reader is still in when a landing is cancelled', async () => {
    const { window, requests } = makeWindowAtItsBottomEdge()
    const landed = window.landAt(500)
    window.cancelLanding()
    window.fill()                       // a cancelled landing holds nothing back
    expect(requests[1]).toMatchObject({ start: 40 })
    requests[0]!.resolve()
    expect(await landed).toBe(false)
    expect([window.windowStart.value, window.windowEnd.value]).toEqual([0, 40])
  })
})
