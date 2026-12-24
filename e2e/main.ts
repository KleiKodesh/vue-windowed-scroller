// The e2e page: the real component over a row source the test drives by hand.
import { createApp, h, ref } from 'vue'
import { WindowedScroller, type WindowedScrollerApi } from '../src/index'

type Mode = 'ok' | 'fail' | 'hang' | 'slow'
const count = ref(10_000)
const scroller = ref<WindowedScrollerApi>()
const held: (() => void)[] = []
const rig = {
  mode: 'ok' as Mode,
  requests: 0,
  /** Reader moves the scroller reported (its 'move' event): a scroll it took for the reader's, which fills the window. */
  moves: 0,
  /** Answers every request held in 'slow' mode. */
  release() { for (const resolve of held.splice(0)) resolve() },
  setCount(value: number) { count.value = value },
  scrollToIndex: (index: number) => scroller.value!.scrollToIndex(index),
}
;(window as unknown as { rig: typeof rig }).rig = rig

function ensureRows(): Promise<void> {
  rig.requests++
  if (rig.mode === 'fail') return Promise.reject(new Error('rows unavailable'))
  if (rig.mode === 'hang') return new Promise(() => {})
  if (rig.mode === 'slow') return new Promise((resolve) => { held.push(resolve) })
  return Promise.resolve()
}

// ?axis=horizontal&dir=rtl: the rows side by side, starting at the right
const query = new URLSearchParams(location.search)
const axis = query.get('axis') === 'horizontal' ? 'horizontal' : 'vertical'
const dir = query.get('dir') ?? 'ltr'
// ?tall=1: rows of page height, their exact sizes given (rowSizes)
const isTall = query.get('tall') === '1'
// ?lines=1: paragraphs of 1 to 90 lines, no size told
const isLines = query.get('lines') === '1'
const extent = (index: number) => isTall ? 900 + (index % 3) * 100 : isLines ? 20 * (1 + (index * 37) % 90) : 24 + (index % 5) * 8
const rowSizes = isTall ? Float64Array.from({ length: count.value }, (_, index) => extent(index)) : undefined

createApp({
  render: () =>
    h(WindowedScroller, { ref: scroller, count: count.value, ensureRows, axis, dir, rowSizes, tabindex: 0, id: 'viewport', onMove: () => { rig.moves++ } }, {
      row: ({ index }: { index: number }) => h('div', { style: axis === 'horizontal' ? `width:${extent(index) * 3}px;height:200px` : `height:${extent(index)}px` }, `row ${index}`),
    }),
}).mount('#app')
