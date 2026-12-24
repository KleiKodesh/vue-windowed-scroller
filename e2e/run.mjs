// Browser test of the real component: a row source that is slow, fails, never answers or
// shrinks must never leave the list stuck. `npm run test:e2e`; exits 1 on any failure.
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const server = await createServer({
  configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
  server: { port: 0 },
  logLevel: 'error',
})
await server.listen()
const url = server.resolvedUrls.local[0]
const browser = await chromium.launch({ headless: true, args: ['--disable-smooth-scrolling'] })
// with the browser's own smooth scrolling, for the tests of it
const smoothBrowser = await chromium.launch({ headless: true })
const results = []
let failed = 0

const frames = (page, n = 10) => page.evaluate((n) => new Promise((resolve) => {
  let i = 0
  const step = () => (++i >= n ? resolve() : requestAnimationFrame(step))
  requestAnimationFrame(step)
}), n)
const state = (page) => page.evaluate(() => {
  const viewport = document.querySelector('#viewport')
  const indexes = [...viewport.querySelectorAll('.windowed-scroller-row:not(.pinned-out-of-window)')].map((row) => Number(row.dataset.index))
  return {
    first: Math.min(...indexes),
    last: Math.max(...indexes),
    atBottom: viewport.scrollTop >= viewport.scrollHeight - viewport.clientHeight - 1,
    requests: window.rig.requests,
  }
})
const setMode = (page, mode) => page.evaluate((mode) => { window.rig.mode = mode }, mode)

/** Scrolls to the end of the mounted rows until the window stops growing. */
async function toEdge(page) {
  let previous = -1
  for (let i = 0; i < 40; i++) {
    await page.evaluate(() => { const viewport = document.querySelector('#viewport'); viewport.scrollTop = viewport.scrollHeight })
    await frames(page, 6)
    const now = await state(page)
    if (now.last === previous && now.atBottom) return now
    previous = now.last
  }
  return state(page)
}

async function wheel(page, x, y, times) {
  await page.mouse.move(x, y)
  for (let i = 0; i < times; i++) {
    await page.mouse.wheel(0, 300)
    await frames(page, 8)
  }
}

async function test(name, body, query = '', on = browser) {
  const page = await on.newPage({ viewport: { width: 900, height: 700 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await page.goto(url + query)
    await page.waitForFunction(() => document.querySelectorAll('.windowed-scroller-row').length > (/tall=1|lines=1/.test(location.search) ? 1 : 5), null, { timeout: 30000 })
    const { pass, detail } = await body(page)
    const ok = pass && errors.length === 0
    if (!ok) failed++
    results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}${errors.length ? `  errors: ${errors.join('; ')}` : ''}`)
  } catch (error) {
    failed++
    results.push(`FAIL  ${name}  ${error.message}`)
  } finally {
    await page.close()
  }
}

const topRow = (page) => page.evaluate(() => {
  const viewport = document.querySelector('#viewport')
  const box = viewport.getBoundingClientRect()
  const row = document.elementFromPoint(box.left + 40, box.top + 2)?.closest('.windowed-scroller-row')
  return row ? { index: Number(row.dataset.index), top: Math.round(row.getBoundingClientRect().top - box.top) } : null
})
const centerRow = (page) => page.evaluate(() => {
  const box = document.querySelector('#viewport').getBoundingClientRect()
  return document.elementFromPoint(box.left + 40, box.top + box.height / 2)?.closest('.windowed-scroller-row') ? true : false
})

try {
  await test('PageDown through a long list: rows under the viewport every time, scrolls on, the window stays small', async (page) => {
    await page.focus('#viewport')
    const scrollTop = () => page.evaluate(() => document.querySelector('#viewport').scrollTop)
    // settled: the same scrollTop two frames running
    const settle = async () => { let last = -1; for (let i = 0; i < 60; i++) { const now = await scrollTop(); if (now === last) return now; last = now; await frames(page, 1) } return last }
    // rows at the top, the middle and the bottom of the viewport
    const rowsUnder = () => page.evaluate(() => {
      const box = document.querySelector('#viewport').getBoundingClientRect()
      return [box.top + 2, box.top + box.height / 2, box.bottom - 2].every((y) => document.elementFromPoint(box.left + 40, y)?.closest('.windowed-scroller-row'))
    })
    // the most rows a window may hold: the viewport, the extension edge (MIN_EDGE_PX 1200 or a screen) kept 1.5 times on each
    // side (TRIM_KEEP_EDGES), plus one row of slack each side, at the smallest row height mounted
    const bound = await page.evaluate(() => {
      const viewport = document.querySelector('#viewport')
      const rows = [...viewport.querySelectorAll('.windowed-scroller-row')].map((row) => row.getBoundingClientRect().height).filter((h) => h > 0)
      const edge = Math.max(1200, viewport.clientHeight)
      return Math.ceil((viewport.clientHeight + 2 * 1.5 * edge) / Math.max(1, Math.min(...rows))) + 2
    })
    // progress is the top row's index: scrollTop alone goes back when rows above are trimmed (the window keeps the reader still)
    let blank = 0, stuck = 0, most = 0, top = await settle()
    let row = (await topRow(page))?.index ?? -1
    const rowsAtTop = [row]
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('PageDown')
      // the scroll starts (up to half a second), then settles
      for (let f = 0; f < 30 && (await scrollTop()) === top; f++) await frames(page, 1)   // (scrollTop: only to see it start)
      const now = await settle()
      const nowRow = (await topRow(page))?.index ?? -1
      if (nowRow <= row) stuck++
      row = nowRow
      top = now
      rowsAtTop.push(nowRow)
      if (!(await rowsUnder())) blank++
      most = Math.max(most, await page.evaluate(() => document.querySelectorAll('.windowed-scroller-row:not(.pinned-out-of-window)').length))
    }
    const s = await state(page)
    return { pass: blank === 0 && stuck === 0 && s.first > 0 && most <= bound, detail: `blank ${blank}, presses that did not move the top row ${stuck}, rows ${s.first}-${s.last}, most mounted ${most} (bound ${bound}); top rows ${rowsAtTop.join(' ')}; active ${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName)}` }
  })

  await test('trimmed above, the reader stays pixel-still at rest', async (page) => {
    const firstAtStart = (await state(page)).first
    await wheel(page, 300, 300, 25)
    await frames(page, 1)
    const before = await topRow(page)
    // at rest: fill's trims and patches run; the reader must not move
    await frames(page, 120)
    const after = await topRow(page)
    const firstAfter = (await state(page)).first
    return {
      pass: before !== null && after !== null && firstAfter > firstAtStart && before.index === after.index && Math.abs(before.top - after.top) <= 1,
      detail: `top row ${before?.index}@${before?.top} -> ${after?.index}@${after?.top}; first mounted ${firstAtStart} -> ${firstAfter}`,
    }
  })

  await test('a failed read at the edge, then a wheel over the rows loads on', async (page) => {
    await setMode(page, 'fail')
    const stuck = await toEdge(page)
    await setMode(page, 'ok')
    await frames(page, 30)
    const idle = await state(page)
    await wheel(page, 300, 300, 3)
    const after = await state(page)
    return {
      pass: after.last > stuck.last && idle.requests === stuck.requests,
      detail: `last row ${stuck.last} -> ${after.last}; requests without input ${idle.requests - stuck.requests}`,
    }
  })

  await test('a failed read at the edge, then PageDown loads on', async (page) => {
    await setMode(page, 'fail')
    const stuck = await toEdge(page)
    await setMode(page, 'ok')
    await page.focus('#viewport')
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('PageDown')
      await frames(page, 8)
    }
    const after = await state(page)
    return { pass: after.last > stuck.last, detail: `last row ${stuck.last} -> ${after.last}` }
  })

  await test('a failed read at the edge, then a wheel over the scrollbar loads on', async (page) => {
    await setMode(page, 'fail')
    const stuck = await toEdge(page)
    await setMode(page, 'ok')
    const bar = await page.evaluate(() => {
      const box = document.querySelector('.windowed-scroller-bar').getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    })
    await wheel(page, bar.x, bar.y, 3)
    const after = await state(page)
    return { pass: after.last > stuck.last, detail: `last row ${stuck.last} -> ${after.last}` }
  })

  await test('a read that never answers does not stop the list growing after a jump', async (page) => {
    await setMode(page, 'hang')
    await toEdge(page)
    await setMode(page, 'ok')
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    const landed = await state(page)
    await wheel(page, 300, 300, 12)
    const after = await state(page)
    return {
      pass: landed.first <= 5000 && after.last > landed.last + 20,
      detail: `landed ${landed.first}-${landed.last}, then last row ${after.last}`,
    }
  })

  await test('a slow read: pushing meanwhile sends no extra requests; rows appear when it arrives', async (page) => {
    await setMode(page, 'slow')
    const stuck = await toEdge(page)
    await wheel(page, 300, 300, 5)
    const pushed = await state(page)
    await page.evaluate(() => window.rig.release())
    await frames(page, 20)
    const after = await state(page)
    return {
      pass: after.last > stuck.last && pushed.requests === stuck.requests,
      detail: `last row ${stuck.last} -> ${after.last}; requests while waiting ${pushed.requests - stuck.requests}`,
    }
  })

  await test('the list shrinking during a read mounts nothing past its end', async (page) => {
    await setMode(page, 'slow')
    const stuck = await toEdge(page)
    const count = stuck.last + 4
    await page.evaluate((n) => window.rig.setCount(n), count)
    await frames(page, 6)
    await page.evaluate(() => window.rig.release())
    await frames(page, 20)
    const after = await state(page)
    return { pass: after.last <= count - 1, detail: `count ${count}, last mounted row ${after.last}` }
  })

  await test('a held position is ours only once: the reader scrolling away and back to that pixel is a move, and fills', async (page) => {
    // trims while the reader wheels make the scroller hold the anchor at rest, which writes scrollTop
    await wheel(page, 300, 300, 25)
    await frames(page, 120)
    const scrollTop = () => page.evaluate(() => document.querySelector('#viewport').scrollTop)
    const moves = () => page.evaluate(() => window.rig.moves)
    const held = await scrollTop()
    await page.evaluate((top) => { document.querySelector('#viewport').scrollTop = top + 40 }, held)
    await frames(page, 10)
    const awayMoves = await moves()
    // back to exactly the held pixel, as Ctrl+Home back to 0 after a hold there
    await page.evaluate((top) => { document.querySelector('#viewport').scrollTop = top }, held)
    await frames(page, 10)
    const back = await scrollTop()
    const backMoves = await moves()
    return { pass: held > 0 && back === held && backMoves > awayMoves, detail: `held ${held}, back at ${back}, reader moves ${awayMoves} -> ${backMoves}` }
  })

  await test('plain scrolling grows the window ahead of the reader', async (page) => {
    await wheel(page, 300, 300, 40)
    const after = await state(page)
    return { pass: after.last > 200 && after.first > 100, detail: `rows ${after.first}-${after.last}, requests ${after.requests}` }
  })

  // Across: the rows side by side, starting at the right of a right-to-left viewport.
  const sideways = (page) => page.evaluate(() => {
    const viewport = document.querySelector('#viewport')
    const box = viewport.getBoundingClientRect()
    // the row whose right edge is nearest the viewport's right edge without being past it
    const rows = [...viewport.querySelectorAll('.windowed-scroller-row')].map((row) => ({ index: Number(row.dataset.index), rect: row.getBoundingClientRect() }))
    const first = rows.filter((row) => row.rect.right > box.left && row.rect.left < box.right).sort((a, b) => b.rect.right - a.rect.right)[0]
    return { scrollLeft: viewport.scrollLeft, first: first?.index ?? -1, firstRightGap: first ? Math.round(box.right - first.rect.right) : null, last: Math.max(...rows.map((row) => row.index)) }
  })

  await test('across, right to left: a vertical wheel moves along the row and grows the window', async (page) => {
    const before = await sideways(page)
    await wheel(page, 300, 300, 30)
    const after = await sideways(page)
    return {
      pass: before.first === 0 && before.firstRightGap === 0 && after.scrollLeft < -1000 && after.last > before.last,
      detail: `first row ${before.first} at the right edge (${before.firstRightGap}px); scrollLeft ${after.scrollLeft}, last row ${before.last} -> ${after.last}`,
    }
  }, '?axis=horizontal&dir=rtl')

  // A smooth scroll (a find's reveal) ends where the browser is told that scrollTop is written: rows let go meanwhile must not write it
  // (one that comes near the mounted rows' end still stops short, where the window is extended: not checked here)
  for (const by of [-243, 243, -600]) await test(`a smooth scroll of ${by} px arrives, and the rows move by it`, async (page) => {
    const told = []
    for (const index of [5000, 7000, 3000]) {
      await page.evaluate((index) => window.rig.scrollToIndex(index), index)
      await frames(page, 60)
      const moved = await page.evaluate(async (by) => {
        // the row 200 px off the middle, to the side the rows go away from: drawn before and after
        const box = document.querySelector('#viewport').getBoundingClientRect()
        const row = document.elementFromPoint(box.left + 40, box.top + box.height / 2 + (by > 0 ? 200 : -200)).closest('.windowed-scroller-row'), top = row.getBoundingClientRect().top
        const ended = new Promise((resolve) => { document.querySelector('#viewport').addEventListener('scrollend', resolve, { once: true }); setTimeout(resolve, 10_000) })
        document.querySelector('#viewport').scrollBy({ top: by, behavior: 'smooth' })
        await ended
        return row.isConnected ? top - row.getBoundingClientRect().top : NaN
      }, by)
      told.push({ from: index, moved: Math.round(moved) })
    }
    return { pass: told.every((one) => Math.abs(one.moved - by) <= 1), detail: told.map((one) => `row ${one.from}: ${one.moved}`).join(', ') }
  }, '', smoothBrowser)

  // The same among paragraphs of up to 90 lines: a few of them are more than is kept above the reader, so rows go again and again on the way
  for (const by of [243, 700, 1500, -700]) await test(`a smooth scroll of ${by} px arrives among paragraphs of up to 90 lines`, async (page) => {
    const told = []
    for (const index of [5000, 5007, 5013, 7000, 7011, 3000, 3004, 3019]) {
      await page.evaluate((index) => window.rig.scrollToIndex(index), index)
      await frames(page, 60)
      const moved = await page.evaluate(async (by) => {
        // a row that stays: the one shown where the scroll ends
        const box = document.querySelector('#viewport').getBoundingClientRect(), at = box.top + box.height / 2 + by
        const row = [...document.querySelectorAll('.windowed-scroller-row')].find((row) => { const one = row.getBoundingClientRect(); return one.top <= at && one.bottom > at })
        if (!row) return null
        const top = row.getBoundingClientRect().top
        const ended = new Promise((resolve) => { document.querySelector('#viewport').addEventListener('scrollend', resolve, { once: true }); setTimeout(resolve, 10_000) })
        document.querySelector('#viewport').scrollBy({ top: by, behavior: 'smooth' })
        await ended
        return row.isConnected ? Math.round(top - row.getBoundingClientRect().top) : NaN
      }, by)
      await frames(page, 30)
      told.push({ from: index, moved, mounted: (({ first, last }) => last - first + 1)(await state(page)) })
    }
    return { pass: told.every((one) => one.moved !== null && Math.abs(one.moved - by) <= 1 && one.mounted < 40), detail: told.map((one) => `row ${one.from}: ${one.moved} (${one.mounted} mounted)`).join(', ') }
  }, '?lines=1', smoothBrowser)

  // Heights change with no patch of the component, as a line height or a font does; the content shorter than the reader's place: the browser
  // cuts scrollTop to its end, and that scroll event comes before the resize observer
  await test('heights up and back: the reader stays on their row', async (page) => {
    await page.addStyleTag({ content: '.windowed-scroller-row > * { zoom: var(--up, 1) }' })
    const told = []
    for (const index of [5000, 7000, 3000]) {
      await page.evaluate((index) => window.rig.scrollToIndex(index), index)
      await frames(page, 60)
      const before = await topRow(page)
      for (const up of ['8', '1']) {
        await page.evaluate((up) => document.documentElement.style.setProperty('--up', up), up)
        await frames(page, 60)
      }
      told.push({ before, after: await topRow(page) })
    }
    return { pass: told.every(({ before, after }) => before && after && before.index === after.index && Math.abs(before.top - after.top) <= 1), detail: told.map(({ before, after }) => `row ${before?.index} at ${before?.top} -> ${after?.index} at ${after?.top}`).join(', ') }
  })

  await test('the rows below shrink near the end of the mounted ones, and more come: the reader is back on their row', async (page) => {
    await page.addStyleTag({ content: '.flat { height: 2px !important }' })
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 60)
    // a source that fails: no more rows yet, and no blank for them either
    await setMode(page, 'fail')
    await page.evaluate(() => { const viewport = document.querySelector('#viewport'); viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 900 })
    await frames(page, 20)
    const before = await topRow(page)
    const cut = await page.evaluate(async (index) => {
      const viewport = document.querySelector('#viewport'), wanted = viewport.scrollTop
      window.rig.mode = 'ok'
      let at = wanted
      viewport.addEventListener('scroll', () => { at = Math.min(at, viewport.scrollTop) }, { capture: true })
      for (const row of viewport.querySelectorAll('.windowed-scroller-row')) if (Number(row.dataset.index) > index) row.firstElementChild.classList.add('flat')
      for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame)
      return { wanted, at }
    }, before.index)
    await frames(page, 60)
    const after = await topRow(page)
    return { pass: cut.at < cut.wanted - 1 && before.index === after?.index && Math.abs(before.top - after.top) <= 1, detail: `row ${before.index} at ${before.top}, scrollTop ${cut.wanted} cut to ${cut.at}, then row ${after?.index} at ${after?.top}` }
  })

  await test('across, right to left: a jump lands its row at the right edge', async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    const landed = await sideways(page)
    return { pass: landed.first === 5000 && Math.abs(landed.firstRightGap) <= 1, detail: `first row ${landed.first}, ${landed.firstRightGap}px from the right edge` }
  }, '?axis=horizontal&dir=rtl')

  await test('rows of known size: a jump mounts the rows covering a few screens, not a fixed count', async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    const rows = await page.evaluate(() => [...document.querySelectorAll('.windowed-scroller-row')].map((row) => Number(row.dataset.index)))
    await wheel(page, 450, 350, 6)
    const after = await page.evaluate(() => document.querySelectorAll('.windowed-scroller-row').length)
    return { pass: rows.includes(5000) && rows.length <= 6 && after <= 8, detail: `rows ${rows[0]}-${rows.at(-1)} (${rows.length}); after scrolling ${after} mounted` }
  }, '?tall=1')
} finally {
  await browser.close()
  await smoothBrowser.close()
  await server.close()
}

for (const line of results) console.log(line)
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
