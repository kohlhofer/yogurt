import { transcriptRowKey, transcriptSpeaker } from '../../../shared/transcript'
import { isMine } from '../../../shared/micVoice'
import { SPEAKER_COLORS } from '../../../shared/speakerColors'
import { widgetDragDelta, isWidgetClick, type WidgetPress } from '../../../shared/widgetGesture'
import { Loading } from '../components/Loading'
import { bubbles, turns, withLive } from '../../../shared/transcript'
import { Fragment, type CSSProperties, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, MicOff, Pause, TriangleAlert } from '../components/Icons'
import type { Segment, TranscriptPartial, WidgetView } from '../../../shared/types'
import { formatElapsed } from '../../../shared/wave'
import { t } from '../../../shared/i18n'
import { MicToggle, useMicFeedback } from '../components/MicToggle'
import { micIsOff } from '../../../shared/types'
import { RecordingPill } from '../components/RecordingPill'
import { LiveWords } from '../components/Transcript'
import { glide } from '../motion'
import { afterFinal, joinWords } from '../../../shared/liveWords'
import { ScrollFade } from '../components/ScrollFade'
import { useWidgetLayout, useWidgetMorph } from './widgetMorph'
import { Logo } from '../components/Logo'
import { LevelBars } from '../components/LevelBars'
import './notch.css'
import { widgetSettings, type WidgetLayout } from '../../../shared/widgetMorph'

function useElapsed(v: WidgetView | null): string {
  const [text, setText] = useState('0:00')
  useEffect(() => {
    if (!v) return
    const tick = () => setText(formatElapsed(v.kind === 'recording' && !v.paused ? v.elapsedMs + (Date.now() - v.at) : v.elapsedMs))
    tick()
    if (v.kind !== 'recording' || v.paused) return
    const id = setInterval(tick, 250)
    return () => clearInterval(id)
  }, [v])
  return text
}

/** A click opens the note; a drag moves the recorder without opening it on release. */
function useDragOrClick(onClick: () => void, hover: ReturnType<typeof useWidgetMorph>) {
  const s = useRef<WidgetPress | null>(null)
  const cancel = () => {
    if (!s.current) return
    window.yogurt.widget.endDrag()
    hover.release(s.current.moved)
    s.current = null
  }
  useEffect(() => {
    const release = () => hover.release(false)
    window.addEventListener('pointerup', release)
    window.addEventListener('pointercancel', release)
    return () => { window.removeEventListener('pointerup', release); window.removeEventListener('pointercancel', release); window.yogurt.widget.endDrag(); window.yogurt.widget.pressed(false) }
  }, [])
  return {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0 || s.current) return
      hover.press()
      if ((e.target as HTMLElement).closest('button')) return
      const scroll = (e.target as HTMLElement).closest<HTMLElement>('.widget-preview-conversation')
      if (scroll && e.clientX >= scroll.getBoundingClientRect().left + scroll.clientWidth) return
      e.preventDefault()
      e.currentTarget.setPointerCapture(e.pointerId)
      s.current = { x: e.screenX, y: e.screenY, pointerId: e.pointerId, at: e.timeStamp, moved: false }
    },
    onPointerMove: (e: React.PointerEvent) => {
      const d = s.current
      hover.pointer(e.clientX, e.clientY)
      if (!d || e.pointerId !== d.pointerId) return
      const delta = widgetDragDelta(d, e.screenX, e.screenY)
      if (delta) window.yogurt.widget.drag(delta.dx, delta.dy)
    },
    onPointerUp: (e: React.PointerEvent) => {
      const d = s.current
      if (!d || e.pointerId !== d.pointerId) return
      const click = isWidgetClick(d, e.screenX, e.screenY, e.timeStamp)
      cancel()
      e.currentTarget.releasePointerCapture(e.pointerId)
      if (click) onClick()
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onKeyDown: (e: React.KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('button') || !['Enter', ' '].includes(e.key)) return
      e.preventDefault()
      if (!e.repeat) onClick()
    },
  }
}

function useWidgetView() {
  const [view, setView] = useState<WidgetView | null>(null)
  useEffect(() => {
    document.documentElement.classList.add('widget')
    let current = true, updated = false
    const off = window.yogurt.widget.onState(v => { updated = true; setView(v) })
    void window.yogurt.widget.state().then(v => { if (current && !updated) setView(v) })
    return () => { current = false; off() }
  }, [])
  return view
}

/** One recording surface, with the transcript kept mounted between hovers. */
export function Widget() {
  const view = useWidgetView()
  const layout = useWidgetLayout()
  const time = useElapsed(view)
  if (!layout || !view) return null
  if (layout.notch) return <RecordingNotch key={view.meetingId} view={view} time={time} layout={layout} />
  return view.kind === 'recording' && !view.paused ? <Recording key={view.meetingId} view={view} time={time} layout={layout} /> : null
}

type RecordingProps = { view: WidgetView; time: string; layout: WidgetLayout }

function Recording({ view, time, layout }: RecordingProps) {
  const card = useRef<HTMLDivElement>(null)
  const muted = micIsOff(view.micState)
  const feedback = useMicFeedback(view.micState)
  const showFeedback = view.micState === 'unconfirmed' || view.micState === 'still-off'
  const liveTranscript = !view.transcriptionDeferred && !view.transcriptionManual
  const note = view.note
  const permission = widgetSettings(note)
  const micOnly = !liveTranscript && !note && !showFeedback && !feedback.delayed
  const hover = useWidgetMorph(card, layout, (!!note && !note.passed) || showFeedback, time, muted, micOnly)
  const press = useDragOrClick(() => window.yogurt.widget.open(), hover)
  return <RecordingPill ref={card} time={time} expanded={hover.open} muted={muted} data-testid="widget" data-kind="recording" role={hover.open ? 'group' : 'button'} tabIndex={0}
    className="widget-morph" data-mic-only={micOnly || undefined} {...press}
    onFocus={e => { if (e.target.matches(':focus-visible')) hover.focus(true) }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) hover.focus(false) }}
    onMouseMove={e => hover.pointer(e.clientX, e.clientY)}
    onMouseLeave={() => hover.pointer(-1, -1)}
    aria-label={[t('Recording {title}', { title: view.title }), muted && t('Mic off in Yogurt')].filter(Boolean).join('. ')} title={view.note?.text ?? t('Recording {title}', { title: view.title })}>
    <div className="widget-mic-control" inert={!hover.open}><MicToggle pill id={view.meetingId} state={view.micState} /></div>
    {!micOnly && <div data-testid="widget-preview" className="widget-preview" role="region" aria-label={liveTranscript ? t('Transcript') : t('Recording')} inert={!hover.open} aria-hidden={!hover.open}>
      {feedback.message}
      {note && <div className="widget-preview-warning" role="status">
        <p data-testid="widget-note" data-tone={note.tone}><TriangleAlert data-testid="widget-warning" size={14} aria-hidden="true" />{note.text}</p>
        {permission && <button className="workspace-button widget-settings" onClick={() => { void window.yogurt.permissions.open(permission) }}>{t('Open Settings')}</button>}
      </div>}
      {liveTranscript && <PreviewTranscript meetingId={view.meetingId} open={hover.open} />}
    </div>}
  </RecordingPill>
}

export function RecordingNotch({ view, time, layout }: RecordingProps) {
  const card = useRef<HTMLDivElement>(null)
  const [transcriptHeight, setTranscriptHeight] = useState(layout.open.height)
  const muted = micIsOff(view.micState), stopping = view.kind === 'captured'
  const hover = useWidgetMorph(card, layout, false, time, muted)
  const status = stopping ? t('Stopping…') : view.paused ? t('Paused') : t('Recording')
  const warning = view.note?.text ?? (view.micState === 'unconfirmed' ? t('Mic mute couldn’t be confirmed.') : view.micState === 'still-off' ? t('Mic is still off. Try again.') : undefined)
  const detail = warning ?? status
  const live = !view.transcriptionManual && !view.transcriptionDeferred
  const showStatus = live && (warning || view.paused || stopping)
  const { open, pill, notch } = layout
  const height = live ? notch!.height + Math.min(open.height - notch!.height - 24, transcriptHeight) + (showStatus ? 24 : 0) : Math.max(44, notch!.height + 12)
  const vars = {
    '--compact-x': pill.x + 'px', '--compact-width': pill.width + 'px', '--ear-height': notch!.height + 'px',
    '--mark-ear': (notch!.x - pill.x) + 'px', '--camera-width': notch!.width + 'px',
    '--right-room': (open.width - notch!.x - notch!.width) + 'px', '--compact-height': pill.height + 'px',
    '--open-height': height + 'px', '--compact-sx': pill.width / open.width, '--compact-sy': pill.height / height,
  } as CSSProperties
  return <section className="recording-notch" style={vars} data-open={hover.open} data-testid="recording-notch"
    data-state={stopping ? 'stopping' : view.paused ? 'paused' : muted ? 'muted' : 'recording'} aria-label={t('Recording {title}', { title: view.title })}
    onMouseMove={e => hover.pointer(e.clientX, e.clientY)} onMouseLeave={() => hover.pointer(-1, -1)}
    onFocus={e => { if (e.target.matches(':focus-visible')) hover.focus(true) }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) hover.focus(false) }}>
    <div ref={card} className="notch-shape" aria-hidden="true" />
    <button type="button" className="notch-open" aria-label={t('Open {title}', { title: view.title })} onClick={() => window.yogurt.widget.open()} />
    <div className="notch-ears" dir="ltr">
      <span className="notch-mark" aria-hidden="true"><Logo size={20} className="text-white" /></span>
      <div className="notch-mic" inert={!hover.open} aria-hidden={!hover.open}>
        <MicToggle pill id={view.meetingId} state={view.micState} paused={view.paused || stopping} tooltip={muted ? t('Unmute') : t('Mute')} />
      </div>
      <div className="notch-readout">
        <span className="sr-only" role="status">{detail}</span>
        <span className="notch-indicator" aria-hidden="true">{stopping ? <span className="notch-stopping">{status}</span> : view.paused ? <Pause size={15} fill="currentColor" />
          : muted ? <MicOff size={15} /> : warning ? <TriangleAlert size={15} />
          : <LevelBars testId="notch-level" height={15} stillBars />}
        </span>
        <time role="timer" className={stopping ? 'notch-stopped-time' : undefined} aria-label={t('Recorded time')}>{time}</time>
      </div>
    </div>
    <div className="notch-reduced-header" aria-hidden="true" dir="ltr">
      <span className="notch-mark"><Logo size={20} className="text-white" /></span>
      <span>{time}</span>
    </div>
    {live && <div className="notch-panel" inert={!hover.open} aria-hidden={!hover.open} onClick={e => {
      if (!(e.target as HTMLElement).closest('button')) window.yogurt.widget.open()
    }}>
      {showStatus && <p className="notch-status" dir="auto" title={detail}>{detail}</p>}
      <div data-testid="widget-preview" className="widget-preview" dir="ltr" role="region" aria-label={t('Transcript')} inert={!hover.open} aria-hidden={!hover.open}>
        <PreviewTranscript meetingId={view.meetingId} open={hover.open} notch onHeight={setTranscriptHeight} />
      </div>
    </div>}
  </section>
}

const RECENT_LINES = 80

function PreviewTranscript({ meetingId, open, notch = false, onHeight }: { meetingId: string; open: boolean; notch?: boolean; onHeight?: (height: number) => void }) {
  const [lines, setLines] = useState<Array<Omit<Segment, 'id'>>>([])
  const [parts, setParts] = useState<Record<string, TranscriptPartial>>({})
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const gliding = useRef<(() => void) | null>(null)
  const [behind, setBehind] = useState(false)
  // Older lines leave as new ones arrive, so a long meeting stays as light as a short one; not while scrolled up to read.
  const recentOnly = (l: Array<Omit<Segment, 'id'>>) => stick.current && l.length > RECENT_LINES ? l.slice(-RECENT_LINES) : l
  useEffect(() => {
    let alive = true
    // A hover shows recent context, read as a tail; the full transcript stays in the meeting.
    const refresh = () => { void window.yogurt.transcript.get(meetingId, { hidden: true, last: RECENT_LINES }).then((recent) => {
      if (!alive) return
      setLines(current => {
        const merged = new Map(current.map(s => [`${s.track}:${s.startMs}`, s]))
        for (const s of recent) merged.set(`${s.track}:${s.startMs}`, s)
        return recentOnly([...merged.values()].filter(s => !s.hidden).sort((a, b) => a.startMs - b.startMs))
      })
      setLoaded(true); setFailed(false)
    }, () => { if (alive) { setLoaded(true); setFailed(true) } }) }
    const offSegment = window.yogurt.transcript.onSegment((s) => {
      if (s.meetingId !== meetingId) return
      setLines(current => recentOnly([...current.filter(l => l.track !== s.track || l.startMs !== s.startMs), s].filter(l => !l.hidden).sort((a, b) => a.startMs - b.startMs)))
      setParts(current => {
        const had = current[s.track]
        if (!had) return current
        const words = afterFinal(had.words ?? [], { endMs: s.endMs, text: s.text })
        const next = { ...current }
        if (words.length) next[s.track] = { ...had, words, text: joinWords(words), startMs: words[0].startMs }; else delete next[s.track]
        return next
      })
    })
    const offPartial = window.yogurt.transcript.onPartial(p => {
      if (p.meetingId !== meetingId) return
      setParts(current => { const next = { ...current }; if (p.text) next[p.track] = p; else delete next[p.track]; return next })
    })
    const offNames = window.yogurt.transcript.onSpeakers(id => { if (id === meetingId) refresh() })
    refresh()
    return () => { alive = false; offSegment(); offPartial(); offNames() }
  }, [meetingId])
  const grouped = useMemo(() => turns(withLive(lines, Object.values(parts).map(p => ({
    ...p, words: p.words ?? [], endMs: p.words?.at(-1)?.endMs ?? p.startMs,
  })))), [lines, parts])
  useLayoutEffect(() => {
    if (stick.current && !gliding.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [grouped, loaded])
  useLayoutEffect(() => {
    const measure = () => {
      if (onHeight && content.current && scroll.current) {
        const padding = [scroll.current, scroll.current.parentElement!].map(el => getComputedStyle(el))
          .reduce((sum, style) => sum + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom), 0)
        onHeight(Math.ceil(content.current.getBoundingClientRect().height + padding))
      }
      if (stick.current && !gliding.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
    }
    measure()
    const observer = new ResizeObserver(measure)
    if (content.current) observer.observe(content.current)
    return () => observer.disconnect()
  }, [onHeight])
  useLayoutEffect(() => {
    if (!open) return
    gliding.current?.(); gliding.current = null
    stick.current = true; setBehind(false)
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [open])
  useEffect(() => () => gliding.current?.(), [])
  const manual = () => { gliding.current?.(); gliding.current = null; stick.current = false }
  const latest = () => {
    const el = scroll.current
    if (!el) return
    gliding.current?.()
    stick.current = true; setBehind(false)
    gliding.current = glide(el, el.scrollHeight - el.clientHeight, () => {
      requestAnimationFrame(() => {
        gliding.current = null
        if (stick.current) el.scrollTop = el.scrollHeight
      })
    })
  }
  return <>
    <ScrollFade>
    <div ref={scroll} data-testid="widget-preview-text" className="widget-preview-conversation" role="log" aria-live="off" aria-label={t('Transcript')}
      onWheel={manual} onTouchStart={manual} onPointerDown={manual} onKeyDown={manual} onScroll={e => {
      if (gliding.current) return
      const el = e.currentTarget
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      setBehind(!stick.current)
    }}>
      <div ref={content}>
      {!loaded ? <Loading layout="transcript" testId="widget-preview-loading" /> : !grouped.length && <p className="widget-preview-empty">{failed ? t("Couldn't load the transcript. Open Yogurt to try again.") : t('Listening for speech…')}</p>}
      {grouped.map((turn, i) => {
        if (notch && i < grouped.length - 2) return null
        const first = turn[0], me = isMine(first)
        const who = transcriptSpeaker(first)
        const color = me || !('speakerColor' in first) ? undefined : first.speakerColor
        return <div key={transcriptRowKey(first.track, grouped[i - 1]?.at(-1))} className="widget-preview-turn" data-me={me}>
          <span className="widget-preview-speaker" data-color={color} data-folder-color={color === undefined ? undefined : SPEAKER_COLORS[color]} dir="auto">{who}</span>
          {bubbles(turn).map((group, i, groups) => <p key={transcriptRowKey(first.track, groups[i - 1]?.at(-1))} data-testid="widget-preview-bubble" className="widget-preview-bubble" dir="auto">
            {group.map((line, i) => <Fragment key={`${line.track}:${line.startMs}`}>{i > 0 && ' '}{'live' in line ? <LiveWords said={line.live} /> : line.text}</Fragment>)}
          </p>)}
        </div>
      })}
      </div>
    </div>
    </ScrollFade>
    {behind && <button data-testid="widget-preview-latest" className="workspace-button widget-preview-latest" onClick={latest}><ArrowDown size={12} aria-hidden="true" />{t('Latest')}</button>}
  </>
}
