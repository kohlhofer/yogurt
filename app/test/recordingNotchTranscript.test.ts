import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RecordingNotch } from '../src/renderer/src/windows/Widget'
import { WidgetModel } from '../src/main/widgetModel'
import { notchLayout } from '../src/shared/widgetMorph'
import { SPEAKER_COLORS } from '../src/shared/speakerColors'
import { setLanguage } from '../src/shared/i18n'
import type { Segment, TranscriptPartial } from '../src/shared/types'

const data = vi.hoisted(() => ({ lines: [] as Segment[], parts: {} as Record<string, TranscriptPartial> }))
vi.mock('../src/renderer/src/windows/widgetMorph', () => ({ useWidgetMorph: () => ({ open: true }) }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  // Seed the captured and live transcript state, then render the actual notch and Preview.
  return { ...react, useState: (initial: unknown) => react.useState(
    Array.isArray(initial) ? data.lines : initial && typeof initial === 'object' && !Object.keys(initial).length ? data.parts : initial,
  ) }
})
beforeEach(() => { data.lines = []; data.parts = {}; vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) }) })
afterEach(() => { setLanguage('en'); vi.unstubAllGlobals() })

function line(id: number, track: 'me' | 'them', speaker: string | null = null, speakerColor?: number): Segment {
  return { id, meetingId: 'sample', track, speaker, speakerColor, startMs: id * 1000, endMs: id * 1000 + 800, text: 'Line ' + id }
}
function render() {
  const model = new WidgetModel()
  model.start({ id: 'sample', title: 'Review', startedAt: 0 })
  const layout = notchLayout({ id: 1, bounds: { x: 0, y: 0, width: 1728, height: 1117 } }, { displayId: 1, left: 771, right: 956, height: 32 })!
  return renderToStaticMarkup(createElement(RecordingNotch, { view: model.view(71_000)!, time: '1:11', layout }))
}
function rows() {
  return [...render().matchAll(/<div class="widget-preview-turn"([^>]*)>([\s\S]*?)<\/div>/g)].map(([, attrs, html]) => ({
    mine: attrs.includes('data-me="true"'),
    name: html.match(/class="widget-preview-speaker"[^>]*>(.*?)<\/span>/)?.[1],
    color: html.match(/data-folder-color="([^"]+)"/)?.[1],
    words: [...html.matchAll(/<p[^>]*class="widget-preview-bubble"[^>]*>([\s\S]*?)<\/p>/g)].map(([, text]) => text.replace(/<[^>]+>/g, '')),
  }))
}

it('shows the last two turns with the pill names and colors before real names are known', () => {
  data.lines = [line(1, 'them'), line(2, 'them', 'Speaker 2', 1), line(3, 'them', 'Speaker 3', 2)]
  expect(rows()).toEqual([
    { mine: false, name: 'Speaker 2', color: SPEAKER_COLORS[1], words: ['Line 2'] },
    { mine: false, name: 'Speaker 3', color: SPEAKER_COLORS[2], words: ['Line 3'] },
  ])
})
it('joins consecutive segments into the pill paragraph instead of dropping all but three lines', () => {
  data.lines = [1, 2, 3, 4].map(id => line(id, 'them', 'Remote speaker', 0))
  expect(rows()).toEqual([{ mine: false, name: 'Remote speaker', color: SPEAKER_COLORS[0], words: ['Line 1 Line 2 Line 3 Line 4'] }])
  data.lines[3].startMs = 6000
  data.lines[3].endMs = 6800
  expect(rows()[0].words).toEqual(['Line 1 Line 2 Line 3', 'Line 4'])
})
it('groups consecutive self lines on the right and uses the pill labels for both speakers', () => {
  data.lines = [line(1, 'me'), line(2, 'me', 'me'), line(3, 'them', 'Remote speaker', 0)]
  expect(rows().map(r => [r.mine, r.name])).toEqual([[true, 'You'], [false, 'Remote speaker']])
})
it('names a returning remote speaker after the person talks', () => {
  data.lines = [line(1, 'them', 'Remote speaker', 0), line(2, 'me'), line(3, 'them', 'Remote speaker', 0)]
  expect(rows().map(r => r.name)).toEqual(['You', 'Remote speaker'])
})
it('inherits the speaker and color for a changing live line', () => {
  data.lines = [line(1, 'them', 'Second speaker', 1), line(2, 'me')]
  for (const text of ['One', 'One more fold']) {
    data.parts.them = { meetingId: 'sample', track: 'them', startMs: 3000, text, words: [{ startMs: 3000, endMs: 3800, text }] }
    expect(rows().at(-1)).toEqual({ mine: false, name: 'Second speaker', color: SPEAKER_COLORS[1], words: [text] })
    expect(render()).toContain('class="live-word"')
    expect(render()).toContain('class="live-dots" aria-hidden="true"')
  }
  data.lines.push(line(3, 'them', 'Second speaker', 1))
  data.parts = {}
  expect(rows().at(-1)).toEqual({ mine: false, name: 'Second speaker', color: SPEAKER_COLORS[1], words: ['Line 3'] })
  expect(render()).not.toContain('class="live-word"')
})
it('keeps a long name intact for the truncating label', () => {
  const name = 'A very long fictional speaker name '.repeat(12)
  data.lines = [line(1, 'them', name, 2)]
  expect(rows()[0].name).toBe(name)
  expect(rows()[0].words).toEqual(['Line 1'])
})
it('isolates RTL names and text inside the physical left and right bubble layout', () => {
  setLanguage('ar')
  data.lines = [{ ...line(1, 'them', 'المتحدث', 0), text: 'نراجع التصميم' }, { ...line(2, 'me'), text: 'نعم' }]
  const html = render()
  expect(html).toContain('class="widget-preview" dir="ltr"')
  expect(html).toMatch(/class="widget-preview-speaker"[^>]*dir="auto">المتحدث<\/span>/)
  expect(html).toContain('class="widget-preview-bubble" dir="auto">نراجع التصميم</p>')
  expect(rows().map(r => r.mine)).toEqual([false, true])
})
it('puts a mic-only recording on the right with the same You label as the pill', () => {
  data.lines = [line(1, 'me'), line(2, 'me'), line(3, 'me')]
  expect(rows()).toEqual([{ mine: true, name: 'You', color: undefined, words: ['Line 1 Line 2 Line 3'] }])
})
it('uses the pill identity for another named voice on the microphone', () => {
  data.lines = [line(1, 'me', 'Speaker 2', 1), line(2, 'me', 'me')]
  expect(rows().map(r => [r.mine, r.name])).toEqual([[false, 'Speaker 2'], [true, 'You']])
})

it('keeps long transcript text and the pill log semantics intact', () => {
  const text = 'A long fictional sentence that should wrap into several readable lines. '.repeat(4)
  data.lines = [{ ...line(1, 'them'), text }]
  expect(rows()[0].words).toEqual([text])
  expect(render()).toContain('role="log" aria-live="off" aria-label="Transcript"')
})
