import { createElement, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Widget } from '../src/renderer/src/windows/Widget'
import type { WidgetView } from '../src/shared/types'
import { widgetLayout } from '../src/shared/widgetMorph'

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useState: vi.fn(react.useState) }
})
vi.mock('../src/renderer/src/windows/widgetMorph', () => ({
  useWidgetLayout: () => widgetLayout({ x: 500, y: 100, width: 79, height: 42 }, { x: 0, y: 0, width: 1200, height: 900 }),
  useWidgetMorph: () => ({ open: true }),
}))
afterEach(() => vi.unstubAllGlobals())

function render(view: Partial<WidgetView>) {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
  vi.mocked(useState).mockReturnValueOnce([{ kind: 'recording', meetingId: 'example', title: 'Sketch review', ...view }, vi.fn()])
  return renderToStaticMarkup(createElement(Widget))
}

it.each(['transcriptionDeferred', 'transcriptionManual'] as const)('shows the clock and mic on hover with %s', flag => {
  const html = render({ [flag]: true })
  expect(html).toContain('data-testid="widget-time"')
  expect(html).toContain('<div class="widget-mic-control"><button')
  expect(html).toContain('aria-label="Mute my mic"')
  expect(html).not.toContain('data-testid="widget-preview"')
  expect(html).toContain('data-mic-only="true"')
})

it('opens the full transcript card when live transcription is on', () => {
  const html = render({})
  expect(html).not.toContain('data-mic-only')
  expect(html).toContain('data-testid="widget-preview"')
  expect(html).toContain('role="log"')
})

it('keeps microphone warnings visible with live transcription off', () => {
  const html = render({ transcriptionDeferred: true, micState: 'still-off' })
  expect(html).not.toContain('data-mic-only')
  expect(html).toContain('Mic is still off. Try again.')
  expect(html).not.toContain('role="log"')
})
