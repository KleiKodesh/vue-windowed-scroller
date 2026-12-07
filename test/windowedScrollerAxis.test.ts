import { describe, expect, it } from 'vitest'
import { createScrollAxis } from '../src/windowedScrollerAxis'

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRectReadOnly

describe('createScrollAxis', () => {
  it('vertical: positions are scrollTop and offsetTop', () => {
    const axis = createScrollAxis('vertical')
    const viewport = { scrollTop: 120, scrollHeight: 5000, clientHeight: 400, clientWidth: 300 } as HTMLElement
    expect(axis.scroll(viewport)).toBe(120)
    axis.setScroll(viewport, 200)
    expect(viewport.scrollTop).toBe(200)
    expect(axis.rectStart(rect(0, 150, 10, 30), rect(0, 100, 300, 400))).toBe(50)
    expect(axis.rectEnd(rect(0, 150, 10, 30), rect(0, 100, 300, 400))).toBe(80)
  })

  it('horizontal, left to right: positions are scrollLeft and offsetLeft', () => {
    const axis = createScrollAxis('horizontal')
    const viewport = { scrollLeft: 90, scrollWidth: 3000, clientWidth: 500 } as HTMLElement
    const row = { offsetLeft: 700, offsetWidth: 200, offsetParent: { offsetWidth: 3000 } } as unknown as HTMLElement
    expect(axis.scroll(viewport)).toBe(90)
    expect(axis.offset(row)).toBe(700)
    expect(axis.size(row)).toBe(200)
    expect(axis.rectStart(rect(150, 0, 40, 10), rect(100, 0, 500, 400))).toBe(50)
  })

  it('horizontal, right to left: the list starts at the right, scrollLeft runs negative', () => {
    const axis = createScrollAxis('horizontal')
    axis.isRightToLeft = true
    const viewport = { scrollLeft: -90, scrollWidth: 3000, clientWidth: 500 } as HTMLElement
    // the row's right edge 2100 px from the content's left edge: 900 px from its right (start) edge
    const row = { offsetLeft: 1900, offsetWidth: 200, offsetParent: { offsetWidth: 3000 } } as unknown as HTMLElement
    expect(axis.scroll(viewport)).toBe(90)
    axis.setScroll(viewport, 300)
    expect(viewport.scrollLeft).toBe(-300)
    expect(axis.offset(row)).toBe(900)
    // a rectangle 40 px wide whose right edge is 50 px left of the viewport's right edge
    expect(axis.rectStart(rect(510, 0, 40, 10), rect(100, 0, 500, 400))).toBe(50)
    expect(axis.rectEnd(rect(510, 0, 40, 10), rect(100, 0, 500, 400))).toBe(90)
  })
})
