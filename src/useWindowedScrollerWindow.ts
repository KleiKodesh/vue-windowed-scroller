/**
 * The sliding window of rows behind WindowedScroller.vue: which rows are mounted,
 * growing the window toward whichever edge the reader approaches, trimming the far
 * edge, landing on a row, and keeping the viewport still while the content above it
 * changes.
 *
 * Rows are real flow content, so every position here is a DOM measurement
 * (offsetTop within the content element) — nothing is estimated.
 *
 * Rows are asked for before they are mounted (`ensureRows`), so a row is never on
 * screen without its content, and a landing renders once. A fast scroll that outruns a slow source gets a blank stretch (placeholderBottomPx) below the window until the rows arrive.
 *
 * Keeping the viewport still — the ANCHOR. Anything that changes the height of the
 * content above the viewport would shift what the reader is looking at: rows being
 * prepended or trimmed, a zoom, a font arriving. The browser's own scroll anchoring
 * handles some of these and misses others (nothing at scrollTop 0, and its choice of
 * anchor node is its own), so the scroller owns this itself and the browser's is
 * switched off. The first visible row and its offset are remembered before every
 * change (`rememberAnchor`) and the row is put back exactly where it was right after
 * (`holdAnchor`).
 *
 * Ordering matters and is why the component calls these from its own update hooks:
 * a `scroll` event is dispatched a frame after a programmatic scroll and a
 * ResizeObserver fires after layout, so neither can be trusted to see a DOM that
 * has been corrected yet. Vue's onBeforeUpdate/onUpdated bracket the patch itself,
 * synchronously, before anything else observes the new layout.
 */
import { nextTick, ref } from 'vue'
import { createScrollAxis, type ScrollAxis } from './windowedScrollerAxis'

/**
 * Rows mounted above / below the target when the window is rebuilt around a jump - at most: rows of known
 * size (rowSize) are mounted only as far as they cover the extension edge (above) and a screen plus the edge
 * (below), so a list of tall rows (pages) mounts a few, not dozens.
 */
const ROWS_ABOVE_ON_REBUILD = 12
const ROWS_BELOW_ON_REBUILD = 36
/**
 * Rows added per extension step — small, so a step is a cheap patch: at most this many, and only as many
 * as cover the extension edge at the mounted rows' average size (tall rows: a few). A fast scroll
 * that has already eaten into the edge gets more: enough rows to cover the shortfall
 * at the mounted rows' average height, so the window keeps ahead of a fling instead
 * of the native scroll clamping at the end of the mounted content.
 */
const EXTEND_ROWS = 40
const MAX_EXTEND_ROWS = 300
/** Extend when the content runs out within this many pixels of the viewport (at least a screen). */
const MIN_EDGE_PX = 1200
/** A fast scroll asks for the rows it will have eaten through in this long, so the fetch stays ahead of it. */
const LOOKAHEAD_MS = 600
/** A scroll this long after the one before it is a move of its own: it says nothing of a speed. */
const SCROLL_GOES_ON_MS = 250
/**
 * Rows this far outside the viewport are kept when the far side is trimmed, as a
 * multiple of the extension edge. MUST exceed 1: trimming below the edge would put
 * that side straight back under its own extension threshold, and the two sides
 * would extend and trim each other forever. Mounted rows are what every reflow (a
 * resize, a zoom) has to lay out again, so this stays as small as that allows.
 */
const TRIM_KEEP_EDGES = 1.5
/**
 * Rows above the viewport kept while the view is moving, in the same edges: letting rows go above holds the reader's row by writing
 * the scroll position, and that write ends the browser's smooth scroll. Enough for a scroll of several screens; a longer way keeps
 * the mounted rows bounded instead.
 */
const MOVING_KEEP_EDGES = 10
/** A row held within this distance of where it was has not moved (the rectangles' own rounding, 1/64 px, stays below it). */
const HOLD_EPSILON_PX = 0.05

export interface WindowedScrollerWindowOptions {
  count: () => number
  viewport: () => HTMLElement | null
  /** The mounted element of an in-window row, or null. */
  rowElement: (index: number) => HTMLElement | null
  /** Resolves once the rows of [start, end) can be rendered; rejects when they cannot be. */
  ensureRows: (start: number, end: number) => Promise<void>
  /**
   * The [start, end) of the block holding a row. The window's top edge only ever
   * moves by whole blocks — a landing, an extension or a trim at the top never
   * starts inside one — so rows flowing together in a paragraph (flow mode, see
   * windowedScrollerFlowPlan.ts) are never prepended to and never re-wrap. Each
   * row its own block when omitted.
   */
  blockRange?: (index: number) => readonly [number, number]
  /** The axis the rows are listed along (windowedScrollerAxis.ts). Vertical when omitted. */
  axis?: ScrollAxis
  /** A row's exact size along the axis when the list knows it (the scroller's rowSizes), else null. */
  rowSize?: (index: number) => number | null
  /** The view is moving: a scroll was seen and its end (scrollend) not yet. Never when omitted. */
  isMoving?: () => boolean
  /** When the reader last pushed the view by hand (wheel, touch, the bar, a key that scrolls; performance.now()): a move after it is their scroll, not a place brought into view. */
  readerPushedAt?: () => number
}

export interface WindowedScrollerLandingOptions {
  offsetPx?: number
  align?: 'start' | 'end'
  /** The list is a new one (restart): the mounted window belongs to the old list and is rebuilt even around a row it holds. */
  fresh?: boolean
}

export function useWindowedScrollerWindow(options: WindowedScrollerWindowOptions) {
  const axis = options.axis ?? createScrollAxis('vertical')
  const windowStart = ref(0)
  const windowEnd = ref(0)
  /** Blank space (px) standing in below / above the window for rows being fetched - see extend. */
  const placeholderBottomPx = ref(0)
  const placeholderTopPx = ref(0)
  const placeholdersPx = () => placeholderBottomPx.value + placeholderTopPx.value
  function clearPlaceholders() {
    placeholderBottomPx.value = 0
    placeholderTopPx.value = 0
  }
  // What holds fill() back: a window change being prepared (its rows requested) or
  // applied but not yet patched into the DOM - filling then would measure a layout
  // that is about to change.
  //
  // A request holds fill back only while it can still be APPLIED. One that has gone
  // stale - the window it was asked for has changed, or a newer landing took over -
  // will be dropped when it answers, so it holds nothing: a row source that answers
  // late, or never, cannot leave the window unable to grow.
  /** Window changes applied and waiting for their patch. Cleared on the very next tick, never on a timer. */
  let patchesPending = 0
  /** Extensions (and snaps to blocks) in flight, each with the window it was asked for. */
  const growthsAskedFor = new Set<{ start: number; end: number }>()
  /**
   * The generation of the landing under way, from asking for its rows until it has set
   * the scroll: in between, the window is the new one but the scroll still the old.
   */
  let landingAskedFor: number | null = null

  function isWindowChangePending(): boolean {
    if (patchesPending > 0) return true
    if (landingAskedFor != null && landingAskedFor === landingGeneration) return true
    for (const request of growthsAskedFor) {
      if (request.start === windowStart.value && request.end === windowEnd.value) return true
    }
    return false
  }

  /** Records a growth request against the window as it is now. Hand the result to `endGrowthRequest`. */
  function beginGrowthRequest() {
    const request = { start: windowStart.value, end: windowEnd.value }
    growthsAskedFor.add(request)
    return request
  }

  function endGrowthRequest(request: { start: number; end: number }) {
    growthsAskedFor.delete(request)
  }

  /** The landing's scroll is set (or it gave up): it no longer holds fill back. */
  function endLandingRequest(generation: number) {
    if (landingAskedFor === generation) landingAskedFor = null
  }

  /** Waits for an applied window change to be patched into the DOM, holding fill back meanwhile. */
  async function whenPatched() {
    patchesPending++
    await nextTick()
    patchesPending--
  }

  function isRowInWindow(index: number) {
    return index >= windowStart.value && index < windowEnd.value
  }

  /** The first row of the block holding `index`. */
  function blockStartOf(index: number): number {
    return options.blockRange ? options.blockRange(index)[0] : index
  }

  /** One past the last row of the block holding `index`. */
  function blockEndOf(index: number): number {
    return options.blockRange ? options.blockRange(index)[1] : index + 1
  }

  /** The count shrank: the window kept within the list; one wholly past its end goes back onto the last rows (never empty while there are rows). */
  function clampToCount() {
    const count = options.count()
    if (count > 0 && windowStart.value >= count && windowEnd.value > windowStart.value) {
      windowStart.value = blockStartOf(Math.max(0, count - (windowEnd.value - windowStart.value)))
      windowEnd.value = count
      return
    }
    if (windowEnd.value > count) windowEnd.value = count
    if (windowStart.value > windowEnd.value) windowStart.value = windowEnd.value
  }

  /**
   * Binary search over the mounted window, which is in index order and therefore in
   * position order. `fully` wants the first row starting at or below `top`; otherwise
   * the first row with any part below it; past the last one, the last. Rows not drawn yet
   * (a change not patched) are stepped over.
   */
  function findRowIndexAt(top: number, fully: boolean): number | null {
    let low = windowStart.value
    let high = windowEnd.value - 1
    let found: number | null = null
    let last: number | null = null
    while (low <= high) {
      const middle = (low + high) >> 1
      let drawn = middle
      while (drawn <= high && !options.rowElement(drawn)) drawn++
      if (drawn > high) { high = middle - 1; continue }
      const row = options.rowElement(drawn)!
      const rowIsAbove = fully ? axis.offset(row) < top : axis.offset(row) + axis.size(row) <= top
      if (rowIsAbove) { last = drawn; low = drawn + 1 }
      else { found = drawn; high = middle - 1 }
    }
    return found ?? last
  }

  // ── Anchor ────────────────────────────────────────────────────────────────────

  /** The first visible row, where it was within the content, and where the viewport was, as of the last look. */
  let anchor: { index: number; offsetTop: number; offsetHeight: number; scrollTop: number } | null = null
  /**
   * The reader is at the list's REAL bottom (last row mounted, viewport scrolled to
   * its end). Then the bottom is what is held, not the top row: rows above
   * re-wrapping or arriving would otherwise push the end out of view, and "End"
   * would not stay at the end.
   */
  let isPinnedToEnd = false
  /** The anchor stands in for a removed row until the patch. */
  let isAnchorAtRemoved = false
  /**
   * Rows came or went by replaceRows, and the view was not scrolled since: at the list's end too the reader's row is what is held, also
   * while the new rows take their heights. The end is held for rows that stream in after it. VS Code: an edit leaves the scroll position as it is, at the text's end too (viewModelImpl.ts
   * onDidChangeContentOrInjectedText puts the first visible line back only in an editor that is not the one typed in).
   */
  let isRowsReplaced = false

  function isViewportAtListEnd(viewport: HTMLElement) {
    // A list at the very top is never "at its end": while its rows still fit the viewport (a search streaming in its first
    // hits) top and bottom coincide, and holding the "end" would drag the view down with every row that arrives.
    const scroll = axis.scroll(viewport)
    return scroll > 0 && windowEnd.value >= options.count() && scroll >= axis.scrollSize(viewport) - axis.client(viewport) - 1
  }

  /**
   * The row's top in content coordinates, measured (fractional). offsetTop is rounded:
   * holding an anchor in rounded offsets drifted a pixel whenever the rows above had
   * fractional heights, and the row above showed as a 1 px sliver at the top.
   */
  function measuredTop(viewport: HTMLElement, row: HTMLElement): number {
    return axis.rectStart(row.getBoundingClientRect(), viewport.getBoundingClientRect()) / cssZoom(viewport) + axis.scroll(viewport)
  }

  /**
   * The CSS `zoom` the list is drawn at (its own and its ancestors'). Client rectangles are in drawn pixels,
   * the scroll position in unzoomed ones: a distance between rectangles is divided by this before it meets a
   * scroll position, or a list in a page at 85% lands short by 15% of the rows mounted above the target.
   * Browsers without `currentCSSZoom` give the rectangles unzoomed already.
   */
  function cssZoom(viewport: HTMLElement): number {
    return (viewport as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1
  }

  /**
   * The reader's row is wherever the viewport is now. Call before the DOM changes.
   *
   * A scroll since the last look stands, though rows changed in the same tick: VS Code drops the
   * viewport start it would restore when the reader scrolls (viewModelImpl.ts onDidScroll:
   * _viewportStart.invalidate; _captureStableViewport asks isValid).
   * Keeps the previous anchor when no row can be found, and when the row the reader was on was just
   * removed (still on the screen until the patch): replaceRows anchored the row before the change.
   *
   * Keeps it too while the viewport stands where the browser cut it (isCut) and rows below are still to be mounted: they
   * bring the room, and the next hold the reader's place. `isMoved`: the view was put somewhere else on purpose.
   */
  function rememberAnchor(isMoved = false) {
    const viewport = options.viewport()
    if (!viewport) return
    if (!isMoved && isCut(viewport) && windowEnd.value < options.count()) return
    cutScroll = null
    isPinnedToEnd = !isRowsReplaced && isViewportAtListEnd(viewport)
    const scroll = axis.scroll(viewport)
    const index = findRowIndexAt(scroll, false)
    const row = index != null ? options.rowElement(index) : null
    if (row && index != null) {
      if (isAnchorAtRemoved && anchor && anchor.scrollTop === scroll) return
      // The scroll our own hold set is not the reader moving: keep the same words
      // anchored, or each hold would hand the anchor to whichever character the
      // re-wrap left at the top, and the reader's words would walk a line per step.
      const isOwnHold = scroll === heldScrollTop && textAnchor != null && row.contains(textAnchor.node)
      anchor = { index, offsetTop: measuredTop(viewport, row), offsetHeight: axis.size(row), scrollTop: scroll }
      // A row of a size the list told (rowSize) keeps that size whatever its content does: its words are looked for only before
      // the patch that gives it another one. The look is a hit test over the row, 2.8 ms at each Enter of a page of text; VS Code
      // holds a line's number and the distance to it, never its words (viewModelImpl.ts _captureStableViewport).
      const told = options.rowSize?.(index) ?? null
      if (told != null && Math.abs(told - anchor.offsetHeight) < 1) textAnchor = null
      else if (!isOwnHold) textAnchor = findTextAnchor(viewport, row)
    }
  }

  /** Where the browser cut a hold's write: the content was too short for the reader's place. */
  let cutScroll: number | null = null

  /**
   * The browser cut the scroll position: the content became too short for the remembered one, and the viewport stands at its
   * end (or still where a hold was cut, the content longer again). VS Code has no such state: its model sets the scroll height
   * and scrollTop together (scrollable.ts ScrollState, validateScrollPosition); here the browser cuts during layout, and its
   * scroll event comes before the resize observer. A reader who scrolls to that very end at the same moment looks the same: the
   * hold wins for that one event, for a wrong hold is undone by the reader's next scroll, a lost place by nothing.
   */
  function isCut(viewport: HTMLElement): boolean {
    if (!anchor || axis.isHorizontal) return false
    const scroll = axis.scroll(viewport)
    if (cutScroll != null && Math.abs(scroll - cutScroll) <= 1) return true
    const end = axis.scrollSize(viewport) - axis.client(viewport)
    return end < anchor.scrollTop - 1 && scroll >= end - 1
  }

  // ── Text anchor ───────────────────────────────────────────────────────────────
  //
  // The character at the top of the viewport, and how far below the viewport's top
  // it sat. A reflow (zoom, width) re-wraps the row; holding that character's line
  // in place keeps the very words the reader was on, where a row fraction drifts.

  let textAnchor: { node: Text; offset: number; top: number } | null = null
  /** The scrollTop the last hold left, so the scroll event it causes is recognised as ours. */
  let heldScrollTop: number | null = null
  /**
   * One-shot: the scrollTop a hold actually WROTE, so the one scroll event that write causes is recognised as ours and
   * skips the fill. Cleared by that event (takeOwnScroll); never set by a hold that left the scroll where it was, so a
   * reader who later returns to the same pixel (Ctrl+Home back to 0) is a reader's scroll and gets the fill.
   */
  let ownScrollTop: number | null = null

  /** After a hold: remembers where it left the viewport, and marks the scroll as ours only if the hold moved it. */
  function noteHold(viewport: HTMLElement, before: number) {
    heldScrollTop = axis.scroll(viewport)
    if (heldScrollTop === before) return
    ownScrollTop = heldScrollTop
    // the scroll event a write causes is dispatched in the next frame's scroll steps, before its animation callbacks: the mark
    // ends there, whether or not an event came (a write undone in the same task, a hidden window: a timer instead)
    const generation = ++ownScrollGeneration
    const view = viewport.ownerDocument.defaultView
    if (!view) return
    const expire = () => { if (generation === ownScrollGeneration) ownScrollTop = null }
    view.requestAnimationFrame(expire)
    // a hidden window runs no animation callbacks: a timer there only (on a busy thread a timer could beat the scroll event)
    view.setTimeout(() => { if (viewport.ownerDocument.visibilityState === 'hidden') expire() }, 100)
  }
  let ownScrollGeneration = 0

  function caretAt(x: number, y: number): { node: Node; offset: number } | null {
    const hostDocument = options.viewport()?.ownerDocument ?? document
    const doc = hostDocument as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    }
    if (doc.caretPositionFromPoint) {
      const position = doc.caretPositionFromPoint(x, y)
      return position ? { node: position.offsetNode, offset: position.offset } : null
    }
    const range = hostDocument.caretRangeFromPoint?.(x, y)
    return range ? { node: range.startContainer, offset: range.startOffset } : null
  }

  function textTop(node: Text, offset: number): number | null {
    if (!node.isConnected || node.length === 0) return null
    const start = Math.min(offset, node.length - 1)
    const range = node.ownerDocument.createRange()
    range.setStart(node, start)
    range.setEnd(node, start + 1)
    const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
    return rect && (rect.height > 0 || rect.width > 0) ? rect.top : null
  }

  /**
   * The first text line that starts inside the viewport — one the reader can see, not one cut off above. A list
   * across (rows side by side) holds rows, not lines: none there.
   */
  function findTextAnchor(viewport: HTMLElement, row: HTMLElement) {
    if (axis.isHorizontal) return null
    const box = viewport.getBoundingClientRect()
    const rowBox = row.getBoundingClientRect()
    const bottom = Math.min(box.bottom, rowBox.bottom)
    let y = Math.max(box.top, rowBox.top) + 2
    for (let probe = 0; probe < 2 && y < bottom; probe++) {
      const caret = caretAt(box.left + box.width / 2, y)
      if (!caret || caret.node.nodeType !== Node.TEXT_NODE || !row.contains(caret.node)) return null
      const node = caret.node as Text
      const top = textTop(node, caret.offset)
      if (top == null) return null
      if (top >= box.top) return { node, offset: caret.offset, top: top - box.top }
      // A line cut off at the top: try the line below it.
      const range = node.ownerDocument.createRange()
      range.setStart(node, Math.min(caret.offset, node.length - 1))
      range.setEnd(node, Math.min(caret.offset, node.length - 1) + 1)
      y = range.getBoundingClientRect().bottom + 2
    }
    return null
  }

  /** Puts the anchored character back at its distance below the viewport's top. The position that takes (the content may end before it), null when it cannot. */
  function holdTextAnchor(viewport: HTMLElement, row: HTMLElement): number | null {
    const text = textAnchor
    if (!text || !row.contains(text.node)) return null
    const top = textTop(text.node, text.offset)
    if (top == null) return null
    const delta = Math.round((top - viewport.getBoundingClientRect().top - text.top) / cssZoom(viewport))
    const before = axis.scroll(viewport)
    if (delta !== 0) setOwnScroll(viewport, before + delta)
    noteHold(viewport, before)
    return Math.max(0, before + delta)
  }

  /** The hold's position as the anchor's: the wanted one where the browser cut it, else where the viewport is. */
  function noteScroll(viewport: HTMLElement, wanted: number): number {
    const scroll = axis.scroll(viewport)
    const isShort = !axis.isHorizontal && scroll < wanted - 1
    cutScroll = isShort ? scroll : null
    return isShort ? wanted : scroll
  }

  /**
   * Call after the DOM changed (a patch, a layout change): puts the anchor row back
   * exactly where the reader saw it. The scroll is set ABSOLUTELY, from the row's
   * new offset and the remembered distance into it — not by the row's movement. An
   * extension that trims more above than it adds below leaves the content shorter
   * for a moment, and the browser clamps the scroll during that layout; a relative
   * correction would then stack on top of the clamp and land a screen early.
   *
   * The distance into the row is kept as a FRACTION of its height: when the row
   * re-wraps (a zoom, a width change) a fixed pixel offset would point at other
   * text, and a tall row would visibly slide under the reader.
   */
  function holdAnchor() {
    isAnchorAtRemoved = false
    const viewport = options.viewport()
    if (!viewport) return
    if (isPinnedToEnd && windowEnd.value >= options.count()) {
      const before = axis.scroll(viewport)
      setOwnScroll(viewport, axis.scrollSize(viewport))
      noteHold(viewport, before)
      rememberAnchor()
      return
    }
    if (!anchor) return
    const row = options.rowElement(anchor.index)
    if (!row) return
    const height = axis.size(row)
    // A re-wrapped row: hold the reader's words, not a pixel offset into the row.
    const held = height !== anchor.offsetHeight ? holdTextAnchor(viewport, row) : null
    if (held != null) {
      anchor.offsetTop = measuredTop(viewport, row)
      anchor.offsetHeight = height
      anchor.scrollTop = noteScroll(viewport, held)
      return
    }
    const offsetInto = anchor.scrollTop - anchor.offsetTop
    const scaled = anchor.offsetHeight > 0 && height !== anchor.offsetHeight
      ? Math.round(offsetInto * (height / anchor.offsetHeight))
      : offsetInto
    const top = measuredTop(viewport, row)
    const expected = Math.max(0, Math.round(top + scaled))
    const before = axis.scroll(viewport)
    // a row that did not move is left alone: writing the rounded position would end a smooth scroll under way, whose positions
    // are fractional (rows let go below the reader move nothing, yet a reveal of 243 px stopped after 44)
    if (before !== expected && Math.abs(before - (top + scaled)) > HOLD_EPSILON_PX) setOwnScroll(viewport, expected)
    noteHold(viewport, before)
    anchor.offsetTop = measuredTop(viewport, row)
    anchor.offsetHeight = height
    anchor.scrollTop = noteScroll(viewport, expected)
  }

  /**
   * On a scroll event, before the new position is remembered: the reader's scroll
   * is real and must be kept, so only a shift of the anchor row within the content
   * (a layout change that landed between the scroll and the observer that would
   * hold it) is corrected, relatively. A scroll that is the browser's cut (isCut) is not the reader's: the place is held
   * absolutely, as after a patch. Asked before takeOwnScroll, which forgets the reader's words on a reader's scroll. True then.
   */
  function holdAnchorThroughCut(): boolean {
    const viewport = options.viewport()
    if (!viewport || !isCut(viewport)) return false
    holdAnchor()
    return true
  }
  function holdAnchorThroughScroll() {
    const viewport = options.viewport()
    if (!viewport || !anchor) return
    const row = options.rowElement(anchor.index)
    if (!row) return
    const delta = Math.round(measuredTop(viewport, row) - anchor.offsetTop)
    if (delta !== 0) setOwnScroll(viewport, axis.scroll(viewport) + delta)
  }

  /**
   * The layout changed, and not by the scroller's own patch: the reader's row is held - from where the view is NOW. A scroll asked for
   * by the page (a caret brought into view) tells its event a frame later; a page that came in before that would else be held against
   * the place the view has just left, and put it back there (and a smooth scroll's step undone, which ends it). VS Code tells a scroll at once (scrollable.ts Scrollable._setState).
   * A view at the end of content that no longer reaches its place was not scrolled: the browser keeps it inside what is there.
   */
  function holdAnchorThroughLayout() {
    const viewport = options.viewport()
    if (!viewport || !anchor) return
    const scroll = axis.scroll(viewport)
    const end = axis.scrollSize(viewport) - axis.client(viewport), isCutShort = end < anchor.scrollTop - 1 && scroll >= end - 1
    if (scroll === anchor.scrollTop || isCut(viewport) || isCutShort) { holdAnchor(); return }
    holdAnchorThroughScroll()
    rememberAnchor()
  }

  /** The view was scrolled, by the reader or a landing: where it is now says again whether the end is what is read. */
  function viewScrolled(): void { isRowsReplaced = false }

  /**
   * For a scroll event: true when it is the one our last hold's write caused (the viewport is where that write left it).
   * One-shot - the mark is cleared either way, and a reader's scroll also forgets the held position, so the text anchor
   * is taken afresh for the reader.
   */
  function takeOwnScroll(): boolean {
    const viewport = options.viewport()
    const own = viewport != null && ownScrollTop != null && axis.scroll(viewport) === ownScrollTop
    ownScrollTop = null
    if (!own) heldScrollTop = null
    return own
  }

  // ── Landing ───────────────────────────────────────────────────────────────────

  // Bumped by every landing. A landing whose rows arrive after a newer one started
  // must not apply: two jumps in flight would otherwise resolve in fetch order, and
  // the earlier one would yank the view away from where the reader just went.
  let landingGeneration = 0
  /** The row the newest landing goes to: replaceRows moves it with the list while its rows are asked for. */
  let landingRow: { index: number } | null = null

  /**
   * Asks for rows, then applies a window change and waits for its render. False —
   * and nothing applied — when the rows are unavailable or a newer landing has
   * superseded this one.
   */
  async function prepareWindow(
    generation: number, start: number, end: number, apply: (start: number) => void, isStartOnBlock = false,
  ): Promise<boolean> {
    landingAskedFor = generation
    try {
      await options.ensureRows(start, end)
      if (isStartOnBlock) start = await blockAlignedStart(start)
    } catch {
      endLandingRequest(generation)
      return false
    }
    if (generation !== landingGeneration) return false
    // Still held: landAt ends the request once the scroll is set.
    apply(start)
    await whenPatched()
    return true
  }

  /**
   * A window start chosen by blockStartOf, re-checked once its rows were asked for: the ask can
   * teach the block plan (a stretch's weight learned with the rows) that the start lies inside a
   * flowing block. The rest of that block is asked for too, until the start is on a block
   * boundary, so the window never opens mid-paragraph. When the rest of the block cannot be had,
   * the start reached so far stands (its rows are there; the next plan change - snapToBlocks - or the next upward extension aligns it). Never rejects.
   */
  async function blockAlignedStart(start: number): Promise<number> {
    // A block's start is final once its stretch is known; a few rounds cover a plan still learning.
    for (let round = 0; round < 4; round++) {
      const blockStart = blockStartOf(start)
      if (blockStart >= start) return start
      try {
        await options.ensureRows(blockStart, start)
      } catch {
        return start
      }
      start = blockStart
    }
    return start
  }

  /** Abandons any landing in flight: it will not move the view when its rows arrive. */
  function cancelLanding() {
    landingGeneration++
  }

  /**
   * Puts the row at the top of the viewport (or its bottom at the bottom, for
   * 'end'), rebuilding the window around it first when it is not mounted — after
   * its rows have been asked for, so the one render has their content. A mounted
   * target near the window's end first gets the rows below it, so the landing has
   * text under it rather than a gap. Exact: the scroll is set from the row's real
   * position once it is in the DOM. Does nothing when the rows cannot be had.
   * Resolves true when it landed (the row mounted, the scroll set); false when it did
   * not - no rows, the rows not to be had, or cancelled / superseded by a newer landing.
   */
  async function landAt(index: number, landing: WindowedScrollerLandingOptions = {}): Promise<boolean> {
    const count = options.count()
    if (count <= 0) return false
    const target = Math.max(0, Math.min(index, count - 1))
    const generation = ++landingGeneration
    const goal = landingRow = { index: target }
    const viewportNow = options.viewport()
    const edge = viewportNow ? edgePx(viewportNow) : MIN_EDGE_PX
    const wantEnd = Math.min(count, target + rowsCovering(target, 1, edge + (viewportNow ? axis.client(viewportNow) : 0), ROWS_BELOW_ON_REBUILD))
    if (landing.fresh || !isRowInWindow(target) || !options.rowElement(target)) {
      const start = blockStartOf(Math.max(0, target - rowsCovering(target - 1, -1, edge, ROWS_ABOVE_ON_REBUILD)))
      // Fetching the rows can shrink the count (a list whose length was an estimate
      // until its rows were read): a target now past the end lands on the new last
      // row instead of mounting an empty window beyond it — a blank screen.
      let isTargetPastEnd = false
      const applied = await prepareWindow(generation, start, wantEnd, (alignedStart) => {
        const shift = goal.index - target
        if (goal.index >= options.count()) { isTargetPastEnd = true; return }
        // Nothing to hold through the rebuild: the view is leaving wherever it was. The blank of an
        // extension this landing supersedes goes too.
        clearPlaceholders()
        anchor = null
        isPinnedToEnd = false
        windowStart.value = shift === 0 ? alignedStart : blockStartOf(Math.max(0, alignedStart + shift))
        windowEnd.value = Math.min(wantEnd + shift, options.count())
      }, true)
      if (isTargetPastEnd) return landAt(options.count() - 1, { align: landing.align ?? 'end' })
      if (!applied) return landingNotApplied()
    } else if (windowEnd.value < wantEnd) {
      let isTargetPastEnd = false
      const applied = await prepareWindow(generation, windowEnd.value, wantEnd, () => {
        if (goal.index >= options.count()) { isTargetPastEnd = true; clampToCount(); return }
        windowEnd.value = Math.min(Math.max(windowEnd.value, wantEnd + goal.index - target), options.count())
        clampToCount()
      })
      if (isTargetPastEnd) return landAt(options.count() - 1, { align: landing.align ?? 'end' })
      if (!applied) return landingNotApplied()
    }
    // Cancelled (or superseded) after the window moved: the reader moved on, but
    // the new rows still need an anchor to hold and their neighbours filled.
    if (generation !== landingGeneration) {
      rememberAnchor()
      fill()
      return false
    }
    const viewport = options.viewport()
    const row = options.rowElement(goal.index)
    if (!viewport || !row) {
      endLandingRequest(generation)
      return false
    }
    // A positive offset is a saved position partway down the row; one that no
    // longer fits (the row re-wrapped at another zoom or width) lands at its top
    // rather than inside the row after it.
    const requested = landing.offsetPx ?? 0
    const offset = requested > 0 && requested >= axis.size(row) ? 0 : requested
    // offsetHeight is rounded down; a row of fractional height would be clipped by
    // that fraction at the bottom, so the end landing rounds the other way.
    // offsetTop is rounded too, and rows of fractional height put the target's real
    // top up to a pixel below it: the row above then showed as a 1 px sliver at the
    // top (read as "first visible"). Land on the measured top, to the nearest pixel.
    const viewportRect = viewport.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const scroll = axis.scroll(viewport)
    const zoom = cssZoom(viewport)
    setOwnScroll(viewport,
      landing.align === 'end'
        ? Math.ceil(axis.rectEnd(rowRect, viewportRect) / zoom + scroll - axis.client(viewport) + offset)
        : Math.max(0, Math.round(axis.rectStart(rowRect, viewportRect) / zoom + scroll + offset)))
    endLandingRequest(generation)
    viewScrolled()
    rememberAnchor(true)
    fill()
    return true
  }

  /**
   * A landing that applied nothing (its rows not to be had, or cancelled / superseded)
   * leaves the reader in the window they were in. Fills it: fill was held back while
   * the landing's rows were being fetched, and the reader may have scrolled to the
   * window's edge meanwhile - where no further scroll event will come to ask again.
   */
  function landingNotApplied(): false {
    fill()
    return false
  }

  /**
   * The row source changed under the mounted window (a text version swap): asks
   * for the window's rows again. The rows re-render as their new content arrives,
   * and the update hooks hold the reader's row through the height changes.
   */
  async function refreshRows(): Promise<void> {
    if (windowEnd.value <= windowStart.value) return
    try {
      await options.ensureRows(windowStart.value, windowEnd.value)
    } catch {
      // Unavailable for now; the next extension or landing asks again.
    }
  }

  /**
   * The blocks changed under the mounted window (flow mode switched on, or the
   * plan's inputs — landmarks, weights — arrived after the window was built): moves
   * the window's start back to the start of its block, so the top edge again lies
   * on a block boundary. The update hooks hold the reader's words through the
   * regrouping it causes.
   */
  async function snapToBlocks(): Promise<void> {
    const startBefore = windowStart.value
    const endBefore = windowEnd.value
    const start = blockStartOf(startBefore)
    if (endBefore <= startBefore || start === startBefore) return
    const request = beginGrowthRequest()
    try {
      await options.ensureRows(start, startBefore)
    } catch {
      endGrowthRequest(request)
      return
    }
    endGrowthRequest(request)
    if (windowStart.value === startBefore && windowEnd.value === endBefore) windowStart.value = start
    await whenPatched()
    fill()
  }

  // ── Growing and trimming ──────────────────────────────────────────────────────

  function edgePx(viewport: HTMLElement) {
    return Math.max(MIN_EDGE_PX, axis.client(viewport))
  }

  /**
   * How many rows from `from`, going `step` (1: on, -1: back), cover `px` by their exact sizes (rowSize) - at most
   * `limit`, and `limit` when their sizes are not known. At least one.
   */
  function rowsCovering(from: number, step: 1 | -1, px: number, limit: number): number {
    if (!options.rowSize) return limit
    const count = options.count()
    let rows = 0, covered = 0
    for (let index = from; rows < limit && covered < px && index >= 0 && index < count; index += step) {
      const size = options.rowSize(index)
      if (size == null) return limit
      covered += size
      rows++
    }
    return Math.max(1, rows)
  }

  /**
   * Extends the window toward an edge the viewport is near. Call on scroll, on content
   * resize, and when the reader pushes on (wheel, touch, keys): a viewport already at the
   * very end of the mounted rows does not scroll, so no scroll event comes to ask again.
   * Never before the first window exists: that window is built AT the start row (an argument of
   * the scroller's creation), and growing an empty window would grow it from row 0 - the top of
   * the list painted first, then replaced.
   */
  function fill() {
    const viewport = options.viewport()
    if (viewport && windowEnd.value > windowStart.value && placeholdersPx() > 0) {
      const target = rowBeyondBlank(viewport)
      if (target != null && !(landingAskedFor != null && landingAskedFor === landingGeneration)) {
        // The reader has scrolled through the blank to its far end: the rows it stands for are not
        // here yet and may be slow to come. Do not wait for them - land where the estimates say the
        // reader is now (the scrollbar's own jump), so a fast fling can never be held at an edge. The
        // landing supersedes the slow extension; the newest position wins.
        clearPlaceholders()
        void landAt(target)
        return
      }
    }
    if (!viewport || isWindowChangePending() || windowEnd.value <= windowStart.value) return
    const count = options.count()
    const scroll = axis.scroll(viewport)
    measureScrollSpeed(scroll)
    const edge = edgePx(viewport)
    const belowViewport = axis.scrollSize(viewport) - scroll - axis.client(viewport)
    if (windowEnd.value < count && belowViewport < edge) {
      void extend('bottom', rowsToExtend(viewport, 'bottom', edge - belowViewport))
    } else {
      // nothing to grow below; more mounted there than the far side keeps (a landing's or a change's rows that turned out
      // taller than needed): the rows past it go, as a scroll would trim them (rows below move nothing on screen). The rows a
      // scroll going on will reach stay (rowsToExtend mounted them), until it rests (trimAtRest)
      const aheadPx = scrollSpeedPxPerMs * LOOKAHEAD_MS
      if (belowViewport > keepPx(viewport) + aheadPx) trimBottom(viewport, aheadPx)
      if (windowStart.value > 0 && scroll < edge) void extend('top', rowsToExtend(viewport, 'top', edge - scroll))
      // and above: the rows past the near side's keep go too, once a whole extension edge of them has gathered (the window's
      // anchor holds the reader still, as for extend). While the view moves they wait (trimTop, trimAtRest)
      else if (scroll > keepPx(viewport) + edge) trimTop(viewport)
    }
  }

  /** The view came to rest: the rows far above it that waited go (trimTop), and those below that a longer scroll would have reached. */
  function trimAtRest() {
    const viewport = options.viewport()
    if (!viewport || isWindowChangePending()) return
    trimBottom(viewport)
    if (axis.scroll(viewport) > keepPx(viewport) + edgePx(viewport)) trimTop(viewport)
  }

  let lastScrolledAt = -Infinity
  let lastScrollTop = 0
  let scrollSpeedPxPerMs = 0
  /** The moves going on began with the reader's push (a fling goes on after the finger). */
  let isReadersScroll = false

  /** The scroller sets the scroll itself (a hold, a landing): the reader has not moved by that, so their speed is measured on from there. */
  function setOwnScroll(viewport: HTMLElement, to: number): void {
    const before = axis.scroll(viewport), end = axis.scrollSize(viewport) - axis.client(viewport)
    // (nor by the browser's cut, where the content became shorter than the place)
    if (end < lastScrollTop - 1 && before >= end - 1) lastScrollTop = before
    axis.setScroll(viewport, to)
    lastScrollTop += axis.scroll(viewport) - before
  }

  const isPushedByHand = () => performance.now() - (options.readerPushedAt?.() ?? -Infinity) < SCROLL_GOES_ON_MS

  /**
   * How fast the reader scrolls, from one move to the next. A move the page makes (a caret brought into view) is no speed, nor is the reader's
   * first: taken for one, it mounted the pages of 600 ms of scrolling that never came (five pages at one press of a held Enter, which
   * brings its line into view in two moves).
   */
  function measureScrollSpeed(scroll: number): void {
    const now = performance.now(), elapsed = now - lastScrolledAt, goesOn = elapsed < SCROLL_GOES_ON_MS
    if (scroll === lastScrollTop) { if (!goesOn) scrollSpeedPxPerMs = 0; return }
    isReadersScroll = (goesOn && isReadersScroll) || isPushedByHand()
    if (elapsed > 0) scrollSpeedPxPerMs = goesOn && isReadersScroll ? Math.abs(scroll - lastScrollTop) / elapsed : 0
    lastScrolledAt = now
    lastScrollTop = scroll
  }

  /**
   * The row the reader is at when they have scrolled to the far end of a blank (see extend): its
   * estimated position, a screen further on so the landing is ahead of a fling rather than behind it.
   * Null while the blank still has room to scroll into.
   */
  function rowBeyondBlank(viewport: HTMLElement): number | null {
    const mounted = windowEnd.value - windowStart.value
    const scrollSize = axis.scrollSize(viewport)
    const scroll = axis.scroll(viewport)
    const client = axis.client(viewport)
    const contentPx = scrollSize - placeholdersPx()
    if (mounted <= 0 || contentPx <= 0) return null
    const averageRowPx = Math.max(1, contentPx / mounted)
    if (placeholderBottomPx.value > 0 && scroll + client >= scrollSize - 2) {
      const seenBeyondPx = scroll + client - (placeholderTopPx.value + contentPx)
      return Math.min(options.count() - 1, windowEnd.value + Math.ceil((Math.max(0, seenBeyondPx) + client) / averageRowPx))
    }
    if (placeholderTopPx.value > 0 && scroll <= 2) {
      return Math.max(0, windowStart.value - Math.ceil((placeholderTopPx.value + client) / averageRowPx))
    }
    return null
  }

  /**
   * The rows covering the extension edge (at most EXTEND_ROWS) plus whatever covers `shortfallPx` of edge already lost
   * and the next LOOKAHEAD_MS of scrolling, at the mounted average. Rows of known size (rowSize) can be as tall as the screen
   * (pages): only what covers the shortfall and the scrolling, and a quarter of the edge so that rows of a line do not come one by one -
   * the whole edge where the reader scrolls by hand (readerPushedAt), whose first move tells no speed yet.
   * VS Code draws the lines in view and none ahead (viewLayer.ts ViewLayerRenderer.render); a page is ahead here, as its text is read from the file.
   */
  function rowsToExtend(viewport: HTMLElement, side: 'top' | 'bottom', shortfallPx: number): number {
    const aheadPx = Math.max(0, shortfallPx) + scrollSpeedPxPerMs * LOOKAHEAD_MS
    const next = side === 'bottom' ? windowEnd.value : windowStart.value - 1
    if (options.rowSize?.(next) != null) return rowsCovering(next, side === 'bottom' ? 1 : -1, aheadPx + edgePx(viewport) / (isPushedByHand() ? 1 : 4), MAX_EXTEND_ROWS)
    const mounted = windowEnd.value - windowStart.value
    if (mounted <= 0) return EXTEND_ROWS
    const averageRowPx = Math.max(1, (axis.scrollSize(viewport) - placeholdersPx()) / mounted)
    const edgeRows = Math.min(EXTEND_ROWS, Math.ceil(edgePx(viewport) / averageRowPx))
    return Math.min(MAX_EXTEND_ROWS, edgeRows + Math.ceil(aheadPx / averageRowPx))
  }

  /**
   * Asks for the next rows on one side, then mounts them and trims the far side.
   * The component's update hooks hold the anchor through the render.
   *
   * Dropped if the window changed meanwhile (a landing, rows replaced, the count
   * shrinking): the new window is then filled afresh. Dropped too if the rows cannot
   * be had - and then NOT asked again here: the reader's next move asks (fill runs on
   * scroll and on a push against the edge), so a failing source costs one request per
   * reader move, never a loop.
   */
  /** Window extensions under way (extend: asked, until mounted or dropped), and who waits for none to be. */
  let extensionsInFlight = 0
  const extensionWaiters: (() => void)[] = []
  /** Resolves once no window extension is under way (at once when none is). */
  function whenExtended(): Promise<void> {
    return extensionsInFlight === 0 ? Promise.resolve() : new Promise(resolve => { extensionWaiters.push(resolve) })
  }

  async function extend(side: 'top' | 'bottom', rows: number) {
    extensionsInFlight++
    try { await extendWindow(side, rows) } finally {
      if (--extensionsInFlight === 0) for (const resolve of extensionWaiters.splice(0)) resolve()
    }
  }

  async function extendWindow(side: 'top' | 'bottom', rows: number) {
    const startBefore = windowStart.value
    const endBefore = windowEnd.value
    // Upward, the whole block the step reaches into comes along.
    let addStart = side === 'bottom' ? endBefore : blockStartOf(Math.max(0, startBefore - rows))
    const addEnd = side === 'bottom' ? Math.min(options.count(), endBefore + rows) : startBefore
    const request = beginGrowthRequest()
    // While the rows are fetched, a blank stretch the size of their estimate (mounted
    // average) lies on the side they will be added, so a fast scroll keeps moving instead of
    // clamping at the end of the mounted rows. Gone in the very patch the rows arrive in.
    const viewportBefore = options.viewport()
    const mountedRows = endBefore - startBefore
    // Measured before any blank is added: the "did the rows add height?" check below compares with it.
    const heightBefore = viewportBefore ? axis.scrollSize(viewportBefore) : 0
    // The rows are asked for at once, in this very tick: the blank must not delay the request.
    const asking = options.ensureRows(addStart, addEnd)
    asking.catch(() => { /* handled where it is awaited */ })
    if (viewportBefore && mountedRows > 0) {
      const estimatePx = Math.round((heightBefore / mountedRows) * (addEnd - addStart))
      if (side === 'bottom') {
        placeholderBottomPx.value = estimatePx
      } else {
        const scrollBeforeBlank = axis.scroll(viewportBefore)
        placeholderTopPx.value = estimatePx
        await whenPatched()
        // The blank pushes the rows down: scroll by its height so the reader stays on their row,
        // with the blank above them to scroll into. Our own hold, not a move of the reader's.
        // Not when the render the blank caused already did it (the update hook holds the anchor row): a
        // second shift would stack on it and throw the view to the end of the list - the first window of a
        // list opened deep, whose rows above arrive at once.
        const beforeShift = axis.scroll(viewportBefore)
        if (beforeShift === scrollBeforeBlank) setOwnScroll(viewportBefore, scrollBeforeBlank + estimatePx)
        noteHold(viewportBefore, beforeShift)
        rememberAnchor()
      }
    }
    try {
      await asking
      // Upward: the block the new top reaches into may only now be known to flow (see blockAlignedStart).
      if (side === 'top') addStart = await blockAlignedStart(addStart)
    } catch {
      clearPlaceholders()
      endGrowthRequest(request)
      return
    }
    endGrowthRequest(request)
    const viewport = options.viewport()
    if (!viewport) { clearPlaceholders(); return }
    if (windowStart.value !== startBefore || windowEnd.value !== endBefore) {
      clearPlaceholders()
      // Measure the new window once it is in the DOM, not before.
      await nextTick()
      fill()
      return
    }
    clearPlaceholders()
    if (side === 'bottom') {
      // The count may have shrunk while the rows were fetched.
      windowEnd.value = Math.min(addEnd, options.count())
      trimTop(viewport)
    } else {
      windowStart.value = addStart
      trimBottom(viewport)
    }
    await whenPatched()
    // Rows that added no height: growing on at once would mount the whole list. The
    // reader's next move asks for more.
    if (axis.scrollSize(viewport) === heightBefore) return
    // One step may not have been enough (a landing near the end of a short book, a
    // zoom-out that halved every row).
    fill()
  }

  function keepPx(viewport: HTMLElement) {
    return edgePx(viewport) * TRIM_KEEP_EDGES
  }

  /**
   * Whole blocks only: a block goes once its last row is above the limit. While the view moves, only what is past MOVING_KEEP_EDGES:
   * the hold of the reader's row writes the scroll position, and that ends the browser's smooth scroll. VS Code moves a running
   * scroll's end instead (scrollable.ts setScrollDimensions -> SmoothScrollingOperation.acceptScrollDimensions); the browser gives
   * no way to ask for its scroll's end.
   */
  function trimTop(viewport: HTMLElement) {
    if (options.isMoving?.() && axis.scroll(viewport) <= edgePx(viewport) * MOVING_KEEP_EDGES) return
    const limit = axis.scroll(viewport) - keepPx(viewport)
    let start = windowStart.value
    while (true) {
      const end = blockEndOf(start)
      if (end >= windowEnd.value) break
      const last = options.rowElement(end - 1)
      if (!last || axis.offset(last) + axis.size(last) >= limit) break
      start = end
    }
    windowStart.value = start
  }

  /** `aheadPx`: more kept below, for a scroll going on. */
  function trimBottom(viewport: HTMLElement, aheadPx = 0) {
    const limit = axis.scroll(viewport) + axis.client(viewport) + keepPx(viewport) + aheadPx
    let end = windowEnd.value
    while (end > windowStart.value + 1) {
      const row = options.rowElement(end - 1)
      if (!row || axis.offset(row) <= limit) break
      end--
    }
    windowEnd.value = end
  }

  // ── Rows inserted or removed mid-list ─────────────────────────────────────────

  /** Rows added less rows removed by replaceRows since the last patch: the count prop has them after it. */
  let rowsNotCounted = 0

  /** Rows from the window's start to past the viewport's far edge plus the extension edge, at the mounted rows' average size. */
  function rowsCoveringViewport(viewport: HTMLElement, mounted: number): number | null {
    const mountedPx = axis.scrollSize(viewport) - placeholdersPx()
    if (mountedPx <= 0) return null                                    // not measured (no layout yet)
    const averageRowPx = Math.max(1, mountedPx / mounted)
    const farPx = axis.scroll(viewport) + axis.client(viewport) + edgePx(viewport) - placeholderTopPx.value
    return Math.max(1, Math.ceil(farPx / averageRowPx))
  }

  /**
   * The most new rows one change mounts: what covers the viewport and its edge (before any layout: as many as were mounted). A large
   * expand under the reader shows no blank space then, and a relayout replacing rows step by step (the Pages view after a page setup
   * change) mounts no pile of pages. Few new rows all come, beside the mounted ones; settleAfterPatch trims what is then too many.
   */
  function newRowsBound(viewport: HTMLElement | null, mounted: number): number {
    const covering = viewport ? rowsCoveringViewport(viewport, Math.max(1, mounted)) : null
    return Math.min(MAX_EXTEND_ROWS, covering ?? Math.max(1, mounted))
  }

  /**
   * The list changed shape in ONE place: the `removed` rows from `at` became `inserted`
   * new rows (a tree node expanded or collapsed). Call synchronously BEFORE the patch
   * that renders the new count, then remap the index-keyed row elements the same way.
   * Indexes below `at` keep their meaning; indexes from `at + removed` move by the
   * difference. The window and the anchor move with their rows, so the reader's row
   * stays pixel-still however many rows changed above it - the update hooks hold it
   * as for any other patch.
   *
   * A change overlapping the window keeps every mounted row that is left, and the new rows
   * between them. More new rows than cover the viewport and its edge (newRowsBound) are not all mounted: the side the
   * reader is on is kept - below the change, the window restarts after it (fill re-grows the rows above); otherwise the
   * window keeps its top and mounts what covers the viewport and its edge (fill grows it as the reader goes). A reader whose
   * top row was itself removed is held on the row before the change; so is a window whose rows were
   * all removed with no row after them (the end of the list deleted).
   */
  function replaceRows(at: number, removed: number, inserted: number) {
    // the count prop is that of the last patch: the changes since then are not in it
    const count = options.count() + rowsNotCounted
    const delta = inserted - removed
    const changeEnd = at + removed
    isRowsReplaced = true
    // where the reader is now: they may have scrolled since the last look (the update hook looks for a change that does not overlap the window)
    if (at < windowEnd.value && changeEnd > windowStart.value) rememberAnchor()
    rowsNotCounted += delta
    // a landing on its way goes to its row, whatever number it has now (one taken out: where it was)
    if (landingRow && landingRow.index >= at) landingRow.index = landingRow.index >= changeEnd ? landingRow.index + delta : Math.min(landingRow.index, Math.max(at + inserted - 1, 0))
    const start = windowStart.value
    const end = windowEnd.value
    const viewport = options.viewport()
    // the reader's row is read only for a change that overlaps the window: reading the scroll after the rows' DOM changed forces
    // a layout, and changes wholly above or below the window (a layout going on far away) need none.
    // A change before this one not patched yet: its new rows have no element to look at - the anchor moved with its row then
    const readerIndexOf = () => viewport && end > start ? findRowIndexAt(axis.scroll(viewport), false) ?? anchor?.index ?? null : null
    let readerIndex: number | null
    if (end <= at) {
      // Wholly below the window: nothing mounted moves.
    } else if (start >= changeEnd) {
      windowStart.value = start + delta
      windowEnd.value = end + delta
    } else if ((readerIndex = readerIndexOf()) != null && readerIndex >= changeEnd && inserted > newRowsBound(viewport, end - start)) {
      windowStart.value = changeEnd + delta
      windowEnd.value = end + delta
    } else if (at > 0 && inserted === 0 && start >= at && changeEnd >= count) {
      windowStart.value = blockStartOf(at - 1)
      windowEnd.value = at
    } else {
      windowStart.value = Math.min(start, at)
      const bound = newRowsBound(viewport, end - start)
      const newEnd = inserted > bound ? windowStart.value + bound : Math.max(at + inserted, end + delta)
      windowEnd.value = Math.max(windowStart.value + 1, newEnd)
    }
    // The count prop may not have caught up yet: clampToCount runs when it does.
    if (windowStart.value > windowEnd.value) windowStart.value = windowEnd.value
    textAnchor = null
    if (anchor) {
      if (anchor.index >= changeEnd) anchor.index += delta
      else if (anchor.index >= at) {
        const previous = at - 1
        const row = previous >= windowStart.value ? options.rowElement(previous) : null
        anchor = row && viewport
          ? { index: previous, offsetTop: measuredTop(viewport, row), offsetHeight: axis.size(row), scrollTop: axis.scroll(viewport) }
          : null
        isAnchorAtRemoved = anchor !== null
      }
    }
    void nextTick().then(() => { rowsNotCounted = 0 })
    // wholly above: the same rows under other numbers, nothing to trim or to ask for (VS Code: onLinesInserted moves _rendLineNumberStart alone)
    const isSameRows = start >= changeEnd
    if (!isSameRows && (windowStart.value !== start || windowEnd.value !== end)) void settleAfterPatch()
  }

  /**
   * A change that moved or grew the window: once the new rows are drawn, the window is within the list (two changes before one patch
   * leave the count as it was, and no count change comes to ask), and the rows far outside the viewport go, so that a held Enter mounts
   * no more rows than scrolling does. VS Code: viewLayer.ts RenderedLinesCollection.onLinesInserted takes as many lines off the end as came in.
   */
  async function settleAfterPatch() {
    await whenPatched()
    const { value: start } = windowStart, { value: end } = windowEnd
    clampToCount()
    if (windowStart.value !== start || windowEnd.value !== end) await whenPatched()
    // another change not drawn yet (an extension's blank above, set by a jump in the same tick): the view is not where its rows say
    while (patchesPending > 0) await nextTick()
    const viewport = options.viewport()
    // a landing on its way: its rows are far from the viewport until it scrolls to them (it fills the window itself)
    if (!viewport || (landingAskedFor != null && landingAskedFor === landingGeneration)) return
    trimTop(viewport)
    trimBottom(viewport)
    fill()
  }

  return {
    windowStart,
    windowEnd,
    placeholderBottomPx,
    placeholderTopPx,
    isRowInWindow,
    clampToCount,
    replaceRows,
    findRowIndexAt,
    rememberAnchor,
    holdAnchor,
    holdAnchorThroughCut,
    trimAtRest,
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
  }
}
