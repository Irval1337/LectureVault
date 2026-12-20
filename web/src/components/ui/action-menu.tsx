import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { MoreHorizontal } from 'lucide-react'

type Point = { x: number; y: number }
const actionable = 'a[href],button:not(:disabled)'
const margin = 8
let active: { root: HTMLDetailsElement; dispose: () => void } | undefined

function closeMenu(root: HTMLDetailsElement, returnFocus = false) {
  if (active?.root === root) {
    active.dispose()
    active = undefined
  }
  if (root.isConnected) root.querySelector<HTMLElement>('[popover]')?.hidePopover?.()
  root.open = false
  if (returnFocus) root.querySelector('summary')?.focus({ preventScroll: true })
}

// Measure the actual actions (including wrapping and role changes), not a fixed number of rows.
function positionMenu(root: HTMLDetailsElement, panel: HTMLElement, origin?: Point) {
  if (!root.open) return
  const trigger = root.querySelector('summary')
  if (!trigger?.getClientRects().length) return closeMenu(root)
  const viewport = window.visualViewport
  const left = (viewport?.offsetLeft ?? 0) + margin
  const top = (viewport?.offsetTop ?? 0) + margin
  const width = (viewport?.width ?? document.documentElement.clientWidth) - 2 * margin
  const height = (viewport?.height ?? window.innerHeight) - 2 * margin
  panel.style.setProperty('--menu-width', `${width}px`)
  panel.style.maxHeight = `${height}px`
  const anchor = trigger.getBoundingClientRect()
  const bounds = panel.getBoundingClientRect()
  let x = origin?.x ?? anchor.right - bounds.width
  if (origin && x + bounds.width > left + width) x -= bounds.width
  const below = (origin?.y ?? anchor.bottom) + 4
  const above = (origin?.y ?? anchor.top) - 4 - bounds.height
  const y = below + bounds.height <= top + height || above < top && below - top < height / 2 ? below : above
  panel.style.left = `${Math.max(left, Math.min(x, left + width - bounds.width))}px`
  panel.style.top = `${Math.max(top, Math.min(y, top + height - bounds.height))}px`
}

function openMenu(root: HTMLDetailsElement, focusFirst: boolean, origin?: Point) {
  const panel = root.querySelector<HTMLElement>('.action-menu-popover')
  if (!panel) return
  if (active) closeMenu(active.root)
  // The native details toggle event is asynchronous. Install dismissal handlers
  // in the opening event itself so an immediate Escape or outside tap isn't lost.
  const controller = new AbortController()
  const { signal } = controller
  const position = () => positionMenu(root, panel, origin)
  const { scrollX, scrollY } = window
  const anchor = root.getBoundingClientRect()
  const outside = (event: Event) => {
    if (root.contains(event.target as Node)) return
    if (event.type === 'scroll' && scrollX === window.scrollX && scrollY === window.scrollY) {
      // A scroll that brought the trigger into view can be delivered after the click.
      const current = root.getBoundingClientRect()
      if (current.top === anchor.top && current.left === anchor.left) return
    }
    closeMenu(root)
  }
  const observer = new ResizeObserver(position)
  active = { root, dispose: () => { controller.abort(); observer.disconnect() } }
  for (const type of ['pointerdown', 'focusin', 'scroll']) {
    document.addEventListener(type, outside, { capture: true, signal })
  }
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || (event.target as Element).closest?.('select')) return
    // Dismiss only this menu, not the drawer/dialog that contains it.
    event.preventDefault(); event.stopPropagation()
    closeMenu(root, true)
  }, { capture: true, signal })
  window.addEventListener('resize', position, { signal })
  window.visualViewport?.addEventListener('resize', position, { signal })
  window.visualViewport?.addEventListener('scroll', position, { signal })
  observer.observe(panel)
  root.open = true
  panel.showPopover?.() // The top layer escapes clipping in a scrolling sidebar or dialog.
  position()
  if (focusFirst) panel.querySelector<HTMLElement>(actionable)?.focus({ preventScroll: true })
}

export function openRowActions(row: HTMLElement, point?: Point) {
  const root = row.querySelector<HTMLDetailsElement>('details.action-menu')
  if (root) openMenu(root, true, point)
}

export function ActionMenu({ label, children, trigger, className = '' }: {
  label: string; children: ReactNode; trigger?: ReactNode; className?: string
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    const root = ref.current
    return () => { if (root && active?.root === root) closeMenu(root) }
  }, [])
  return <details ref={ref} className={`action-menu ${className}`} onKeyDown={event => {
    const root = event.currentTarget
    if (!root.open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (event.target as Element).closest('select,input,textarea')) return
    const items = Array.from(root.querySelectorAll<HTMLElement>(actionable))
    if (!items.length) return
    event.preventDefault(); event.stopPropagation()
    const index = items.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : event.key === 'ArrowDown' ? index + 1 : Math.max(0, index) - 1
    items[(next + items.length) % items.length].focus()
  }}>
    <summary className="icon-action" aria-label={label} title={label} onClick={event => {
      const root = ref.current
      if (!root) return
      event.preventDefault()
      if (root.open) closeMenu(root)
      else openMenu(root, !event.detail)
    }}>{trigger ?? <MoreHorizontal size={18}/>}</summary>
    <div popover="manual" className="action-menu-popover" onClick={event => {
      if ((event.target as Element).closest('button, a') && ref.current) closeMenu(ref.current, true)
    }}>{children}</div>
  </details>
}
