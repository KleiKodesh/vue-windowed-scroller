/**
 * The axis a WindowedScroller lists its rows along: down (`vertical`, the default) or across
 * (`horizontal`, a row of pages or cards). Everything that windows - the anchor, landings,
 * growing and trimming, the scrollbar's mapping - measures through this, so it reads the same
 * on both axes: a "position" is the distance from the list's START along the axis, a "size"
 * an extent along it.
 *
 * Horizontal follows the viewport's writing direction, as native scrolling does: in a
 * right-to-left viewport the list starts at the right, and the browser reports scrollLeft from
 * 0 (the right end) to -max. Here it is the positive distance from the start either way.
 */

export type WindowedScrollerAxis = 'vertical' | 'horizontal'

export interface ScrollAxis {
  readonly isHorizontal: boolean
  /** The viewport reads right to left (horizontal only: the list starts at the right). Set by the scroller. */
  isRightToLeft: boolean
  /** How far the viewport is scrolled from the list's start. */
  scroll(viewport: HTMLElement): number
  setScroll(viewport: HTMLElement, position: number): void
  /** The viewport's visible extent along the axis. */
  client(viewport: HTMLElement): number
  /** The viewport's visible extent across the axis. */
  crossClient(viewport: HTMLElement): number
  /** The scrollable extent along the axis. */
  scrollSize(viewport: HTMLElement): number
  /** A row's offset from the content's start along the axis (layout pixels, rounded as offsetTop is). */
  offset(row: HTMLElement): number
  /** A row's extent along the axis (rounded as offsetHeight is). */
  size(row: HTMLElement): number
  /** Where a client rectangle starts along the axis, measured from the viewport's start edge (fractional). */
  rectStart(rect: DOMRectReadOnly, viewportRect: DOMRectReadOnly): number
  /** Where a client rectangle ends along the axis, measured from the viewport's start edge (fractional). */
  rectEnd(rect: DOMRectReadOnly, viewportRect: DOMRectReadOnly): number
}

const VERTICAL: Omit<ScrollAxis, 'isRightToLeft'> = {
  isHorizontal: false,
  scroll: (viewport) => viewport.scrollTop,
  setScroll: (viewport, position) => { viewport.scrollTop = position },
  client: (viewport) => viewport.clientHeight,
  crossClient: (viewport) => viewport.clientWidth,
  scrollSize: (viewport) => viewport.scrollHeight,
  offset: (row) => row.offsetTop,
  size: (row) => row.offsetHeight,
  rectStart: (rect, viewportRect) => rect.top - viewportRect.top,
  rectEnd: (rect, viewportRect) => rect.bottom - viewportRect.top,
}

export function createScrollAxis(axis: WindowedScrollerAxis): ScrollAxis {
  if (axis === 'vertical') return { ...VERTICAL, isRightToLeft: false }
  const horizontal: ScrollAxis = {
    isHorizontal: true,
    isRightToLeft: false,
    scroll: (viewport) => (horizontal.isRightToLeft ? -viewport.scrollLeft : viewport.scrollLeft),
    setScroll: (viewport, position) => { viewport.scrollLeft = horizontal.isRightToLeft ? -position : position },
    client: (viewport) => viewport.clientWidth,
    crossClient: (viewport) => viewport.clientHeight,
    scrollSize: (viewport) => viewport.scrollWidth,
    // offsetLeft is measured from the content element's left edge; from the right one in a right-to-left list
    offset: (row) => horizontal.isRightToLeft
      ? ((row.offsetParent as HTMLElement | null)?.offsetWidth ?? 0) - row.offsetLeft - row.offsetWidth
      : row.offsetLeft,
    size: (row) => row.offsetWidth,
    rectStart: (rect, viewportRect) => (horizontal.isRightToLeft ? viewportRect.right - rect.right : rect.left - viewportRect.left),
    rectEnd: (rect, viewportRect) => (horizontal.isRightToLeft ? viewportRect.right - rect.left : rect.right - viewportRect.left),
  }
  return horizontal
}
