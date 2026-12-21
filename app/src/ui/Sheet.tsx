import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import './components.css'

export type SheetControls = { close: () => void; focusHeading: () => void }

export type SheetProps = {
  open: boolean
  title: string
  /** id of the element describing the sheet, if any. */
  describedBy?: string
  onClose: () => void
  /** Tapping the backdrop closes the sheet too. */
  dismissOutside?: boolean
  /** A sheet that one other sheet (a Confirm sheet from inside it) may open on top of. */
  stackable?: boolean
  /** Shows a close (×) button beside the title, named by this text ("Close Sita KC's card"). */
  closeLabel?: string
  /** The sheet's body; close() closes it, returns focus to the opener and calls onClose once. */
  children: (sheet: SheetControls) => ReactNode
}

// Bottom sheet on the native <dialog>: showModal() gives the backdrop, the inert page and Escape.
// On open, focus goes to the element marked data-autofocus, else the heading.
export function Sheet({ open, title, describedBy, dismissOutside, stackable, closeLabel, onClose, children }: SheetProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  // True from showModal() until finish(): onClose fires exactly once per open.
  const shown = useRef(false)
  const downOutside = useRef(false)
  const outside = (e: React.MouseEvent<HTMLDialogElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  const titleId = useId()
  // Latest onClose for the native close event without re-binding it.
  const closeRef = useRef(onClose)
  useEffect(() => {
    closeRef.current = onClose
  })

  // Layout effect: the sheet opens and takes focus in the same commit, before the next key press.
  useLayoutEffect(() => {
    const d = dialog.current
    if (!d) return
    if (open && !d.open) {
      // Never stack: a sheet requested while another is open does not open (only a stackable one may have one on top).
      if (document.querySelector('dialog[open]:not([data-stackable])')) {
        closeRef.current()
        return
      }
      opener.current = document.activeElement as HTMLElement | null
      shown.current = true
      d.showModal()
      ;(d.querySelector<HTMLElement>('[data-autofocus]') ?? heading.current)?.focus()
    } else if (!open && d.open) {
      // Parent closed it: no onClose back, and the late close event must not move focus.
      shown.current = false
      opener.current = null
      d.close()
    }
  }, [open])

  // Close, return focus to the opener and tell the parent, once. The native close event fires late
  // (a task later), so Cancel, Confirm and Escape call this directly; the event is only the fallback.
  function finish() {
    const d = dialog.current
    if (d?.open) d.close()
    if (!shown.current) return
    shown.current = false
    const o = opener.current
    opener.current = null
    // The opener may be gone (e.g. its row was deleted, or its menu closed as the sheet opened, leaving the body): fall back to main, else leave focus to the browser.
    if (o?.isConnected && o !== document.body) o.focus()
    else document.querySelector<HTMLElement>('main')?.focus()
    closeRef.current()
  }
  const finishRef = useRef(finish)
  useEffect(() => {
    finishRef.current = finish
  })
  // Stable, and they read the refs only when called (from event handlers).
  const [controls] = useState<SheetControls>(() => ({
    close: () => finishRef.current(),
    focusHeading: () => heading.current?.focus(),
  }))
  useEffect(() => {
    const d = dialog.current
    // A late close event from an earlier close must not shut a sheet that has since reopened.
    const closed = () => {
      if (!d?.open) finishRef.current()
    }
    d?.addEventListener('close', closed)
    return () => d?.removeEventListener('close', closed)
  }, [])

  // Keep Tab inside the sheet: the inert page stops it reaching the page, this stops it leaving to the browser.
  // Escape is handled here too: Chrome's close watcher may skip the cancel event and close late.
  function trap(e: React.KeyboardEvent<HTMLDialogElement>) {
    // A sheet open on top of a stackable one keeps its keys: Escape and Tab must not reach the sheet below.
    if (e.currentTarget.parentElement?.closest('dialog')) e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      finish()
      return
    }
    if (e.key !== 'Tab') return
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled])')]
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === heading.current || active === e.currentTarget)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  return (
    <dialog ref={dialog} className="ui-sheet" aria-labelledby={titleId} data-stackable={stackable || undefined}
      aria-describedby={describedBy}
      onKeyDown={trap}
      onPointerDown={(e) => void (downOutside.current = !!dismissOutside && e.target === e.currentTarget && outside(e))}
      onClick={(e) => {
        // Closes only when the press and the release were both on the backdrop (it lands on the dialog itself, outside its box).
        const went = downOutside.current
        downOutside.current = false
        if (went && e.target === e.currentTarget && outside(e)) finish()
      }}
      onCancel={(e) => {
        e.preventDefault()
        finish()
      }}
    >
      <div className={closeLabel ? 'ui-sheet-head' : undefined}>
        <h2 ref={heading} id={titleId} className="title ui-sheet-title" tabIndex={-1}>
          {title}
        </h2>
        {closeLabel && <button type="button" className="ui-sheet-close" aria-label={closeLabel} onClick={finish}>×</button>}
      </div>
      {children(controls)}
    </dialog>
  )
}
