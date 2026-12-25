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
const browser = await chromium.launch({ headless: true, executablePath: process.env.SCROLLER_BROWSER || undefined, args: ['--disable-smooth-scrolling'] })
// with the browser's own smooth scrolling, for the tests of it
const smoothBrowser = await chromium.launch({ headless: true, executablePath: process.env.SCROLLER_BROWSER || undefined })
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

  // Rows inserted and removed as an editor does it (an Enter, a join): the rows after them keep their elements, only their index moves
  for (const [kind, query] of [['rows', '?named=1'], ['flowing rows', '?named=1&flow=1']]) await test(`${kind} inserted and removed: only the new rows are drawn, every other keeps its element`, async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    return page.evaluate(async (isFlow) => {
      const { rig } = window, viewport = document.querySelector('#viewport')
      const patched = () => new Promise((resolve) => setTimeout(resolve))
      const rowsNow = () => new Map([...viewport.querySelectorAll('.windowed-scroller-row')].map((row) => [Number(row.textContent.match(/\d+/)[0]), row]))
      const wrongAt = (rows) => [...rows].find(([name, row]) => rig.names[Number(row.dataset.index)] !== name)
      let state = 7
      const random = (n) => { state = (Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return Math.floor(state / 2 ** 32 * n) }
      const inView = () => { const box = viewport.getBoundingClientRect(); return [...viewport.querySelectorAll('.windowed-scroller-row:not(.pinned-out-of-window)')].find((row) => row.getBoundingClientRect().bottom > box.top + 1) }
      let kept = 0, drawn = 0
      for (let i = 0; i < 300; i++) {
        const before = rowsNow(), indexes = [...before.values()].map((row) => Number(row.dataset.index)).sort((a, b) => a - b)
        const shown = inView(), shownIndex = Number(shown.dataset.index), top = shown.getBoundingClientRect().top
        const at = shownIndex + 1 + random(Math.max(1, indexes.at(-1) - shownIndex)) - (random(3) === 0 ? 30 : 0), kindOf = random(4)
        if (random(5) === 0) { rig.pin(indexes[random(indexes.length)]); await patched() }
        const mutated = new Set()
        const observer = new MutationObserver((records) => { for (const record of records) for (const node of [...record.addedNodes]) mutated.add(node) })
        observer.observe(viewport, { childList: true, subtree: true, characterData: true })
        const [removed, inserted] = [[0, 1], [1, 0], [0, 3], [2, 1]][kindOf]
        rig.splice(at, removed, inserted)
        await patched()
        observer.disconnect()
        const after = rowsNow(), wrong = wrongAt(after)
        if (wrong) return { pass: false, detail: `step ${i}: row ${wrong[0]} stands at ${wrong[1].dataset.index}` }
        for (const [name, row] of after) {
          if (before.has(name)) { if (before.get(name) !== row) return { pass: false, detail: `step ${i}: row ${name} drawn again (${removed} at ${at} became ${inserted})` }; kept++ }
          else drawn++
        }
        if (shown.isConnected && shownIndex < at && Math.abs(shown.getBoundingClientRect().top - top) > 1) return { pass: false, detail: `step ${i}: the reader's row moved ${shown.getBoundingClientRect().top - top}px` }
        const names = new Set(after.keys())
        if (!isFlow && !names.has(rig.names[Number(inView().dataset.index)])) return { pass: false, detail: `step ${i}: nothing shown` }
        for (const index of rig.pinned()) if (!names.has(rig.names[index])) return { pass: false, detail: `step ${i}: the pinned row is gone` }
        if (i % 40 === 39) { await rig.scrollToIndex(1000 + random(8000)); await patched() }
      }
      return { pass: true, detail: `300 changes: ${kept} rows kept, ${drawn} drawn` }
    }, query.includes('flow'))
  }, query)

  await test('1,000 rows inserted one by one at the same place: the rows mounted stay bounded', async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    return page.evaluate(async () => {
      const { rig } = window, viewport = document.querySelector('#viewport'), mounted = () => viewport.querySelectorAll('.windowed-scroller-row').length
      const before = mounted(), box = viewport.getBoundingClientRect()
      const shown = [...viewport.querySelectorAll('.windowed-scroller-row')].filter((row) => row.getBoundingClientRect().top >= box.top)
      const reader = shown[0], top = reader.getBoundingClientRect().top, at = Number(shown[2].dataset.index)
      let most = before
      for (let i = 0; i < 1000; i++) {
        rig.splice(at, 0, 1)
        await new Promise((resolve) => setTimeout(resolve))
        most = Math.max(most, mounted())
      }
      const moved = Math.abs(reader.getBoundingClientRect().top - top)
      return { pass: most <= before + 60 && reader.isConnected && moved <= 1, detail: `${before} rows before, at most ${most}, ${mounted()} after; the reader's row moved ${moved}px` }
    })
  }, '?named=1')

  await test('two changes before one patch, the second of 400 rows above the reader: the reader keeps their row', async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 10)
    // the rows above are there to change once the reader has moved down among them
    await wheel(page, 300, 300, 2)
    return page.evaluate(async () => {
      const { rig } = window, viewport = document.querySelector('#viewport')
      const told = []
      for (const first of [1, 40]) {
        const box = viewport.getBoundingClientRect(), rows = [...viewport.querySelectorAll('.windowed-scroller-row')].sort((a, b) => a.dataset.index - b.dataset.index)
        const reader = rows.find((row) => row.getBoundingClientRect().bottom > box.top + 1), top = reader.getBoundingClientRect().top
        const at = Number(reader.dataset.index) - 3
        rig.splice(at, 0, first)
        rig.splice(at, 0, 400)
        await new Promise((resolve) => setTimeout(resolve, 50))
        const moved = reader.isConnected ? Math.abs(reader.getBoundingClientRect().top - top) : null
        told.push(moved)
      }
      return { pass: told.every((moved) => moved !== null && moved <= 1), detail: `the reader's row moved ${told.map((moved) => moved === null ? '(gone)' : `${moved}px`).join(', ')}` }
    })
  }, '?named=1')

  // Another view's edits far above (and below) the rows shown: the same rows, no row asked for, the reader's place kept
  await test('rows come and go wholly above and below the window: its rows stay and none is asked for', async (page) => {
    await page.evaluate(() => window.rig.scrollToIndex(5000))
    await frames(page, 20)
    return page.evaluate(async () => {
      const { rig } = window, viewport = document.querySelector('#viewport'), rows = () => [...viewport.querySelectorAll('.windowed-scroller-row')]
      const before = rows(), names = before.map((row) => row.textContent), asked = rig.requests
      const reader = before.find((row) => row.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top + 1), top = reader.getBoundingClientRect().top
      for (let i = 0; i < 300; i++) {
        rig.splice(i % 2 ? 9000 : 10, i % 3 === 2 ? 1 : 0, i % 3 === 2 ? 0 : 1)
        if (i % 4) await new Promise((resolve) => setTimeout(resolve))
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      const after = rows(), wrong = after.find((row, i) => row !== before[i] || row.textContent !== names[i] || `row ${rig.names[Number(row.dataset.index)]}` !== names[i].trim())
      const moved = Math.abs(reader.getBoundingClientRect().top - top)
      return { pass: after.length === before.length && !wrong && moved <= 1 && rig.requests === asked,
        detail: `${before.length} rows -> ${after.length}, ${wrong ? `row at ${wrong.dataset.index} is another` : 'all the same'}, ${rig.requests - asked} asks, moved ${moved}px` }
    })
  }, '?named=1')
  await test('rows come and go while a jump asks for its rows: it lands on its row', async (page) => {
    const told = await page.evaluate(async () => {
      const { rig } = window, viewport = document.querySelector('#viewport'), told = []
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const first = () => { const box = viewport.getBoundingClientRect(), row = [...viewport.querySelectorAll('.windowed-scroller-row')].find((one) => one.getBoundingClientRect().bottom > box.top + 1); return rig.names[Number(row.dataset.index)] }
      for (const [at, removed, inserted] of [[100, 0, 40], [100, 30, 1], [100, 0, 400]]) {
        rig.scrollToIndex(0)
        await wait(100)
        const name = rig.names[5000]
        rig.mode = 'slow'
        const landed = rig.scrollToIndex(5000)
        await wait(20)
        rig.splice(at, removed, inserted)
        await wait(40)
        rig.mode = 'ok'
        rig.release()
        const isLanded = await landed
        await wait(150)
        if (!isLanded || first() !== name) told.push(`${removed} rows became ${inserted}: row ${name} asked, row ${first()} at the top (landed ${isLanded})`)
      }
      return told
    })
    return { pass: told.length === 0, detail: told.length === 0 ? '40 in, 30 out, 400 in' : told.join('; ') }
  }, '?named=1')
  // The end of the list in view, reached by the wheel: an edit there moves nothing above it, and the rows that go are far from the view
  await test('an edit in view, in the middle of the list and at its end: the first row in view stays', async (page) => {
    const told = []
    for (const at of [5000, 9999]) {
      await page.evaluate((row) => window.rig.scrollToIndex(row), at - 60)
      await page.waitForTimeout(100)
      const box = await page.locator('#viewport').boundingBox()
      await page.mouse.move(box.x + 50, box.y + 50)
      for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(40) }
      await page.waitForTimeout(200)
      told.push(...await page.evaluate(async (at) => {
        const { rig } = window, viewport = document.querySelector('#viewport'), told = []
        const rows = () => [...viewport.querySelectorAll('.windowed-scroller-row')]
        const first = () => { const box = viewport.getBoundingClientRect(), row = rows().find((one) => one.getBoundingClientRect().bottom > box.top + 1); return { name: rig.names[Number(row.dataset.index)], top: row.getBoundingClientRect().top - box.top, index: Number(row.dataset.index) } }
        const isAtEnd = viewport.scrollTop >= viewport.scrollHeight - viewport.clientHeight - 1
        if (at === 9999 && !isAtEnd) told.push('not at the end: the test proves nothing')
        for (const [name, removed, inserted] of [['Enter', 1, 2], ['Enter again', 0, 1], ['paste', 0, 40]]) {
          const before = first(), tops = new Map(rows().map((row) => [row, row.getBoundingClientRect().bottom - viewport.getBoundingClientRect().top]))
          rig.splice(before.index + 5, removed, inserted)
          await new Promise((resolve) => setTimeout(resolve, 60))
          const now = first(), kept = new Set(rows())
          const near = [...tops].filter(([row, bottom]) => !kept.has(row) && bottom > -viewport.clientHeight && bottom < viewport.clientHeight).length
          if (now.name !== before.name || Math.abs(now.top - before.top) > 1) told.push(`${at} ${name}: row ${before.name} at ${before.top} became row ${now.name} at ${now.top}`)
          if (near > removed) told.push(`${at} ${name}: ${near} rows less than a screen above or in view went`)
        }
        // a new row drawn first and tall only later (its text read from the file), below the reader and at the end: nothing above it moves
        // (nothing at first: the view still counts as at the end when the row comes)
        if (at === 9999) { viewport.scrollTop = viewport.scrollHeight; await new Promise((resolve) => setTimeout(resolve, 200)) }
        const before = first()
        rig.splice(before.index + 5, 0, 1)
        await Promise.resolve()
        await new Promise((resolve) => queueMicrotask(resolve))
        const grown = rows().find((row) => Number(row.dataset.index) === before.index + 5)
        grown.firstElementChild.style.height = '0px'
        if (at === 9999 && viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight - 1) told.push('not at the end as the row comes: the test proves nothing')
        await new Promise((resolve) => setTimeout(resolve, 60))
        for (const px of [40, 90]) {
          grown.firstElementChild.style.height = `${px}px`
          await new Promise((resolve) => setTimeout(resolve, 60))
          const now = first()
          if (now.name !== before.name || Math.abs(now.top - before.top) > 1) told.push(`${at} a new row grown to ${px}: row ${before.name} at ${before.top} became row ${now.name} at ${now.top}`)
        }
        return told
      }, at))
    }
    return { pass: told.length === 0, detail: told.length === 0 ? 'Enter twice, a paste of 40 and a new row that grows, at both' : told.slice(0, 3).join('; ') }
  }, '?named=1')

  // A scroll, or a jump, in the same tick as a change above: both stand
  await test('a scroll and a change above the reader in one tick, in either order: the scroll stays', async (page) => page.evaluate(async () => {
    const { rig } = window, viewport = document.querySelector('#viewport')
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const readerNow = () => { const box = viewport.getBoundingClientRect(), row = [...viewport.querySelectorAll('.windowed-scroller-row')].find((one) => one.getBoundingClientRect().bottom > box.top + 1); return { row, name: rig.names[Number(row.dataset.index)], index: Number(row.dataset.index), top: row.getBoundingClientRect().top - box.top } }
    const told = []
    let state = 3
    const random = (n) => { state = (Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return Math.floor(state / 2 ** 32 * n) }
    for (let i = 0; i < 120; i++) {
      await rig.scrollToIndex(2000 + random(5000))
      await wait(20)
      const start = readerNow(), isScrollFirst = i % 2 === 0, by = 300 + random(500)
      const change = () => rig.splice(start.index - 1 - random(5), random(3) === 0 ? 1 : 0, 1 + random(250))
      let wanted
      if (isScrollFirst) { viewport.scrollTop += by; wanted = readerNow(); change() } else { change(); viewport.scrollTop += by; const box = viewport.getBoundingClientRect(); const row = [...viewport.querySelectorAll('.windowed-scroller-row')].find((one) => one.getBoundingClientRect().bottom > box.top + 1); wanted = { row, name: Number(row.textContent.match(/\d+/)[0]), top: row.getBoundingClientRect().top - box.top } }
      await wait(40)
      const now = readerNow()
      if (now.name !== wanted.name || Math.abs(now.top - wanted.top) > 1) told.push(`${isScrollFirst ? 'scroll first' : 'change first'}: row ${wanted.name} at ${Math.round(wanted.top)} became row ${now.name} at ${Math.round(now.top)}`)
    }
    return { pass: told.length === 0, detail: told.length === 0 ? '120 of 120' : `${told.length} of 120 undone: ${told.slice(0, 3).join('; ')}` }
  }), '?named=1')

  // (the scroll's own event comes a frame later: the row's new height is seen before it)
  await test('a caret brought into view in the frame a row outside it grows: the view stays where it was brought', async (page) => page.evaluate(async () => {
    const { rig } = window, viewport = document.querySelector('#viewport')
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), told = []
    const shown = () => { const box = viewport.getBoundingClientRect(); return [...viewport.querySelectorAll('.windowed-scroller-row')].find((one) => one.getBoundingClientRect().bottom > box.top + 1) }
    for (let i = 0; i < 40; i++) {
      await rig.scrollToIndex(300 + i * 50)
      await wait(40)
      const top = shown(), by = (i % 2 ? -1 : 1) * (300 + i * 5), taller = by > 0 ? top.previousElementSibling : top.nextElementSibling
      let row, was
      await new Promise((resolve) => requestAnimationFrame(() => {
        viewport.scrollTop += by
        row = shown()
        was = row.getBoundingClientRect().top
        taller.firstElementChild.style.height = '90px'
        resolve()
      }))
      await wait(60)
      const now = row.isConnected ? row.getBoundingClientRect().top : NaN
      if (!(Math.abs(now - was) <= 1)) told.push(`by ${by}: moved ${Math.round(now - was)} px`)
      taller.firstElementChild?.style.removeProperty('height')
    }
    return { pass: told.length === 0, detail: told.length === 0 ? '40 of 40' : `${told.length} of 40 put back: ${told.slice(0, 3).join('; ')}` }
  }))

  await test('a change and a jump in one tick: the jump lands on its row', async (page) => page.evaluate(async () => {
    const { rig } = window, viewport = document.querySelector('#viewport')
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const told = []
    let state = 9
    const random = (n) => { state = (Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return Math.floor(state / 2 ** 32 * n) }
    for (let i = 0; i < 192; i++) {
      await rig.scrollToIndex(2000 + random(5000))
      await wait(15)
      const first = Number([...viewport.querySelectorAll('.windowed-scroller-row')][30].dataset.index)
      rig.splice(first + random(40) - 20, random(4), random(60))
      const target = first + random(80) - 40
      const said = await rig.scrollToIndex(target)
      await wait(20)
      const row = viewport.querySelector(`.windowed-scroller-row[data-index="${target}"]`), at = row ? Math.round(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top) : null
      if (said !== true || at === null || Math.abs(at) > 1) told.push(`row ${target}: said ${said}, at ${at}`)
    }
    return { pass: told.length === 0, detail: told.length === 0 ? '192 of 192' : `${told.length} of 192: ${told.slice(0, 3).join('; ')}` }
  }), '?named=1')

  // The end of the list deleted under the reader, in every order the changes can come before one patch
  for (const isRevealed of [false, true]) await test(`the reader at the end, the rows there deleted: the last rows are shown${isRevealed ? ', the caret revealed' : ''}`, async (page) => page.evaluate(async (reveals) => {
    const { rig } = window, viewport = document.querySelector('#viewport')
    const told = []
    const cases = [['the tail goes', [[0.75, 0.25, 0]]], ['the tail goes and one row comes', [[0.75, 0.25, 0.0001]]], ['the tail goes and comes back', [[0.75, 0.25, 0], [0.75, 0, 0.25]]],
      ['the tail goes, another comes shorter', [[0.75, 0.25, 0], [0.75, 0, 0.1]]], ['all but the first row goes', [[0.0001, 0.9999, 0]]], ['the end goes in two', [[0.9, 0.1, 0], [0.5, 0.4, 0]]]]
    for (const [name, changes] of cases) {
      const count = rig.names.length < 5000 ? (rig.splice(rig.names.length, 0, 10000 - rig.names.length), 10000) : rig.names.length
      await new Promise((resolve) => setTimeout(resolve, 50))
      await rig.scrollToIndex(count - 1)
      await new Promise((resolve) => setTimeout(resolve, 50))
      for (const [at, removed, inserted] of changes) {
        const from = Math.max(1, Math.round(at * count))
        rig.splice(from, Math.min(rig.names.length - from, Math.round(removed * count)), Math.round(inserted * count))
      }
      if (reveals) void rig.scrollToIndex(Math.max(0, Math.min(rig.names.length, Math.round(changes.at(-1)[0] * count)) - 1))
      await new Promise((resolve) => setTimeout(resolve, 150))
      const box = viewport.getBoundingClientRect()
      const rows = [...viewport.querySelectorAll('.windowed-scroller-row')], shown = rows.filter((row) => row.getBoundingClientRect().bottom > box.top && row.getBoundingClientRect().top < box.bottom)
      const wrong = rows.find((row) => rig.names[Number(row.dataset.index)] !== Number(row.textContent.match(/\d+/)?.[0]))
      const covered = shown.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0)
      if (wrong || shown.length === 0 || (rig.names.length > 100 && covered < box.height - 2)) told.push(`${name}: ${rows.length} rows, ${shown.length} in view over ${Math.round(covered)} of ${Math.round(box.height)}px${wrong ? `, row ${wrong.dataset.index} wrong` : ''}`)
    }
    return { pass: told.length === 0, detail: told.join('; ') || `${cases.length} cases, the view covered in each` }
  }, isRevealed), '?named=1')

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
      for (const row of viewport.querySelectorAll('.windowed-scroller-row')) if (Number(row.dataset.index) > index) row.firstElementChild.classList.add('flat')
      const at = viewport.scrollTop                       // read now: the list puts it back within the frame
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
