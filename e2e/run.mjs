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
const browser = await chromium.launch({ headless: true, executablePath: process.env.SCROLLER_BROWSER || undefined })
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

async function test(name, body, query = '') {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  try {
    await page.goto(url + query)
    await page.waitForFunction(() => document.querySelectorAll('.windowed-scroller-row').length > (location.search.includes('tall=1') ? 1 : 5), null, { timeout: 30000 })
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

try {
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
  await server.close()
}

for (const line of results) console.log(line)
console.log(failed ? `${failed} FAILED` : 'all passed')
process.exit(failed ? 1 : 0)
