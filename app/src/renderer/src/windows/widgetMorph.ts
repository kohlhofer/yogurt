import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { WidgetIntent, WidgetRow, widgetContains, widgetExpanded, widgetSizedPill, type WidgetLayout, type WidgetSurface } from '../../../shared/widgetMorph'

/** Measure compact content, never an interpolated timer or the stretched open row. */
export function widgetPillWidth(readout: HTMLElement, withMic = false) {
  const items = [...readout.children].filter(child => !child.matches('.widget-time,.widget-mic-status'))
  // The meter is SVG, so offsetWidth is unavailable; the logo wrapper stays unscaled.
  const width = 28 + items.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) + 12 * (items.length - 1)
  if (withMic) {
    const clock = readout.querySelector<HTMLElement>('.widget-time')!
    // The open row adds 4px on the left, a 12px clock gap and 32px for the mic.
    return width + 48 + parseFloat(getComputedStyle(clock).maxWidth)
  }
  const badge = readout.querySelector<HTMLElement>('.widget-mic-off')
  return width + (badge ? 25 + badge.getBoundingClientRect().width : 0)
}

export function useWidgetLayout() {
  const [layout, setLayout] = useState<WidgetLayout | null>(null)
  useEffect(() => {
    let initial = true
    const off = window.yogurt.widget.onLayout(next => { initial = false; setLayout(next) })
    void window.yogurt.widget.layout().then(next => { if (initial) setLayout(next) })
    return () => { initial = false; off() }
  }, [])
  return layout
}

export function useWidgetMorph(card: React.RefObject<HTMLDivElement | null>, layout: WidgetLayout, warning: boolean, time: string, muted: boolean, micOnly = false) {
  const intent = useRef(new WidgetIntent()).current
  const [open, setOpen] = useState(false)
  const pointer = useRef({ x: -1, y: -1 })
  const keyboardFocus = useRef(false)
  const surface = useRef<WidgetSurface | null>(null)
  const collapsedWidth = useRef(0)
  const row = useRef(new WidgetRow()).current
  const wake = useRef(() => {})

  const publishSurface = () => {
    const el = card.current
    if (!el) return
    const { x, y, width, height } = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    surface.current = layout.notch
      ? { x, y, width, height, radius: parseFloat(style.borderBottomLeftRadius), notch: true }
      : { x, y, width, height, radius: parseFloat(style.borderTopLeftRadius) }
    window.yogurt.widget.surface(surface.current)
  }

  useEffect(() => {
    const offPointer = window.yogurt.widget.onPointer(p => { pointer.current = p; wake.current() })
    const offReset = window.yogurt.widget.onReset(() => {
      keyboardFocus.current = false
      intent.open = false; intent.over = false; intent.pressed = false; intent.due = null
      setOpen(false); wake.current()
    })
    return () => { offPointer(); offReset() }
  }, [])
  useLayoutEffect(() => {
    const was = intent.warning
    intent.warning = warning
    if (was && !warning && !intent.over) intent.leave(performance.now())
    wake.current()
  }, [warning])

  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    if (layout.notch) {
      const root = el.parentElement!
      const ears = root.querySelector<HTMLElement>('.notch-ears')!
      const measure = () => {
        // Transforms leave the compact row measurable, including a clock that gains a digit while open.
        const width = ears.getBoundingClientRect().width
        root.style.setProperty('--compact-width', width + 'px')
        root.style.setProperty('--compact-sx', String(width / layout.open.width))
        publishSurface(); wake.current()
      }
      measure()
      // Clock digits and localized status can change width with the pointer at rest.
      const observer = new ResizeObserver(measure)
      observer.observe(ears); observer.observe(el)
      return () => observer.disconnect()
    }
    const readout = el.querySelector<HTMLElement>('.widget-readout')!
    // Measure the mounted row, including its badge, before the same React commit paints.
    const fit = () => {
      const measured = widgetPillWidth(readout, open && micOnly)
      const expanded = widgetExpanded(layout, warning)
      const box = open && !micOnly ? expanded : widgetSizedPill(layout, measured)
      // Native drag coordinates already moved; do not ease their compensation.
      if (intent.pressed) el.dataset.ready = 'false'
      el.style.setProperty('--preview-width', `${expanded.width - 2}px`)
      el.style.setProperty('--preview-height', `${expanded.height - 54}px`)
      Object.assign(el.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px`, visibility: 'visible' })
      if (!open) {
        row.fitted(measured)
        collapsedWidth.current = box.width
        if (!intent.pressed && box.width !== layout.pill.width) window.yogurt.widget.size(box.width, 42)
      }
      publishSurface()
      // Flush the first fitted box before enabling transitions.
      el.dataset.ready = 'true'
      wake.current()
    }
    fit()
    if (open) return
    // Watch intrinsic children; the row itself stretches with the card.
    const watcher = new ResizeObserver(() => { if (row.moved(widgetPillWidth(readout))) fit() })
    for (const child of readout.children) if (!child.matches('.widget-time')) watcher.observe(child)
    const additions = new MutationObserver(() => {
      for (const child of readout.children) if (!child.matches('.widget-time')) watcher.observe(child)
      if (row.moved(widgetPillWidth(readout))) fit()
    })
    additions.observe(readout, { childList: true })
    return () => { watcher.disconnect(); additions.disconnect() }

  }, [layout, open, warning, muted, time.length, micOnly])

  useEffect(() => {
    let frame = 0, lastPoint = { x: -1, y: -1 }
    const tick = (now: number) => {
      frame = 0
      if (surface.current) {
        publishSurface()
        const p = pointer.current, inside = keyboardFocus.current || widgetContains(surface.current, p.x, p.y)
        if (inside !== intent.over) inside ? intent.enter(now) : intent.leave(now)
        else if (inside && (p.x !== lastPoint.x || p.y !== lastPoint.y)) intent.move(now)
        lastPoint = p
        const next = intent.tick(now)
        if (next !== null) setOpen(next)
      }
      if (intent.due || card.current?.getAnimations().some(animation => animation.playState === 'running')) frame = requestAnimationFrame(tick)
    }
    wake.current = () => { if (!frame) frame = requestAnimationFrame(tick) }
    wake.current()
    return () => { wake.current = () => {}; cancelAnimationFrame(frame) }
  }, [])
  return {
    open,
    focus: (focused: boolean) => { keyboardFocus.current = focused; wake.current() },
    pointer: (x: number, y: number) => {
      pointer.current = { x, y }
      wake.current()
      if (surface.current) publishSurface()
    },
    press: () => { intent.press(); window.yogurt.widget.pressed(true); wake.current() },
    release: (dragged: boolean) => {
      if (!intent.pressed) return
      intent.release(performance.now(), dragged)
      window.yogurt.widget.pressed(false)
      if (!intent.open && collapsedWidth.current) window.yogurt.widget.size(collapsedWidth.current, 42)
      wake.current()
    },
  }
}
