import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { DictationView } from '../src/shared/dictation'
import { DictationPill } from '../src/renderer/src/windows/Dictation'

const pill = (view: DictationView) => renderToStaticMarkup(createElement(DictationPill, { view }))

it('shows the live wave while listening and clears the contents when hidden', () => {
  const html = pill({ state: 'listening' })
  expect(html).toContain('widget-pill dictation-capsule')
  expect(html).toContain('dictation-wave')
  expect(html).not.toContain('<path')
  expect(html.replace(/<[^>]*>/g, '')).toBe('')
  expect(pill({ state: 'hidden' })).toBe('')
})

it('cross-fades the live meter to the reduced-motion-aware setup spinner through delivery', () => {
  for (const state of ['finishing', 'pasting'] as const) {
    const html = pill({ state })
    expect(html).toContain('widget-pill dictation-capsule')
    expect(html).toContain('dictation-wave')
    expect(html).toContain('data-icon="LoaderCircle"')
    expect(html.match(/<path\b/g)).toHaveLength(1)
    expect(html).toContain('animate-spin motion-reduce:animate-none')
    expect(html).toContain('aria-label="Finishing…"')
    expect(html.replace(/<[^>]*>/g, '')).toBe('')
  }
})

it.each([
  ['clipboard', 'Couldn’t copy. Try again.'],
  ['microphone-blocked', 'Allow microphone access to dictate.'],
  ['microphone-device', 'Check your microphone and try again.'],
  ['model', 'Finish speech model setup in Yogurt.'],
  ['read', "Couldn't hear that. Try again."],
] as const)('keeps the recovery message for %s', (problem, message) => {
  const html = pill({ state: 'error', problem, maxWidth: 320 })
  expect(html).toContain('max-width:320px')
  expect(html).toContain(message.replaceAll("'", '&#x27;'))
  expect(html.includes('<button')).toBe(problem === 'microphone-blocked' || problem === 'model')
  expect(html).not.toContain('data-icon="LoaderCircle"')
})
