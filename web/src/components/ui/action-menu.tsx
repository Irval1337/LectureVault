import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { MoreHorizontal } from 'lucide-react'

type Point = { x: number; y: number }
const origins = new WeakMap<HTMLDetailsElement, Point | null>()
const actionable = 'a[href],button:not(:disabled)'
const margin = 8

function closeMenu(root: HTMLDetailsElement, returnFocus = false) {
  origins.delete(root)
  root.querySelector<HTMLElement>('[popover]')?.hidePopover?.()
  root.open = false
  if (returnFocus) root.querySelector('summary')?.focus({ preventScroll: true })
}

// Use the top layer even inside a scrolling sidebar/dialog. Measure the actual
// actions (including wrapping and role changes), not a fixed number of rows.
function positionMenu(root: HTMLDetailsElement) {
  const panel = root.querySelector<HTMLElement>('.action-menu-popover')
  const trigger = root.querySelector('summary')
  if (!panel || !trigger || !root.open) return
  if (!trigger.getClientRects().length) return closeMenu(root)
  const viewport = window.visualViewport
  const left = (viewport?.offsetLeft ?? 0) + margin
  const top = (viewport?.offsetTop ?? 0) + margin
  const width = (viewport?.width ?? document.documentElement.clientWidth) - 2 * margin
  const height = (viewport?.height ?? window.innerHeight) - 2 * margin
  panel.style.setProperty('--menu-width', `${width}px`)
  panel.style.maxHeight = `${height}px`
  panel.showPopover?.()
  const origin = origins.get(root)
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

export function openRowActions(row: HTMLElement, point?: Point) {
  const root = row.querySelector<HTMLDetailsElement>('details.action-menu')
  if (!root) return
  origins.set(root, point ?? null)
  root.open = true
  positionMenu(root)
  root.querySelector<HTMLElement>(actionable)?.focus({ preventScroll: true })
}

export function ActionMenu({ label, children, trigger, className = '' }: {
  label: string; children: ReactNode; trigger?: ReactNode; className?: string
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const root = ref.current
    const panel = root?.querySelector<HTMLElement>('[popover]')
    if (!open || !root || !panel) return
    const position = () => positionMenu(root)
    const outside = (event: Event) => { if (!root.contains(event.target as Node)) closeMenu(root) }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !root.open || (event.target as Element).closest?.('select')) return
      // Dismiss only this menu, not the drawer/dialog that contains it.
      event.preventDefault(); event.stopPropagation()
      closeMenu(root, true)
    }
    const observer = new ResizeObserver(position)
    observer.observe(panel)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('keydown', escape, true)
    window.addEventListener('resize', position)
    window.visualViewport?.addEventListener('resize', position)
    window.visualViewport?.addEventListener('scroll', position)
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', position)
      window.visualViewport?.removeEventListener('resize', position)
      window.visualViewport?.removeEventListener('scroll', position)
    }
  }, [open])
  return <details ref={ref} className={`action-menu ${className}`} onKeyDown={event => {
    const root = event.currentTarget
    if (!root.open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || (event.target as Element).closest('select,input,textarea')) return
    const items = Array.from(root.querySelectorAll<HTMLElement>(actionable))
    if (!items.length) return
    event.preventDefault(); event.stopPropagation()
    const index = items.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : event.key === 'ArrowDown' ? index + 1 : Math.max(0, index) - 1
    items[(next + items.length) % items.length].focus()
  }} onToggle={event => {
    const root = event.currentTarget
    if (event.target !== root) return
    setOpen(root.open)
    if (root.open) positionMenu(root)
    else closeMenu(root)
  }}>
    <summary className="icon-action" aria-label={label} title={label} onClick={event => {
      const root = ref.current
      if (!root) return
      event.preventDefault()
      if (root.open) closeMenu(root)
      else {
        root.open = true
        positionMenu(root)
        if (!event.detail) root.querySelector<HTMLElement>(actionable)?.focus({ preventScroll: true })
      }
    }}>{trigger ?? <MoreHorizontal size={18}/>}</summary>
    <div popover="manual" className="action-menu-popover" onClick={event => {
      if ((event.target as Element).closest('button, a') && ref.current) closeMenu(ref.current, true)
    }}>{children}</div>
  </details>
}
