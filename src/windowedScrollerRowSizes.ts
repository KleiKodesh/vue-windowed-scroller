/** Rows a piece holds when made; two neighbours that fit in one are put together. */
const PIECE = 32

/** A run of rows: `ends[k]` = the extent of its rows [0, k], from the piece's own start. */
type Piece = Float64Array

/**
 * The extents of a list's rows along its axis, summed up to any row. Never changed: `replaced` gives the sizes after rows came, went or changed size, and shares every
 * piece the change did not touch - so the scroller sees new sizes by the object being another one, and a change costs the rows of the pieces it falls in and one addition
 * for each other piece, not one for each row.
 *
 * VS Code keeps its scroll height the same way: an inserted line changes the line count and the numbers of what is kept in an ordered list - lines with a height of their
 * own and view zones, each with the sum before it -, and only the sums after the change are added up again (linesLayout.ts LinesLayout.onLinesInserted,
 * getWhitespacesAccumulatedHeight; lineHeights.ts LineHeightsManager._doLinesInserted); the scroll bar then gets one number (viewLayout.ts ViewLayout._updateHeight).
 * There most lines have the default height, so the list is short; here every row can have its own, so the rows are kept in pieces.
 */
export class WindowedScrollerRowSizes {
  /** Rows and extent before each piece, and after the last. */
  private readonly rowsBefore: number[] = [0]
  private readonly extentBefore: number[] = [0]

  private constructor(
    private readonly pieces: readonly Piece[],
    /** Rows written to make these sizes from the ones before: what a test counts. */
    readonly rowsWritten: number,
  ) {
    let rows = 0, extent = 0
    for (const piece of pieces) {
      this.rowsBefore.push(rows += piece.length)
      this.extentBefore.push(extent += piece[piece.length - 1]!)
    }
  }

  /** The sizes of a whole list, row by row. */
  static of(sizes: ArrayLike<number>): WindowedScrollerRowSizes {
    return new WindowedScrollerRowSizes(cut(sizes.length, (row) => sizes[row]!), sizes.length)
  }

  get length(): number { return this.rowsBefore[this.pieces.length]! }

  /** The extent of the rows [0, row). */
  before(row: number): number {
    if (row >= this.length) return this.extentBefore[this.pieces.length]!
    const at = lastAtOrBelow(this.rowsBefore, this.pieces.length, row)
    const inside = row - this.rowsBefore[at]!
    return this.extentBefore[at]! + (inside > 0 ? this.pieces[at]![inside - 1]! : 0)
  }

  /** The size of row `row`. */
  sizeAt(row: number): number {
    const at = lastAtOrBelow(this.rowsBefore, this.pieces.length, row)
    return sizeIn(this.pieces[at]!, row - this.rowsBefore[at]!)
  }

  /** The last row that starts at or above `extent` (the first row above the list's start; 0 for an empty list). */
  rowAt(extent: number): number {
    if (this.pieces.length === 0) return 0
    const at = lastAtOrBelow(this.extentBefore, this.pieces.length, extent)
    const piece = this.pieces[at]!, inside = extent - this.extentBefore[at]!
    let low = 0, high = piece.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (piece[middle - 1]! <= inside) low = middle
      else high = middle - 1
    }
    return this.rowsBefore[at]! + low
  }

  /** The sizes once the `removed` rows from `at` are rows of `added` sizes instead (`at` as long as the list: added after its end). */
  replaced(at: number, removed: number, added: ArrayLike<number>): WindowedScrollerRowSizes {
    if (removed === 0 && added.length === 0) return this
    const count = this.pieces.length
    if (count === 0) return WindowedScrollerRowSizes.of(added)
    const end = at + removed
    let from = lastAtOrBelow(this.rowsBefore, count, Math.min(at, this.length - 1))
    let to = removed > 0 ? lastAtOrBelow(this.rowsBefore, count, end - 1) : from
    const kept = () => this.rowsBefore[to + 1]! - this.rowsBefore[from]! - removed + added.length
    // small neighbours are taken in, so that many changes leave no more pieces than the rows need
    if (from > 0 && kept() + this.pieces[from - 1]!.length <= PIECE) from--
    if (to + 1 < count && kept() + this.pieces[to + 1]!.length <= PIECE) to++
    const start = this.rowsBefore[from]!, length = kept()
    const written = cut(length, (offset) => {
      const row = start + offset
      return row < at ? this.sizeAt(row) : row < at + added.length ? added[row - at]! : this.sizeAt(row - added.length + removed)
    })
    return new WindowedScrollerRowSizes([...this.pieces.slice(0, from), ...written, ...this.pieces.slice(to + 1)], length)
  }
}

function sizeIn(piece: Piece, row: number): number { return piece[row]! - (row > 0 ? piece[row - 1]! : 0) }

function cut(length: number, sizeOf: (row: number) => number): Piece[] {
  const pieces: Piece[] = []
  for (let start = 0; start < length; start += PIECE) {
    const piece = new Float64Array(Math.min(PIECE, length - start))
    let extent = 0
    for (let row = 0; row < piece.length; row++) piece[row] = extent += sizeOf(start + row)
    pieces.push(piece)
  }
  return pieces
}

/** The last of `values[0 .. count)` (ascending) at or below `value`; 0 when none is. */
function lastAtOrBelow(values: readonly number[], count: number, value: number): number {
  let low = 0, high = Math.max(0, count - 1)
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (values[middle]! <= value) low = middle
    else high = middle - 1
  }
  return low
}
