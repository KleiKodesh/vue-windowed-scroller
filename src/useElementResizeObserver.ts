import { ref, toValue, watch, onScopeDispose, type MaybeRefOrGetter } from 'vue'

type Target = MaybeRefOrGetter<Element | null | undefined>

/**
 * @internal A ResizeObserver built from the window the element is DRAWN in.
 *
 * VueUse's useResizeObserver / useElementSize always construct the page realm's global
 * `ResizeObserver` (their `window` option only gates support). When the scroller is drawn into
 * a popup of the page (see provideScrollerHostWindow), that observer reports the popup's
 * elements only while the page's own window is drawing frames - a hidden opener never does, so
 * sizes froze at their first value. The element's own window's observer always reports.
 */
export function useElementResizeObserver(target: Target, callback: ResizeObserverCallback): void {
  let observer: ResizeObserver | undefined
  const stopWatch = watch(
    () => toValue(target),
    (element) => {
      observer?.disconnect()
      observer = undefined
      const view = element?.ownerDocument.defaultView as (Window & typeof globalThis) | null | undefined
      if (!element || !view?.ResizeObserver) return
      observer = new view.ResizeObserver(callback)
      observer.observe(element)
    },
    { immediate: true, flush: 'post' },
  )
  onScopeDispose(() => {
    stopWatch()
    observer?.disconnect()
  })
}

/** @internal An element's content-box height, kept current by useElementResizeObserver. */
export function useElementHeight(target: Target) {
  return useElementExtent(target, () => false)
}

/** @internal An element's content-box extent - its width when `horizontal()`, else its height - kept current. */
export function useElementExtent(target: Target, horizontal: () => boolean) {
  const extent = ref(0)
  let width = 0
  let height = 0
  const show = () => { extent.value = horizontal() ? width : height }
  watch(
    () => toValue(target),
    (element) => {
      // as VueUse seeds it, until the first observation
      width = element && 'offsetWidth' in element ? (element as HTMLElement).offsetWidth : 0
      height = element && 'offsetHeight' in element ? (element as HTMLElement).offsetHeight : 0
      show()
    },
    { immediate: true, flush: 'post' },
  )
  watch(horizontal, show)
  useElementResizeObserver(target, ([entry]) => {
    if (!entry) return
    width = entry.contentRect.width
    height = entry.contentRect.height
    show()
  })
  return extent
}
