<script setup lang="ts">
/**
 * A long-list scroller that mounts only a sliding WINDOW of rows, in normal document
 * flow, with its own index-based scrollbar beside the viewport.
 *
 * THE MODEL — read this before changing anything here or in a caller:
 *
 *   1. The scroller shows "the rows from index N". That is all it knows. The top of
 *      the list is not special: row 0 and row 5000 are the same kind of window.
 *   2. So WHERE TO OPEN IS AN ARGUMENT (`initialIndex`, `initialOffsetPx`), given
 *      when the scroller is created. The first window is built there. The list is
 *      never shown at the top first and then moved.
 *   3. A caller that does not know its start row yet does not create the scroller
 *      yet (`v-if`). The scroller never waits for a position to "arrive".
 *   4. Rows that do not exist yet are the ROW SOURCE's business, not the caller's: the
 *      scroller asks `ensureRows` for its start row like for any other, and a list
 *      still streaming in answers when the row has arrived. A caller never holds the
 *      scroller back "until the row is loaded".
 *   5. Going elsewhere later is `scrollToIndex`: it builds the window at that row.
 *      Exact, one render, resolves when the row is in the DOM.
 *   6. Therefore there is no opening phase, no settling, no retry, no "did the
 *      reader move first?" guard — in the scroller or around it. Code of that kind
 *      is a leftover of the virtualizer we used before; delete it, do not extend it.
 *
 * Why not a virtualizer: a virtualizer positions every row absolutely from an
 * ESTIMATED height and corrects as rows get measured, so a jump lands on a guess and
 * then drifts while the real heights arrive — every consumer ends up with a settle
 * loop, and opening at a row means "mount at the top, then scroll". Here rows are
 * real flow content: a window is built at its target and the scroll is set from the
 * row's measured position, exactly and once. When rows above the viewport change
 * height (a zoom, a font swap, the window growing) the reader's row is held in
 * place — see useWindowedScrollerWindow.
 *
 * The viewport is a native scroll container with its own scrollbar hidden; wheel,
 * touch, PageUp/PageDown and the arrows are the browser's own. Only Home/End need
 * help, as they must reach rows that are not mounted. The scrollbar the reader sees
 * is drawn beside the viewport in the native bar's image and represents the whole
 * list: estimated heights outside the window, real ones inside it
 * (WindowedScrollerBar.vue, useWindowedScrollerBarMapping).
 *
 * Rows are asked for (`ensureRows`) before a range is mounted, so nothing is ever
 * rendered as a placeholder. Only a source slower than a fast scroll shows a blank stretch above or below the window meanwhile.
 *
 * `pinnedIndexes` keeps rows mounted outside the window, out of flow and clipped —
 * the two ends of a text selection, so a native Range keeps its boundary text nodes.
 *
 * FLOW MODE (`mode="flow"`): rows run on as spans of one paragraph instead of a
 * block each, the stretch between two landmarks being the paragraph. Prepending
 * words to a paragraph would re-wrap the lines on screen, so the window's top edge
 * only ever moves by whole paragraphs — never seams, never a re-wrap. A stretch
 * too long to be one paragraph keeps a block per row: windowedScrollerFlowPlan.ts.
 * The caller's `rowKind` can still make a row within a stretch a block (an empty
 * line, a centred one), and its slot renders inline content for an `inline` row.
 *
 * Attributes fall through to the viewport (`tabindex`, data-*, style, native
 * listeners), so the caller treats it as the scroll element it is.
 *
 * AXIS (`axis="horizontal"`): the rows stand side by side and the list scrolls sideways - in
 * the viewport's writing direction, so a right-to-left viewport starts at the right. Every
 * measurement goes through windowedScrollerAxis.ts, so the window, the anchor and the bar work
 * the same; the bar lies below the viewport, and a vertical wheel moves along the row while
 * the rows fit the viewport's height. Flow mode is vertical only.
 *
 * ACROSS the axis the content may be wider (taller) than the viewport - a zoomed-in page:
 * that is plain native scrolling, with a bar of its own drawn across while it overflows.
 *
 * `rowSizes` gives each row's exact size when the list knows it (pages, fixed-size cards):
 * the bar is exact instead of estimated. `snap` makes the viewport come to rest at a row's
 * start (CSS scroll snapping, proximity).
 */
import { useScrollerHostWindow, useScrollerOptions } from './config'
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, ref, shallowRef, watch, type ComponentPublicInstance } from 'vue'
import { useEventListener } from '@vueuse/core'
import { useElementResizeObserver } from './useElementResizeObserver'
import { createScrollAxis, type WindowedScrollerAxis } from './windowedScrollerAxis'
import WindowedScrollerBar from './WindowedScrollerBar.vue'
import { useWindowedScrollerWindow } from './useWindowedScrollerWindow'
import { useWindowedScrollerBarMapping } from './useWindowedScrollerBarMapping'
import { buildFlowPlan, ROWS_PLAN } from './windowedScrollerFlowPlan'
import type { WindowedScrollerRowSizes } from './windowedScrollerRowSizes'
import type {
  WindowedScrollerBarTarget,
  WindowedScrollerMoveSource,
  WindowedScrollerRevealOptions,
  WindowedScrollerRowKind,
  WindowedScrollerRowVisibilityOptions,
  WindowedScrollerThumbRect,
  WindowedScrollerScrollToOptions,
  WindowedScrollerVisibleRow,
} from './windowedScrollerTypes'

defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    count: number
    pinnedIndexes?: number[]
    /**
     * The row the FIRST window is built at (0 when omitted). An argument of the
     * scroller's creation, read once at setup and never watched: create the scroller
     * only once the start row is known (`v-if`), and re-key it to open elsewhere from
     * scratch. Jumps within a live scroller go through scrollToIndex. See "The first
     * window" below.
     */
    initialIndex?: number
    /** Pixels into the start row — a saved offset. Read once, with `initialIndex`. */
    initialOffsetPx?: number
    /**
     * Resolves once the rows of [start, end) can be rendered. The scroller asks
     * before it mounts a range — the first window, a jump or an extension — so a row
     * never appears without its content and a window renders exactly once. Asked for
     * rows that do not exist YET (a list still streaming in, asked for its start row),
     * it resolves when they do, or when it is known they never will - for the start
     * row and for a scrollToIndex past `count` alike. Resolve from a post-flush watcher
     * (or later), so `count` has reached the scroller by then. Omit when the rows are
     * always available.
     */
    ensureRows?: (start: number, end: number) => Promise<void>
    /**
     * Changes when the rows' CONTENT changes under the same indexes (a text
     * version swap). The mounted window is asked for again, and each row
     * re-renders as its new content arrives, held in place.
     */
    rowSourceVersion?: unknown
    /**
     * Row indexes where the list's sections start, in tiers from coarse to fine (a
     * book's TOC levels). The scrollbar gives each section start a minimum span of
     * track so it can be pointed at, taking as many tiers as fit — see
     * windowedScrollerTrackMap.ts.
     */
    landmarkTiers?: number[][]
    /**
     * A size weight per row — a text line's character count — when the list has
     * them. Gives the scrollbar a STATIC per-row height estimate (weight over the
     * measured weight-per-visual-line) instead of one moving average, so the thumb
     * and a drag's landing reflect where a row really is. Must be `count` long to
     * be used; otherwise, or when omitted, the bar estimates from measured rows.
     */
    rowWeights?: ArrayLike<number>
    /**
     * Flow mode, for a list that does not hold every row's weight: a stretch's weight
     * (rows `[start, end)` between two landmarks) when known, else null. An unknown stretch
     * stays a block per row (never a giant paragraph); the list fetches the weight on demand
     * (it learns which from these calls) and bumps `stretchWeightsRevision` when it lands.
     * Ignored when `rowWeights` covers every row.
     */
    stretchWeight?: (start: number, end: number) => number | null
    /** Bumped by the list when stretch weights arrive: the block plan is rebuilt. */
    stretchWeightsRevision?: number
    /** `flow` runs rows on as paragraphs — see the file comment. `rows` (default) is a block per row. */
    mode?: 'rows' | 'flow'
    /**
     * Flow mode: a row's own kind, read for mounted rows only (it may need the
     * row's content). `block` takes a row out of its paragraph; `inline` (default)
     * lets it flow. Rows outside a flowing stretch are blocks regardless.
     */
    rowKind?: (index: number) => WindowedScrollerRowKind
    /** Flow mode: class(es) for the paragraph element holding a run of inline rows — the caller's column look. */
    paragraphClass?: string
    /** A thin scrollbar (as `scrollbar-width: thin`): narrower gutter, thumb and arrows. */
    thin?: boolean
    /** Empty space after the last row, in em (relative to the list's font size), so the end of the list can scroll clear of the viewport's edge. Only present while the last row is mounted. */
    endPaddingEm?: number
    /**
     * The axis the rows are listed along: `vertical` (default) or `horizontal`, side by side in the viewport's
     * writing direction. Read once: re-key the scroller to change it.
     */
    axis?: WindowedScrollerAxis
    /**
     * Each row's exact size along the axis, in px, `count` long, when the list knows it (pages, fixed-size
     * cards): the scrollbar goes by their sums instead of estimating. A whole list: `WindowedScrollerRowSizes.of(sizes)`;
     * rows that came, went or changed size: the object `replaced` gives, which costs the rows changed.
     */
    rowSizes?: WindowedScrollerRowSizes
    /** The viewport comes to rest with a row's start at its start (scroll snapping, proximity). */
    snap?: boolean
    /**
     * Content wider (taller, on a horizontal list) than the viewport - a zoomed-in page - gets a bar of its own across
     * the viewport while it overflows. Without it the overflow still scrolls (touch, Shift + wheel), barless.
     */
    crossScrollbar?: boolean
    /**
     * The attribute each row element carries its index in (default `data-index`), for code that finds a row from a node
     * inside it; null for none - rows whose own content uses that attribute for something else.
     */
    rowIndexAttribute?: string | null
  }>(),
  { pinnedIndexes: () => [], mode: 'rows' },
)

const emit = defineEmits<{
  /**
   * The first window is on screen, at the start row. Emitted once per scroller,
   * whatever the start row (0 included). Emitted even if nothing could be mounted
   * (its rows could not be had, or a jump superseded it), so listeners null-check
   * what they touch.
   */
  opened: []
  /**
   * The scroller has stopped moving. Each way it moves ends in exactly one known
   * place: a native scroll (wheel, touch, keys) at the viewport's `scrollend`; one of
   * its own landings (a jump, Home/End, a far bar seek) when the landing finishes -
   * even when it swapped the rows without changing scrollTop, which fires nothing
   * native; a held bar (drag, track hold) at release.
   *
   * `source` says who moved it: 'reader' (wheel, touch, keys incl. Home/End, the
   * bar and its far seeks) or 'landing' (a landing code asked for: scrollToIndex,
   * the first window).
   */
  moveend: [source: WindowedScrollerMoveSource]
  /**
   * The view scrolled - one per native scroll event, after the scroller has taken the
   * new position in (its bar and thumb are already there). `source` follows moveend's
   * rule: 'reader' for the reader's own scrolling (the bar and its far seeks, Home/End
   * included), 'landing' while one of the scroller's landings moves it. The scroller's
   * own holds (a zoom or re-wrap keeping the reader's row still) are not moves and do
   * not report. A run of moves always ends in one moveend.
   */
  move: [source: WindowedScrollerMoveSource]
}>()

const viewportElement = ref<HTMLElement | null>(null)
const contentElement = ref<HTMLElement | null>(null)
const barReference = ref<InstanceType<typeof WindowedScrollerBar> | null>(null)

// The axis is an argument of the scroller's creation, like the start row.
const scrollAxis = createScrollAxis(props.axis ?? 'vertical')
const isHorizontal = scrollAxis.isHorizontal
/** The viewport reads right to left: a horizontal list starts at the right; a vertical one's cross bar does. */
const isRightToLeft = ref(false)
function readDirection() {
  const viewport = viewportElement.value
  if (!viewport) return
  const rightToLeft = viewport.ownerDocument.defaultView?.getComputedStyle(viewport).direction === 'rtl'
  isRightToLeft.value = rightToLeft
  scrollAxis.isRightToLeft = isHorizontal && rightToLeft
}

/**
 * Every mounted row's identity: a number that goes with the row when rows are inserted or removed before it (`replaceRows`), so its
 * element is kept and only its index changes. VS Code keeps the lines after an inserted one the same way (viewLayer.ts
 * RenderedLinesCollection.onLinesInserted: the line objects and their DOM nodes stay, their numbers shift). Keyed by the index alone,
 * every row below the change would be handed its neighbour's content. Holds the mounted rows only (`forgetUnmountedRows`).
 */
const rowIds = new Map<number, number>()
let nextRowId = 0
/** Bumped when rows changed place: the groups are made again even where the window's edges stayed. */
const rowIdsVersion = shallowRef(0)
function rowId(index: number): number {
  let id = rowIds.get(index)
  if (id === undefined) rowIds.set(index, (id = nextRowId++))
  return id
}
/** The mounted rows' elements by row id: a row leaving takes only its own out, whatever row has its index by then. */
const rowElements = new Map<number, HTMLElement>()
function setRowElement(id: number, element: Element | ComponentPublicInstance | null) {
  if (element) rowElements.set(id, element as HTMLElement)
  else rowElements.delete(id)
}
/** The row element's index attribute (rowIndexAttribute). */
function rowIndexAttributes(index: number): Record<string, number> {
  const name = props.rowIndexAttribute === undefined ? 'data-index' : props.rowIndexAttribute
  return name ? { [name]: index } : {}
}

function rowElement(index: number): HTMLElement | null {
  const id = rowIds.get(index)
  return id === undefined ? null : rowElements.get(id) ?? null
}

// The block plan: which rows flow and where the blocks are. Rebuilt only when
// the list changes shape — the window composable and the bar read it per call.
const flowPlan = computed(() => {
  void props.stretchWeightsRevision
  return props.mode === 'flow' && !isHorizontal
    ? buildFlowPlan(props.count, props.landmarkTiers ?? [], props.rowWeights, props.stretchWeight)
    : ROWS_PLAN
})

function rowKind(index: number): WindowedScrollerRowKind {
  if (!flowPlan.value.isFlowRow(index)) return 'block'
  return props.rowKind?.(index) ?? 'inline'
}

/** The view is moving: a scroll was seen and its scrollend not yet. */
let isMoving = false

const {
  windowStart,
  windowEnd,
  placeholderBottomPx,
  placeholderTopPx,
  isRowInWindow,
  clampToCount,
  replaceRows: replaceWindowRows,
  findRowIndexAt,
  rememberAnchor,
  holdAnchor,
  holdAnchorThroughCut,
  holdAnchorThroughScroll,
  holdAnchorThroughLayout,
  viewScrolled,
  takeOwnScroll,
  whenExtended,
  landAt,
  cancelLanding,
  refreshRows,
  snapToBlocks,
  fill,
  trimAtRest,
} = useWindowedScrollerWindow({
  count: () => props.count,
  viewport: () => viewportElement.value,
  rowElement,
  ensureRows: (start, end) => props.ensureRows?.(start, end) ?? Promise.resolve(),
  blockRange: (index) => flowPlan.value.blockRange(index),
  axis: scrollAxis,
  rowSize: (index) => (props.rowSizes && props.rowSizes.length === props.count && index < props.count ? props.rowSizes.sizeAt(index) : null),
  isMoving: () => isMoving,
  readerPushedAt: () => isBarPressed ? performance.now() : pushedAt,
})

const renderedRange = computed(() => ({ start: windowStart.value, end: windowEnd.value }))

/**
 * Everything mounted, as DOM groups in index order: a block row stands alone; a run
 * of inline rows shares one paragraph element. ONE keyed list, pinned rows included,
 * so a row trimmed out of the window but pinned keeps its very element (and the
 * text node a selection's Range sits on): a block row by its id (rowId), a flowing row
 * inside a pinned paragraph keyed like the paragraph it left.
 *
 * A paragraph is keyed by its first row. The window's top moves by whole blocks,
 * so that row never changes while the paragraph is mounted: it keeps its spans as
 * it grows at its end, and a paragraph prepended above is a new element — nothing
 * mounted ever re-wraps. A pinned paragraph takes the key the paragraph it left
 * had: the first row of its run, found by walking back over the inline rows.
 */
/** The first row of the inline run holding `index`, within its block. */
function runStartOf(index: number, block: number): number {
  let start = index
  while (start > block && rowKind(start - 1) === 'inline') start--
  return start
}

type RenderedGroup =
  | { kind: 'block'; key: string; id: number; index: number; pinned: boolean }
  /** `first`: the row the paragraph is keyed by. */
  | { kind: 'flow'; key: string; first: number; block: number; rows: { id: number; index: number }[]; pinned: boolean }
const renderedGroups = computed<RenderedGroup[]>(() => {
  void rowIdsVersion.value
  const start = windowStart.value
  const end = windowEnd.value
  const pinned = [...new Set(props.pinnedIndexes)]
    .filter((index) => index >= 0 && index < props.count && (index < start || index >= end))
    .sort((first, second) => first - second)
  const groups: RenderedGroup[] = []
  const usedKeys = new Set<string>()
  let run: Extract<RenderedGroup, { kind: 'flow' }> | null = null
  const add = (index: number, isPinned: boolean) => {
    if (rowKind(index) !== 'inline') {
      run = null
      const id = rowId(index)
      groups.push({ kind: 'block', key: `r${id}`, id, index, pinned: isPinned })
      return
    }
    const block = flowPlan.value.blockRange(index)[0]
    if (run && run.pinned === isPinned && run.block === block) {
      run.rows.push({ id: rowId(index), index })
      return
    }
    const first = isPinned ? runStartOf(index, block) : index
    let key = `p${rowId(first)}`
    // The window's bottom may end inside a block: a pinned row further down it
    // would take the key of the window's own last paragraph.
    if (usedKeys.has(key)) key += '-pinned'
    usedKeys.add(key)
    groups.push((run = { kind: 'flow', key, first, block, rows: [{ id: rowId(index), index }], pinned: isPinned }))
  }
  for (const index of pinned) if (index < start) add(index, true)
  run = null
  for (let index = start; index < end; index++) add(index, false)
  run = null
  for (const index of pinned) if (index >= end) add(index, true)
  return groups
})
/** After a patch: the ids of the rows no longer mounted go (a paragraph's first row keeps its own: the paragraph is keyed by it). */
function forgetUnmountedRows() {
  const kept = new Set<number>()
  for (const group of renderedGroups.value) {
    if (group.kind === 'block') { kept.add(group.index); continue }
    kept.add(group.first)
    for (const row of group.rows) kept.add(row.index)
  }
  if (rowIds.size > kept.size) for (const index of rowIds.keys()) if (!kept.has(index)) rowIds.delete(index)
}

// Every patch of this component — the window changing, a row's slot content
// changing height, a zoom arriving through attrs — is bracketed so the reader's row
// ends up exactly where it was. Synchronous around the patch, so nothing (scroll
// events, resize observers, paint) ever sees an un-held layout.
onBeforeUpdate(() => {
  rememberAnchor()
})
onUpdated(() => {
  forgetUnmountedRows()
  readDirection()
  holdAnchor()
  bar.syncFromViewport()
  syncCrossBar()
})

// ── The scrollbar ──────────────────────────────────────────────────────────────

const bar = useWindowedScrollerBarMapping({
  count: () => props.count,
  viewport: () => viewportElement.value,
  windowStart,
  windowEnd,
  rowElement,
  findRowIndexAt,
  landAt: (index, align) => landOn(index, { align }, true),
  cancelLanding,
  landmarkTiers: () => props.landmarkTiers ?? [],
  rowWeights: () => props.rowWeights,
  flowPlan: () => flowPlan.value,
  rowSizes: () => props.rowSizes,
  axis: scrollAxis,
})

// ── Track hold: page to the destination named at the press ─────────────────────
//
// The hover label names the row under the pointer; pressing there and holding must
// end on THAT row. Paging toward the pointer's pixel does not: the thumb reaching
// the pointer is not that row, and each landing re-estimates the heights so the
// pixel names another row anyway. So the row is locked at the press, paged toward,
// landed on exactly once in reach — and reported as the bar's target meanwhile, so
// the label keeps naming it.

const PAGE_FRACTION = 0.875
let heldTargetIndex: number | null = null
let heldTargetReached = false

function onTrackHold(position: number) {
  heldTargetIndex = Math.min(props.count - 1, Math.max(0, bar.indexForPosition(position)))
  heldTargetReached = false
}

function onTrackStep() {
  const target = heldTargetIndex
  const viewport = viewportElement.value
  if (target == null || heldTargetReached || !viewport) return
  const page = scrollAxis.client(viewport) * PAGE_FRACTION
  const row = isRowRendered(target) ? rowElement(target) : null
  // Beyond the mounted window, paging a screen per tick takes minutes on a long
  // list (measured: ~170 rows/s against a target 30k rows away): land on it.
  if (!row || Math.abs(scrollAxis.offset(row) - scrollAxis.scroll(viewport)) <= page) {
    heldTargetReached = true
    void scrollToIndex(target)
    return
  }
  const current = readFirstVisible()?.index ?? bar.indexForPosition(bar.position.value)
  if (current === target) { heldTargetReached = true; return }
  const maxPosition = Math.max(0, bar.totalHeight.value - scrollAxis.client(viewport))
  const direction = target > current ? 1 : -1
  bar.seek(Math.min(maxPosition, Math.max(0, bar.position.value + direction * page)))
}

function onTrackRelease() {
  heldTargetIndex = null
}

function barTargetAt(clientY: number): WindowedScrollerBarTarget | null {
  if (heldTargetIndex != null) return { index: heldTargetIndex, onThumb: false }
  const target = barReference.value?.targetAt(clientY)
  if (!target) return null
  return { index: bar.indexForPosition(target.position), onThumb: target.onThumb }
}

// Hold BEFORE remembering: a layout change the scroller did not make (a font
// swap re-wrapping rows above) can land between a scroll and the resize observer
// that would hold it, and the scroll event is dispatched first. Holding first
// corrects any such shift against the last anchor; on a plain reader scroll the
// anchor row has not moved within the content and the hold is a no-op.
function onViewportScroll() {
  isMoving = true
  // The browser cut the position, the content being too short for it: the reader did not move. Their place is held, and what is
  // below it filled, which gives the room back.
  if (holdAnchorThroughCut()) {
    bar.syncFromViewport()
    syncCrossBar()
    fill()
    return
  }
  // Read before the hold below can move it: was this scroll our own hold's?
  const isOwnHold = takeOwnScroll()
  if (!isOwnHold) viewScrolled()
  holdAnchorThroughScroll()
  rememberAnchor()
  bar.syncFromViewport()
  syncCrossBar()
  // Our own hold's scroll: the rows in view are the ones the hold kept in view, so the window is already filled for them - as
  // VS Code's ScrollableElement keeps the position in its Scrollable model and the DOM scroll it wrote itself (DomScrollableElement
  // onScroll -> element.scrollTop) changes no state, so nothing is laid out again for it (scrollableElement.ts _onDidScroll /
  // Scrollable.setScrollPositionNow: no event when the position is the same). Filling here mounted rows in the scroll event's task,
  // right after the layout the hold caused (62 ms task, KleiKodeshProject run 50694411197).
  if (!isOwnHold) fill()
  if (isOwnHold) return
  hasMovedSinceMoveEnd = true
  emit('move', currentMoveSource())
}

// ── Move end ─────────────────────────────────────────────────────────────────────
// A native scrollend inside one of our own landings or a bar hold is part of that
// move, not its end: the landing / the release reports it. A landing that moved
// scrollTop gets its native scrollend a frame after it finishes - that scrollend is
// the landing's end, so it is reported as the landing's, not as a reader scroll.
let landingsInFlight = 0
let isBarPressed = false
let landingScrollEndOwed: WindowedScrollerMoveSource | null = null
/**
 * A scroll that was not our own hold happened since the last moveend. A layout change after a
 * landing (rows mounting above, a picture arriving) is held by moving scrollTop; the browser then
 * sends a scrollend for that hold alone - it is the scroller keeping the view still, not the
 * reader moving, so it must not be reported as moveend('reader') (that re-armed the search's
 * first step and made the next Enter land on the same match again).
 */
let hasMovedSinceMoveEnd = false
/** The source of the landing in flight (the latest, when several overlap). */
let landingSource: WindowedScrollerMoveSource = 'landing'
/** Who is moving the view right now - see the `move` event. */
function currentMoveSource(): WindowedScrollerMoveSource {
  if (isBarPressed) return 'reader'
  if (landingsInFlight > 0) return landingSource
  return landingScrollEndOwed ?? 'reader'
}
function onViewportScrollEnd() {
  isMoving = false
  trimAtRest()
  if (landingsInFlight > 0 || isBarPressed) return
  const source = landingScrollEndOwed ?? (hasMovedSinceMoveEnd ? 'reader' : null)
  landingScrollEndOwed = null
  hasMovedSinceMoveEnd = false
  if (source) emit('moveend', source)
}

const hostWindow = useScrollerHostWindow()
const scrollerOptions = useScrollerOptions()

function onBarPointerDown() {
  isBarPressed = true
  hostWindow.addEventListener('pointerup', onBarPointerUp, { capture: true })
  hostWindow.addEventListener('pointercancel', onBarPointerUp, { capture: true })
}
function onBarPointerUp() {
  hostWindow.removeEventListener('pointerup', onBarPointerUp, { capture: true })
  hostWindow.removeEventListener('pointercancel', onBarPointerUp, { capture: true })
  if (!isBarPressed) return
  isBarPressed = false
  landingScrollEndOwed = null
  hasMovedSinceMoveEnd = false
  if (landingsInFlight === 0) emit('moveend', 'reader')
}
onBeforeUnmount(onBarPointerUp)

/** Runs one of the scroller's own landings and reports its end (see moveend). */
async function runLanding<T>(land: () => Promise<T>, byReader = false): Promise<T> {
  const viewport = viewportElement.value
  const before = viewport ? scrollAxis.scroll(viewport) : undefined
  const source: WindowedScrollerMoveSource = byReader || isBarPressed ? 'reader' : 'landing'
  landingSource = source
  landingsInFlight++
  let result: T
  try {
    result = await land()
  } finally {
    landingsInFlight--
  }
  if (landingsInFlight > 0 || isBarPressed) return result
  if (viewport && scrollAxis.scroll(viewport) !== before) landingScrollEndOwed = source
  else { hasMovedSinceMoveEnd = false; emit('moveend', source) }
  return result
}

/**
 * Moves the view by `px` as part of a landing - the follow-up of a scrollToIndex (a
 * search mark or a bookmark's exact character brought into view). Counts as one of the
 * scroller's own landings: isLanding() holds through its scroll, and its end is reported
 * as moveend('landing'), never as the reader moving.
 */
function nudge(px: number): void {
  const viewport = viewportElement.value
  if (!viewport || px === 0) return
  void runLanding(async () => {
    scrollAxis.setScroll(viewport, scrollAxis.scroll(viewport) + px)
    // The new place is the anchor NOW, not when the scroll event arrives a frame later:
    // a layout change before that (rows mounting above, a re-wrap) is held against the
    // anchor and would put the view back where the nudge started.
    rememberAnchor(true)
  })
}

/** One of the scroller's own landings is under way (or its scroll has not ended yet). */
function isLanding(): boolean {
  return landingsInFlight > 0 || landingScrollEndOwed != null
}

// Layout changes that are not this component's own patch: a width change re-wrapping
// every row, a font arriving. Held against the last remembered anchor.
// Size changes the host told (rowsResized), not yet seen by the observer: the content's size change they add up to, and whether any
// was in or above the window (those move what is shown and are held by the anchor; rows wholly below move nothing shown).
let reportedResizePx = 0
let reportedResizeMovesView = false
let lastContentExtent: number | null = null
// Vue's nextTick resolves after the flush the changes queued - this component's patch and its onUpdated anchor hold (post-flush
// hooks run before the flush promise resolves); none queued: at once. Then a window extension under way (the told rows let it
// mount the rows it asked for) is waited for as well - but at most until the next frame: an extension whose rows wait for the
// host's layout must not hold the host's own relayout, which may be what brings those rows.
async function whenUpdated(): Promise<void> {
  await nextTick()
  const view = viewportElement.value?.ownerDocument.defaultView
  if (!view) return
  let frame = 0, timer = 0
  await Promise.race([
    whenExtended().then(() => nextTick()),
    new Promise<void>((resolve) => {
      frame = view.requestAnimationFrame(() => resolve())
      timer = view.setTimeout(() => resolve(), 100)           // a hidden window renders no frames
    }),
  ])
  view.cancelAnimationFrame(frame)
  view.clearTimeout(timer)
}
let reportedResizeGeneration = 0
function rowsResized(changes: ReadonlyArray<readonly [index: number, deltaPx: number]>) {
  if (changes.length === 0) return
  for (const [index, delta] of changes) {
    reportedResizePx += delta
    if (index < windowEnd.value) reportedResizeMovesView = true
  }
  // Told sizes the observer never sees (they cancel out, or the rows' size did not change after all) must not be matched against a
  // later, unrelated size change: forgotten once a frame has gone by. The observer runs after the next frame's animation callbacks
  // (rendering steps: rAF, layout, resize observations), so by the second frame's callbacks it has had its turn.
  const generation = ++reportedResizeGeneration
  const view = viewportElement.value?.ownerDocument.defaultView
  if (!view) return
  const expire = () => {
    if (generation !== reportedResizeGeneration) return
    reportedResizePx = 0
    reportedResizeMovesView = false
  }
  // a hidden window renders no frames (and observes no resize): expired by a timer there, and when the window turns hidden
  const doc = view.document
  if (doc.visibilityState === 'hidden') { view.setTimeout(expire, 100); return }
  const onHidden = () => { if (doc.visibilityState === 'hidden') { doc.removeEventListener('visibilitychange', onHidden); expire() } }
  doc.addEventListener('visibilitychange', onHidden)
  view.requestAnimationFrame(() => view.requestAnimationFrame(() => { doc.removeEventListener('visibilitychange', onHidden); expire() }))
}
/**
 * A content size change the host did not tell: the window is filled again - at once when the rows mounted no longer cover the
 * viewport (nothing blank is ever shown), else in the next frame's animation callbacks. Filled inside the observer, the rows it
 * mounted were laid out in the same frame as the change that resized the content (a 113 ms frame, KleiKodeshProject run
 * 50713550806); VS Code renders a viewport change in the next animation frame too (view.ts _scheduleRender).
 */
let fillFrame: number | null = null
let fillView: Window | null = null
function fillAfterResize() {
  const viewport = viewportElement.value
  const view = viewport?.ownerDocument.defaultView
  if (!viewport || !view || !isViewportCovered(viewport)) { fill(); return }
  if (fillFrame !== null) return
  fillView = view
  fillFrame = view.requestAnimationFrame(() => { fillFrame = null; fill() })
}
/** The mounted rows reach past both ends of the viewport (read after layout: the observer's own frame). */
function isViewportCovered(viewport: HTMLElement): boolean {
  if (windowEnd.value <= windowStart.value) return false
  const first = rowElement(windowStart.value), last = rowElement(windowEnd.value - 1)
  if (!first || !last) return false
  const box = viewport.getBoundingClientRect(), top = first.getBoundingClientRect(), bottom = last.getBoundingClientRect()
  return isHorizontal
    ? Math.min(top.left, bottom.left) <= box.left && Math.max(top.right, bottom.right) >= box.right
    : top.top <= box.top && bottom.bottom >= box.bottom
}
onBeforeUnmount(() => { if (fillFrame !== null) fillView?.cancelAnimationFrame(fillFrame) })
useElementResizeObserver(contentElement, (entries) => {
  const box = entries[entries.length - 1]?.contentRect
  const extent = box ? (isHorizontal ? box.width : box.height) : null
  const change = extent != null && lastContentExtent != null ? extent - lastContentExtent : null
  if (extent != null) lastContentExtent = extent
  const isReported = change != null && reportedResizePx !== 0 && Math.abs(change - reportedResizePx) <= 1
  const movesView = reportedResizeMovesView
  reportedResizePx = 0
  reportedResizeMovesView = false
  // only rows below the window changed, as the host told: the rows shown did not move - the scrollbar only (VS Code adjusts
  // nothing but the scroll height for lines below the viewport)
  if (isReported && !movesView) { bar.syncFromViewport(); syncCrossBar(); return }
  holdAnchorThroughLayout()
  // rows above the window as told: the anchor hold puts back what is shown (VS Code moves scrollTop by their height delta); the
  // window holds the same rows, so nothing is filled
  if (!isReported) fillAfterResize()
  bar.syncFromViewport()
  syncCrossBar()
})
useElementResizeObserver(viewportElement, () => { fill(); syncCrossBar() })

// ── Across the axis: native scrolling, with a bar of its own while the content overflows ──

const crossTotal = ref(0)
const crossPosition = ref(0)
const crossBarState = { totalHeight: crossTotal, position: crossPosition, landmarkTiers: ref<number[][]>([]) }
/** The cross bar is shown: the content is wider (taller, on a horizontal list) than the viewport. */
const hasCrossOverflow = ref(false)
/** The cross bar lies across a vertical list and starts at the right in a right-to-left viewport. */
const isCrossReversed = computed(() => !isHorizontal && isRightToLeft.value)
function crossScroll(viewport: HTMLElement): number {
  if (isHorizontal) return viewport.scrollTop
  return isRightToLeft.value ? -viewport.scrollLeft : viewport.scrollLeft
}
function setCrossScroll(viewport: HTMLElement, position: number) {
  if (isHorizontal) viewport.scrollTop = position
  else viewport.scrollLeft = isRightToLeft.value ? -position : position
}
onMounted(() => { readDirection(); syncCrossBar() })
function syncCrossBar() {
  const viewport = viewportElement.value
  if (!viewport || !props.crossScrollbar) return
  const total = isHorizontal ? viewport.scrollHeight : viewport.scrollWidth
  const client = isHorizontal ? viewport.clientHeight : viewport.clientWidth
  crossTotal.value = total
  crossPosition.value = Math.round(crossScroll(viewport))
  hasCrossOverflow.value = total > client + 1
}
function onCrossSeek(position: number) {
  const viewport = viewportElement.value
  if (viewport) setCrossScroll(viewport, position)
}
// A press on the cross bar's track pages toward the pointer, a viewport at a time, as a native bar does.
let crossHeldTarget: number | null = null
function onCrossTrackHold(position: number) { crossHeldTarget = position }
function onCrossTrackStep() {
  const viewport = viewportElement.value
  if (crossHeldTarget == null || !viewport) return
  const page = (isHorizontal ? viewport.clientHeight : viewport.clientWidth) * PAGE_FRACTION
  const current = crossScroll(viewport)
  const distance = crossHeldTarget - current
  setCrossScroll(viewport, Math.abs(distance) <= page ? crossHeldTarget : current + Math.sign(distance) * page)
  if (Math.abs(distance) <= page) crossHeldTarget = null
}
function onCrossTrackRelease() { crossHeldTarget = null }

// A list scrolled sideways: a mouse wheel turns one way only, so it moves along the row - while
// nothing scrolls across (zoomed in, the wheel scrolls up and down as ever; Shift + wheel or the bar go sideways).
if (isHorizontal) {
  useEventListener(viewportElement, 'wheel', (event: WheelEvent) => {
    const viewport = viewportElement.value
    if (!viewport || event.ctrlKey || event.shiftKey || event.deltaX !== 0 || event.deltaY === 0) return
    if (viewport.scrollHeight > viewport.clientHeight + 1) return
    event.preventDefault()
    const delta = event.deltaMode === 1 ? event.deltaY * 40 : event.deltaMode === 2 ? event.deltaY * viewport.clientWidth : event.deltaY
    scrollAxis.setScroll(viewport, scrollAxis.scroll(viewport) + delta)
  }, { passive: false })
}

// ── The first window ───────────────────────────────────────────────────────────
//
// THE START ROW IS AN ARGUMENT, NOT A SCROLL. A windowed scroller only ever shows
// "the rows from index N"; row 0 and row 5000 are the same thing to it. So opening
// in the middle of the list is not a step that follows opening at the top: the
// first window is simply built at `initialIndex` (0 when omitted), through the same
// code that builds any window. Nothing is rendered before it, so there is nothing
// to scroll away from, nothing to wait for and nothing reader input could cancel.
//
// Hence `initialIndex` / `initialOffsetPx` are read ONCE, here. A caller that does
// not know its start row yet (a saved position still being read) must not create
// the scroller yet. Do NOT make these props reactive, and do NOT add a "has the
// reader moved?" guard: both belong to the old virtualizer model (mount at the
// top, scroll to the row afterwards), where a late scroll had to be protected from
// the reader. That guard once cancelled the opening on the auto-repeating keydown
// of a Ctrl still held from the Ctrl+click that opened the tab.
//
// The scroller asks its ROW SOURCE for the start row, like for any other row, and
// builds the first window when the source answers. A list whose rows are still
// arriving (search results streaming in) is not the caller's problem to hold the
// scroller back for: its `ensureRows` simply resolves once the start row exists —
// or once it is known that it never will, and then the window is built at the last
// row there is. The caller never waits "until the row is loaded" before creating
// the scroller, and never moves it there afterwards.
// `restart` sets these again for a new list (same scroller, new start row).
let startIndex = props.initialIndex ?? 0
let startOffsetPx = props.initialOffsetPx ?? 0
/** The row source has answered for the start row. Row 0 needs no asking: any rows at all will do. */
let isStartRowAnswered = startIndex === 0
let isFirstWindowBuilt = false

// A scroller created deep in a list shows nothing until its start row has arrived
// (there is no "top of the list meanwhile" to show). When that takes long — a slow
// source, results still streaming toward the row — say so, rather than sit blank.
// After a delay, so the usual open never flashes it. Changes twice in a scroller's
// life, so unwrapping it in the template costs the rows nothing.
const OPENING_INDICATOR_DELAY_MS = 400
const isOpeningSlow = ref(false)
let openingIndicatorTimer: ReturnType<typeof setTimeout> | null =
  startIndex > 0 ? setTimeout(() => { isOpeningSlow.value = true }, OPENING_INDICATOR_DELAY_MS) : null
function endOpeningIndicator() {
  if (openingIndicatorTimer != null) { clearTimeout(openingIndicatorTimer); openingIndicatorTimer = null }
  isOpeningSlow.value = false
}
onBeforeUnmount(endOpeningIndicator)

// Set once the list has emptied after its first window: the rows that come back are
// a new list (a search re-run clears its results, then streams them again), opened at the top.
let reopensAtTop = false

function buildFirstWindowWhenPossible() {
  if (isFirstWindowBuilt || !isStartRowAnswered || props.count <= 0) return
  isFirstWindowBuilt = true
  const [index, offsetPx] = reopensAtTop ? [0, 0] : [startIndex, startOffsetPx]
  void runLanding(() => landAt(index, { offsetPx })).then(() => {
    endOpeningIndicator()
    bar.syncFromViewport()
    emit('opened')
  })
}

if (!isStartRowAnswered) {
  void Promise.resolve()
    .then(() => props.ensureRows?.(startIndex, startIndex + 1))
    .catch(() => { /* not to be had: the window is built at the nearest row there is */ })
    .then(() => {
      isStartRowAnswered = true
      buildFirstWindowWhenPossible()
    })
}

watch(
  () => props.count,
  () => {
    clampToCount()
    // An emptied list has no window left to grow from: fill() never mounts rows into
    // an empty window, so without this the rows that arrive next stay blank. Drop the
    // first window (and any landing still in flight toward it) and build it again.
    if (props.count <= 0 && isFirstWindowBuilt) {
      isFirstWindowBuilt = false
      reopensAtTop = true
      cancelLanding()
      return
    }
    if (isFirstWindowBuilt) nextTick(fill)
    else buildFirstWindowWhenPossible()
  },
  { immediate: true },
)

watch(() => props.rowSourceVersion, () => { void refreshRows() })
watch(flowPlan, () => { void snapToBlocks() })

// ── Public API ─────────────────────────────────────────────────────────────────

function isRowRendered(index: number): boolean {
  return rowElement(index) !== null && isRowInWindow(index)
}

/** `topInsetPx`: the top that many pixels is covered (a sticky header) and does not count as showing. */
function isRowFullyVisible(index: number, options: WindowedScrollerRowVisibilityOptions = {}): boolean {
  const viewport = viewportElement.value
  const row = isRowRendered(index) ? rowElement(index) : null
  if (!viewport || !row) return false
  const scroll = scrollAxis.scroll(viewport)
  const offset = scrollAxis.offset(row)
  return offset >= scroll + (options.topInsetPx ?? 0) && offset + scrollAxis.size(row) <= scroll + scrollAxis.client(viewport)
}

/** Where the bar's thumb is (its target, not where its glide has got to), in viewport coordinates. Null when there is no thumb. */
function thumbRect(): WindowedScrollerThumbRect | null {
  return barReference.value?.thumbRect() ?? null
}

function readFirstVisible(topInsetPx = 0, fully = false): WindowedScrollerVisibleRow | null {
  const viewport = viewportElement.value
  if (!viewport) return null
  const scroll = scrollAxis.scroll(viewport)
  const index = findRowIndexAt(scroll + topInsetPx, fully)
  const row = index != null ? rowElement(index) : null
  if (index == null || !row) return null
  return { index, offsetWithinRow: scroll - scrollAxis.offset(row) }
}

/**
 * The list changed shape in one place - `removed` rows from `at` became `inserted` new
 * rows (a tree node expanded or collapsed). Call synchronously before the new count is
 * rendered: the window, its anchor and the mounted row elements move with their rows,
 * so the reader's row stays pixel-still and no row but the new ones is drawn. Any other change of the list is a new list:
 * call `restart`.
 */
function replaceRows(at: number, removed: number, inserted: number) {
  replaceWindowRows(at, removed, inserted)
  const delta = inserted - removed
  const changeEnd = at + removed
  const moved: [number, number][] = []
  let isMountedChanged = false
  for (const [index, id] of rowIds) {
    if (index < at) continue
    isMountedChanged = true
    rowIds.delete(index)
    if (index >= changeEnd) moved.push([index + delta, id])
  }
  for (const [index, id] of moved) rowIds.set(index, id)
  // a change past every mounted row draws nothing (VS Code: viewLayer.ts RenderedLinesCollection.onLinesInserted, "inserting below the viewport")
  if (isMountedChanged) rowIdsVersion.value++
}

/**
 * Resolves true once the row is mounted and the scroll set; false when this landing did
 * not land - superseded by a newer landing (or the list emptied), or its rows not to be
 * had. A caller following up on its own jump checks this instead of keeping a counter.
 */
function scrollToIndex(index: number, options: WindowedScrollerScrollToOptions = {}): Promise<boolean> {
  return landOn(index, options, false)
}

async function landOn(index: number, options: WindowedScrollerScrollToOptions, byReader: boolean): Promise<boolean> {
  // A row past the rows known so far (a list still streaming in) is the ROW SOURCE's
  // business, as for the start row: ask it, and it answers once the row exists - or once
  // it is known it never will, and then the landing clamps to the last row there is.
  if (index >= props.count && props.ensureRows) {
    await props.ensureRows(index, index + 1).catch(() => { /* not to be had: clamped below */ })
  }
  // A jump made while rows already exist builds the window itself: the first window
  // must not then be built at the start row on top of it.
  if (props.count > 0) {
    isFirstWindowBuilt = true
    endOpeningIndicator()
  }
  const landed = await runLanding(() => landAt(index, options), byReader)
  bar.syncFromViewport()
  return landed
}

/**
 * The list is now a NEW list: open it at `index` exactly as a newly created scroller
 * would (its start row is again the argument), but in this same scroller. The rows
 * the reader sees stay on screen until the new window is built: the row source is
 * asked for the start rows first, then the window is set in one render, and the row
 * elements already mounted are patched with the new rows' content rather than recreated.
 *
 * Call it in the same tick as the change of the caller's rows (and `count`). Until the
 * window is rebuilt, the mounted rows render the new rows at their indexes - so a source
 * that answers `ensureRows` at once (content fetched before the swap) shows no gap at all.
 * Emits `opened` once the new list is in place. Resolves as scrollToIndex does.
 */
async function restart(index = 0, offsetPx = 0): Promise<boolean> {
  cancelLanding()
  reopensAtTop = false
  endOpeningIndicator()
  if (props.count <= 0) {
    // Nothing to open yet: the count watcher builds the first window when rows come.
    isFirstWindowBuilt = false
    isStartRowAnswered = true
    startIndex = index
    startOffsetPx = offsetPx
    return false
  }
  isFirstWindowBuilt = true
  const landed = await runLanding(() => landAt(index, { offsetPx, fresh: true }))
  bar.syncFromViewport()
  if (landed) emit('opened')
  return landed
}

/** When a wheel, a finger or a key last pushed the view (performance.now()). A key in edited text is none: it moves the caret, which is brought into view. */
let pushedAt = -Infinity
function onReaderScroll() {
  pushedAt = performance.now()
  onReaderPush()
}

/**
 * The reader pushes on - wheel (over the text or the bar), touch or a key. Anywhere but
 * at an end of the mounted rows the push scrolls, and the scroll event fills: nothing to
 * do here. AT an end the viewport cannot scroll, so no scroll event follows; rows that
 * could not be had a moment ago (a failed read) would then never be asked for again.
 */
function onReaderPush() {
  const viewport = viewportElement.value
  if (!viewport) return
  const scroll = scrollAxis.scroll(viewport)
  const isAtMountedTop = scroll <= 0 && windowStart.value > 0
  const isAtMountedBottom = scroll >= scrollAxis.scrollSize(viewport) - scrollAxis.client(viewport) - 1 && windowEnd.value < props.count
  if (isAtMountedTop || isAtMountedBottom) fill()
}

/** Keys that scroll the viewport natively (Home/End are landings of their own). */
const SCROLLING_KEYS = new Set(isHorizontal ? ['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', ' '] : ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', ' '])

function onViewportKeydown(event: KeyboardEvent) {
  // Plain Home/End too: natively they would reach the ends of the mounted window,
  // which is nowhere in particular.
  if (event.key === 'Home') {
    event.preventDefault()
    void landOn(0, {}, true)
  } else if (event.key === 'End' && props.count > 0) {
    event.preventDefault()
    // Landing aligns the last row's bottom to the viewport's; the end padding lies below it.
    void landOn(props.count - 1, { align: 'end' }, true).then(() => {
      const viewport = viewportElement.value
      if (props.endPaddingEm && viewport) scrollAxis.setScroll(viewport, scrollAxis.scrollSize(viewport))
    })
  } else if (SCROLLING_KEYS.has(event.key)) {
    if ((event.target as HTMLElement).isContentEditable) onReaderPush()
    else onReaderScroll()
  }
}

/**
 * Brings row `index` into view with 'nearest' semantics: nothing while it is fully
 * showing; a mounted row scrolls the few pixels needed (the browser's own nearest-edge
 * scroll, so stepping through the list reads as advancing, never as a jump); a row that
 * is not mounted lands exactly through scrollToIndex, top-aligned when it lies above the
 * viewport and bottom-aligned when below. For keyboard highlight movement.
 *
 * `topInsetPx`: the top that many pixels is covered (a sticky header): a row under it
 * is not showing, and a row landed from above lands just below it. A mounted row's
 * nearest-edge scroll honours the viewport's own `scroll-padding-top` for the same.
 *
 * `landMounted`: a mounted row lands through scrollToIndex as well (top- or
 * bottom-aligned by where it sits), so the move is one of the scroller's landings
 * (isLanding, moveend('landing')) rather than a native scroll.
 */
function revealIndex(index: number, options: WindowedScrollerRevealOptions = {}) {
  const inset = options.topInsetPx ?? 0
  if (isRowFullyVisible(index, { topInsetPx: inset })) return
  const row = isRowRendered(index) ? rowElement(index) : null
  if (row && !options.landMounted) {
    row.scrollIntoView(isHorizontal ? { inline: 'nearest', block: 'nearest' } : { block: 'nearest' })
    return
  }
  const viewport = viewportElement.value
  const isAbove = row && viewport
    ? scrollAxis.offset(row) < scrollAxis.scroll(viewport) + inset
    : index < (readFirstVisible(inset)?.index ?? renderedRange.value.start)
  void scrollToIndex(index, isAbove ? { align: 'start', offsetPx: -inset } : { align: 'end' })
}

defineExpose({
  scrollerElement: viewportElement,
  scrollbarElement: computed(() => barReference.value?.barElement ?? null),
  renderedRange,
  scrollToIndex,
  restart,
  replaceRows,
  rowsResized,
  whenUpdated,
  revealIndex,
  nudge,
  isLanding,
  readFirstVisible,
  isRowRendered,
  isRowFullyVisible,
  rowElement,
  barTargetAt,
  thumbRect,
})
</script>

<template>
  <div
    class="windowed-scroller"
    :class="{ 'is-horizontal': isHorizontal }"
    @wheel.passive="onReaderScroll"
    @touchmove.passive="onReaderScroll"
  >
    <div
      ref="viewportElement"
      class="windowed-scroller-viewport"
      :class="{ 'is-snapping': snap }"
      v-bind="$attrs"
      @scroll="onViewportScroll"
      @scrollend="onViewportScrollEnd"
      @keydown="onViewportKeydown"
    >
      <div
        ref="contentElement"
        class="windowed-scroller-content"
        :style="endPaddingEm && windowEnd >= count ? { [isHorizontal ? 'paddingInlineEnd' : 'paddingBottom']: `${endPaddingEm}em` } : undefined"
      >
        <div v-if="placeholderTopPx > 0" class="windowed-scroller-placeholder" :style="{ [isHorizontal ? 'width' : 'height']: `${placeholderTopPx}px` }" aria-hidden="true" />
        <template v-for="group in renderedGroups" :key="group.key">
          <div
            v-if="group.kind === 'block'"
            :ref="(element: Element | ComponentPublicInstance | null) => setRowElement(group.id, element)"
            v-bind="rowIndexAttributes(group.index)"
            class="windowed-scroller-row"
            :class="{ 'pinned-out-of-window': group.pinned }"
          >
            <slot name="row" :index="group.index" kind="block" />
          </div>
          <div
            v-else
            class="windowed-scroller-paragraph"
            :class="[paragraphClass, { 'pinned-out-of-window': group.pinned }]"
          >
            <!-- The space after each span is the word gap between one row's text and the next. -->
            <template v-for="row in group.rows" :key="row.id">
              <span
                :ref="(element: Element | ComponentPublicInstance | null) => setRowElement(row.id, element)"
                v-bind="rowIndexAttributes(row.index)"
                class="windowed-scroller-row"
              >
                <slot name="row" :index="row.index" kind="inline" />
              </span>{{ ' ' }}
            </template>
          </div>
        </template>
        <div v-if="placeholderBottomPx > 0" class="windowed-scroller-placeholder" :style="{ [isHorizontal ? 'width' : 'height']: `${placeholderBottomPx}px` }" aria-hidden="true" />
        <!-- Drawn inside the scrolled content (position: relative), so it moves with the
             native scroll: e.g. absolutely placed boxes holding position: sticky headers. -->
        <slot name="content" />
      </div>
    </div>
    <div v-if="isOpeningSlow" class="windowed-scroller-opening">
      <slot name="opening">
        <component :is="scrollerOptions.openingIndicator" v-if="scrollerOptions.openingIndicator" />
        <div v-else class="windowed-scroller-spinner" role="progressbar" aria-busy="true" />
      </slot>
    </div>
    <!-- The bar state goes in as refs on purpose: unwrapping them here would make
         this whole row list re-render on every scroll tick and resize frame. -->
    <WindowedScrollerBar
      ref="barReference"
      class="windowed-scroller-main-bar"
      :bar-state="bar"
      :viewport="viewportElement"
      :thin="thin"
      :horizontal="isHorizontal"
      :reversed="isHorizontal && isRightToLeft"
      @pointerdown="onBarPointerDown"
      @seek="bar.seek"
      @track-hold="onTrackHold"
      @track-step="onTrackStep"
      @track-release="onTrackRelease"
    />
    <!-- Across the axis: plain native scrolling; its own bar only while the content overflows that way. -->
    <WindowedScrollerBar
      v-if="crossScrollbar && hasCrossOverflow"
      class="windowed-scroller-cross-bar"
      :bar-state="crossBarState"
      :viewport="viewportElement"
      :thin="thin"
      :horizontal="!isHorizontal"
      :reversed="isCrossReversed"
      @seek="onCrossSeek"
      @track-hold="onCrossTrackHold"
      @track-step="onCrossTrackStep"
      @track-release="onCrossTrackRelease"
    />
  </div>
</template>

<style scoped>
/* The viewport, the bar beside it (below it, on a horizontal list) and, when the content overflows across, a bar
   across it: a grid, so the viewport stays the scroller's first child. */
.windowed-scroller {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-rows: minmax(0, 1fr) auto;
  height: 100%;
  min-height: 0;
}
.windowed-scroller > .windowed-scroller-viewport { grid-area: 1 / 1; }
.windowed-scroller > .windowed-scroller-main-bar { grid-area: 1 / 2 / 3 / 3; }
.windowed-scroller > .windowed-scroller-cross-bar { grid-area: 2 / 1; }
.windowed-scroller.is-horizontal > .windowed-scroller-main-bar { grid-area: 2 / 1 / 3 / 3; }
.windowed-scroller.is-horizontal > .windowed-scroller-cross-bar { grid-area: 1 / 2; }
/* Over the (empty) viewport while a scroller created deep in its list waits for its start row. */
.windowed-scroller-opening {
  position: absolute;
  inset: 0;
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
}
/* Stands in for rows being fetched: just blank space of their estimated height, so the scroll keeps moving. */
.windowed-scroller-placeholder {
  pointer-events: none;
}
.windowed-scroller-spinner {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 3px solid color-mix(in srgb, var(--windowed-scroller-color, currentColor) 25%, transparent);
  border-top-color: color-mix(in srgb, var(--windowed-scroller-color, currentColor) 70%, transparent);
  animation: windowed-scroller-spin 0.8s linear infinite;
}
@keyframes windowed-scroller-spin {
  to { transform: rotate(360deg); }
}
.windowed-scroller-viewport {
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  /* The scroller anchors the reader's row itself — see useWindowedScrollerWindow. */
  overflow-anchor: none;
  scrollbar-width: none;
}
.windowed-scroller-viewport::-webkit-scrollbar {
  display: none;
}
.windowed-scroller-content {
  position: relative;
  /* A formatting context, so a leading row's top margin cannot collapse through
     this element and move every row relative to the viewport without changing
     their offsetTop — the one shift the anchor could not see. */
  display: flow-root;
}
/* Side by side, in the viewport's writing direction; as wide as the rows, which keep their own sizes. */
.windowed-scroller.is-horizontal > .windowed-scroller-viewport {
  overflow-x: auto;
}
.windowed-scroller.is-horizontal .windowed-scroller-content {
  display: flex;
  align-items: flex-start;
  width: max-content;
}
.windowed-scroller.is-horizontal .windowed-scroller-content > * {
  flex: none;
}
.windowed-scroller-viewport.is-snapping {
  scroll-snap-type: y proximity;
}
.windowed-scroller.is-horizontal > .windowed-scroller-viewport.is-snapping {
  scroll-snap-type: x proximity;
}
.windowed-scroller-viewport.is-snapping > .windowed-scroller-content > .windowed-scroller-row {
  scroll-snap-align: start;
}
/* NOT positioned, whatever class the caller gives it (a column look may set
   `position: relative`): every row's offsetTop must be measured against the
   content element, the inline rows' as much as the blocks'. */
.windowed-scroller-content > .windowed-scroller-paragraph {
  position: static;
}
/* Mounted only so a selection boundary keeps its text node: no box. */
.windowed-scroller-content > .pinned-out-of-window {
  position: absolute;
  top: 0;
  height: 0;
  width: 0;
  overflow: hidden;
}
</style>
