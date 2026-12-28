# vue-windowed-scroller

A Vue 3 list for very long, variable-height content - books, logs, search results -
that mounts only a sliding **window** of rows.

Unlike a virtualizer, rows are **real flow content**, not absolutely positioned
boxes at estimated offsets. So:

- **Jumps are exact.** `scrollToIndex(5000)` builds the window at row 5000 and sets the
  scroll from the row's measured position: one render, no drift, no settle loop.
  A jump first mounts the rows the screen shows and grows after that frame. Their sizes are not known before they
  are drawn, so their number is a guess: the viewport at the average height of the rows mounted now, times 1.5 for
  rows up to a third lower than those. Still too few, the rest is mounted before the paint.
- **The reader's place holds still.** Rows mounting above, a zoom, a font arriving, a
  width change re-wrapping text: the row (down to the very words) at the top of the
  viewport stays where it was.
- **Opening deep in the list is a normal open.** The start row is an argument
  (`initialIndex`), not a scroll after mounting at the top.
- **Rows are fetched before they mount.** Your `ensureRows(start, end)` resolves when
  the rows can be rendered; nothing is shown as a placeholder while the source keeps up. A source slower than a fast scroll shows a blank stretch (the mounted rows' average height per row being fetched), below the window only, until the rows arrive.
- **A difficult row source never leaves it stuck.** Slow, failing, never answering,
  still streaming in, shrinking: the list keeps growing as the reader pushes on, with
  one request per reader move at most - never a retry loop, never a timer.
- **The scrollbar is for the whole list,** not the mounted window: drawn beside the
  viewport like a native bar, with optional landmarks (chapter starts get enough track
  to point at) and per-row size weights for an accurate thumb.
- **Either axis.** Rows go down, or side by side (`axis="horizontal"`), right to left included.
- **Flow mode** runs rows on as paragraphs (a book's lines as running text) without
  ever re-wrapping what is on screen.

## Install

```sh
npm install vue-windowed-scroller
```

Peer dependencies: `vue` ^3.5 and `@vueuse/core` 10 to 13.

```ts
import 'vue-windowed-scroller/style.css'
```

## Use

```vue
<script setup lang="ts">
import { ref } from 'vue'
import { WindowedScroller, type WindowedScrollerApi } from 'vue-windowed-scroller'

const lines = ref<string[]>([])            // filled by ensureRows
const scroller = ref<WindowedScrollerApi>()

async function ensureRows(start: number, end: number) {
  // Fetch [start, end) if not loaded yet; reject when it cannot be had.
}
</script>

<template>
  <div style="height: 100vh">
    <WindowedScroller ref="scroller" :count="100_000" :ensure-rows="ensureRows" :initial-index="2500">
      <template #row="{ index }">
        <p>{{ lines[index] }}</p>
      </template>
    </WindowedScroller>
  </div>
</template>
```

The scroller fills its parent's height. Attributes (`class`, `tabindex`, listeners)
go to the scrolling viewport element.

## Props

| Prop | Type | |
|---|---|---|
| `count` | `number` | Rows in the list. Required. |
| `ensureRows` | `(start, end) => Promise<void>` | Resolves once rows `[start, end)` can render; rejects when they cannot. Asked for rows that do not exist yet (a list still streaming), resolve when they do or when it is known they never will. Omit when rows are always available. |
| `initialIndex` | `number` | Row the first window is built at. Read once: re-key the component to open elsewhere. |
| `initialOffsetPx` | `number` | Pixels into the start row (a saved position). Read once. |
| `pinnedIndexes` | `number[]` | Rows kept mounted (out of flow) outside the window - e.g. the ends of a text selection. |
| `rowSourceVersion` | `unknown` | Change it when row content changes under the same indexes; the window is asked for again. |
| `landmarkTiers` | `number[][]` | Section starts, coarse to fine; each gets enough scrollbar track to point at. |
| `rowWeights` | `ArrayLike<number>` | A size weight per row (e.g. character count), `count` long: a static height estimate for the scrollbar. |
| `mode` | `'rows' \| 'flow'` | `flow` runs rows on as paragraphs between landmarks. Default `rows`. |
| `rowKind` | `(index) => 'block' \| 'inline'` | Flow mode: take a row out of its paragraph. |
| `paragraphClass` | `string` | Flow mode: class for the paragraph element. |
| `thin` | `boolean` | A thin scrollbar. |
| `endPaddingEm` | `number` | Space after the last row, in em. |
| `axis` | `'vertical' \| 'horizontal'` | `horizontal` lists the rows side by side, in the viewport's writing direction (a right-to-left viewport starts at the right); the bar lies below, and a vertical wheel moves along the row while nothing scrolls across. Rows mode only. Read once. Default `vertical`. |
| `rowSizes` | `WindowedScrollerRowSizes` | Each row's exact size along the axis in px, `count` long (pages, fixed-size cards): the scrollbar goes by their sums instead of estimating, and a jump mounts only the rows that cover a few screens (tall rows: a few, not dozens). `WindowedScrollerRowSizes.of(sizes)` for a whole list; when rows come, go or change size, hand over `sizes.replaced(at, removed, added)`: it costs the rows changed, not the list. |
| `snap` | `boolean` | The viewport comes to rest with a row's start at its start (CSS scroll snapping, proximity). |
| `crossScrollbar` | `boolean` | Content wider than the viewport (taller, on a horizontal list) - a zoomed-in page - gets its own bar across while it overflows. |
| `rowIndexAttribute` | `string \| null` | The attribute each row element carries its index in (default `data-index`), to find a row from a node inside it; `null` for none, when the rows' own content uses that attribute. |

## Slots

- `row` `{ index, kind }` - one row's content. `kind` is `'inline'` for a row flowing in a paragraph (render inline content).
- `opening` - shown when a scroller created deep in its list waits a while for its start row.

## Events

- `opened` - the first window is on screen (once per scroller).
- `move(source)` - the view scrolled. `source` is `'reader'` or `'landing'` (a jump your code asked for).
- `moveend(source)` - the view stopped. Every move ends in exactly one `moveend`, including jumps that swapped rows without changing `scrollTop`.

## Methods (via template ref, `WindowedScrollerApi`)

`scrollToIndex(index, { offsetPx?, align? })` (resolves `true` when landed, `false` when superseded),
`revealIndex(index)` (nearest-edge, for keyboard highlight), `replaceRows(at, removed, inserted)`
(rows inserted/removed mid-list, e.g. a tree expanding or a paragraph split: the reader's row is held still, every other row keeps its element), `nudge(px)`,
`readFirstVisible()`, `isRowRendered(index)`, `isRowFullyVisible(index)`, `rowElement(index)`,
`isLanding()`, `renderedRange`, `scrollerElement`, `scrollbarElement`, `barTargetAt(clientY)`, `thumbRect()`.

## App-wide options

```ts
import { VueWindowedScroller } from 'vue-windowed-scroller'

app.use(VueWindowedScroller, {
  onBarHover: (viewport) => { /* e.g. reveal scrollbars hidden until used */ },
  barHoverRepeatMs: 400,           // onBarHover repeats while the pointer stays on the bar
  openingIndicator: MySpinner,     // replaces the built-in spinner
})
```

Rendering into a popup window that shares the page's script? Call
`provideScrollerHostWindow(popup)` in the component that renders there; scrollers below
it then listen, measure and observe in that window.

## Theming

The scrollbar thumb is `--windowed-scroller-color` (default: the text colour) at 30%,
45% on hover and 60% while pressed. Or set `--bar-thumb`, `--bar-thumb-hover` and
`--bar-thumb-active` directly. `--bar-glide-ms` sets the thumb's glide (default 220ms).

## Development

```sh
npm test            # unit tests
npm run test:e2e    # the real component in headless Chromium, against a slow / failing / hanging / shrinking row source
npm run build
```

## License

MIT
