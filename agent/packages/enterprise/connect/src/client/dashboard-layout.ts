export type WidgetSize = 'sm' | 'md' | 'lg'

export interface DashboardSlot {
  id: string
  size: WidgetSize
  cols?: number
  height?: number
}

export const GRID_COLS = 12
export const MIN_WIDGET_COLS = 3
export const MAX_WIDGET_COLS = 12
export const MIN_WIDGET_HEIGHT = 144
export const MAX_WIDGET_HEIGHT = 720
export const HEIGHT_STEP = 16

export const DEFAULT_COLS_BY_SIZE: Record<WidgetSize, number> = {
  sm: 3,
  md: 6,
  lg: 12,
}

export interface WidgetRect {
  id: string
  index: number
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

export interface LastSwap {
  targetId: string
  x: number
  y: number
}

export function clampCols(cols: number): number {
  if (!Number.isFinite(cols)) return DEFAULT_COLS_BY_SIZE.md
  return Math.max(MIN_WIDGET_COLS, Math.min(MAX_WIDGET_COLS, Math.round(cols)))
}

export function colsToSize(cols: number): WidgetSize {
  if (cols <= 4) return 'sm'
  if (cols <= 8) return 'md'
  return 'lg'
}

export function resolveSlotCols(slot: Pick<DashboardSlot, 'size' | 'cols'>): number {
  if (typeof slot.cols === 'number' && Number.isFinite(slot.cols)) {
    return clampCols(slot.cols)
  }
  return DEFAULT_COLS_BY_SIZE[slot.size]
}

export function clampHeight(height: number): number {
  if (!Number.isFinite(height)) return MIN_WIDGET_HEIGHT
  const snapped = Math.round(height / HEIGHT_STEP) * HEIGHT_STEP
  return Math.max(MIN_WIDGET_HEIGHT, Math.min(MAX_WIDGET_HEIGHT, snapped))
}

export function computeResizedCols(
  startCols: number,
  deltaX: number,
  gridWidth: number,
  gap: number,
): number {
  const safeGap = Number.isFinite(gap) && gap >= 0 ? gap : 0
  if (!Number.isFinite(gridWidth) || gridWidth <= 0) return clampCols(startCols)
  const colPitch = (gridWidth - safeGap * (GRID_COLS - 1)) / GRID_COLS + safeGap
  if (!Number.isFinite(colPitch) || colPitch <= 0) return clampCols(startCols)
  return clampCols(Math.round(startCols + deltaX / colPitch))
}

export function reorderSlots(
  slots: readonly DashboardSlot[],
  fromIndex: number,
  toIndex: number,
): DashboardSlot[] {
  if (
    fromIndex === toIndex
    || fromIndex < 0
    || toIndex < 0
    || fromIndex >= slots.length
    || toIndex >= slots.length
  ) {
    return [...slots]
  }
  const next = [...slots]
  const [moved] = next.splice(fromIndex, 1)
  if (!moved) return [...slots]
  next.splice(toIndex, 0, moved)
  return next
}

export function findDropTargetIndex(
  rects: readonly WidgetRect[],
  dragId: string,
  pointerX: number,
  pointerY: number,
  lastSwap: LastSwap | null,
): { targetIndex: number; targetId: string | null; clearLastSwap?: boolean } | null {
  const dragItem = rects.find(r => r.id === dragId)
  if (!dragItem) return null

  for (const r of rects) {
    if (r.id === dragId) continue
    if (pointerX >= r.left && pointerX <= r.right && pointerY >= r.top && pointerY <= r.bottom) {
      if (lastSwap?.targetId === r.id && Math.hypot(pointerX - lastSwap.x, pointerY - lastSwap.y) < 24) {
        return null
      }
      const dragCenterY = (dragItem.top + dragItem.bottom) / 2
      const targetCenterY = (r.top + r.bottom) / 2
      const sameRow = Math.abs(dragCenterY - targetCenterY) < Math.min(dragItem.height, r.height) * 0.55

      if (sameRow) {
        const passed = dragItem.index < r.index
          ? pointerX >= r.left + r.width * 0.25
          : pointerX <= r.right - r.width * 0.25
        if (!passed) return null
      } else {
        const passed = dragItem.index < r.index
          ? pointerY >= r.top + r.height * 0.25
          : pointerY <= r.bottom - r.height * 0.25
        if (!passed) return null
      }
      return { targetIndex: r.index, targetId: r.id }
    }
  }

  if (
    pointerX >= dragItem.left
    && pointerX <= dragItem.right
    && pointerY >= dragItem.top
    && pointerY <= dragItem.bottom
  ) {
    if (lastSwap === null) return null
    return { targetIndex: dragItem.index, targetId: null, clearLastSwap: true }
  }

  if (rects.length === 0) return null

  let minTop = Infinity
  let maxBottom = -Infinity
  for (const r of rects) {
    if (r.top < minTop) minTop = r.top
    if (r.bottom > maxBottom) maxBottom = r.bottom
  }

  if (pointerY < minTop) {
    return dragItem.index !== 0 ? { targetIndex: 0, targetId: null } : null
  }
  if (pointerY > maxBottom) {
    const lastIndex = rects.length - 1
    return dragItem.index !== lastIndex ? { targetIndex: lastIndex, targetId: null } : null
  }

  const rowItems = rects
    .filter(r => r.id !== dragId && pointerY >= r.top - 10 && pointerY <= r.bottom + 10)
    .sort((a, b) => a.left - b.left)

  if (rowItems.length > 0) {
    const firstOnRow = rowItems[0]!
    const lastOnRow = rowItems[rowItems.length - 1]!
    if (pointerX < firstOnRow.left) {
      const targetIndex = dragItem.index < firstOnRow.index
        ? Math.max(0, firstOnRow.index - 1)
        : firstOnRow.index
      return dragItem.index !== targetIndex
        ? { targetIndex, targetId: null }
        : null
    }
    if (pointerX > lastOnRow.right) {
      const targetIndex = dragItem.index < lastOnRow.index
        ? lastOnRow.index
        : Math.min(rects.length - 1, lastOnRow.index + 1)
      return dragItem.index !== targetIndex
        ? { targetIndex, targetId: null }
        : null
    }
  }

  return null
}

function storageKey(owner: string): string {
  return `ent-dashboard-v2:${owner}`
}

export function loadDashboardLayout(owner: string): DashboardSlot[] | undefined {
  if (!owner) return undefined
  try {
    const raw = localStorage.getItem(storageKey(owner))
    if (!raw) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const valid: DashboardSlot[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const candidate = item as Record<string, unknown>
      if (typeof candidate.id !== 'string' || seen.has(candidate.id)) continue
      seen.add(candidate.id)
      const rawSize = candidate.size
      if (rawSize !== 'sm' && rawSize !== 'md' && rawSize !== 'lg') continue

      let size: WidgetSize = rawSize
      let cols: number | undefined
      if (typeof candidate.cols === 'number' && Number.isFinite(candidate.cols)) {
        cols = clampCols(candidate.cols)
        size = colsToSize(cols)
      }

      let height: number | undefined
      if (typeof candidate.height === 'number' && Number.isFinite(candidate.height) && candidate.height >= 80) {
        height = clampHeight(candidate.height)
      }

      const slot: DashboardSlot = { id: candidate.id, size }
      if (cols !== undefined) slot.cols = cols
      if (height !== undefined) slot.height = height
      valid.push(slot)
    }
    return parsed.length === 0 ? [] : valid.length > 0 ? valid : undefined
  } catch {
    return undefined
  }
}

export function saveDashboardLayout(owner: string, slots: readonly DashboardSlot[]): void {
  if (!owner) return
  try {
    localStorage.setItem(storageKey(owner), JSON.stringify(slots))
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

export function clearDashboardLayout(owner: string): void {
  if (!owner) return
  try {
    localStorage.removeItem(storageKey(owner))
  } catch {
    // Ignore storage restrictions.
  }
}
