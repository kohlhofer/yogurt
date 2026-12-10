import { useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { t } from '../../../shared/i18n'
import { SEARCH_FILTER_LIMIT } from '../../../shared/searchQuery'
import { Check, ChevronDown, X } from './Icons'
import { Checkbox } from './Checkbox'

type Choice = { value: string; label: string; icon?: ReactNode }
export function SearchFilter({ label, values = [], choices, change, multiple = false, ariaLabel = label }: {
  label: string; values?: string[]; choices: Choice[]; change: (values: string[]) => void; multiple?: boolean; ariaLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const matches = choices.filter(c => c.label.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const current = choices.find(c => c.value === values[0])
  const caption = values.length > 1 ? t('{label}: {value}', { label, value: values.length }) : current?.label ?? label
  const choose = (value: string) => {
    change(multiple ? values.includes(value) ? values.filter(v => v !== value) : [...values, value] : [value])
    if (!multiple) setOpen(false)
  }
  const key = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    const rows = Array.from(popup.current?.querySelectorAll<HTMLElement>('[data-filter-choice]:not(:disabled)') ?? [])
    const at = rows.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus({ preventScroll: true })
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = at < 0 ? (e.key === 'ArrowDown' ? 0 : rows.length - 1) : (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
      rows[next]?.focus({ preventScroll: true }); rows[next]?.scrollIntoView({ block: 'nearest' })
    } else if (at >= 0 && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault(); choose(rows[at].dataset.filterChoice!)
    } else if (e.key === 'Enter' && document.activeElement === input.current && rows[0]) {
      e.preventDefault(); choose(rows[0].dataset.filterChoice!)
    }
  }
  return <Popover.Root open={open} onOpenChange={next => { setOpen(next); setQuery('') }}>
    <span className="result-filter" data-active={values.length > 0}>
      <Popover.Trigger ref={trigger} className="result-filter-trigger" aria-label={ariaLabel} title={caption}>
        <span>{caption}</span><ChevronDown size={13} aria-hidden="true" />
      </Popover.Trigger>
      {!!values.length && <button type="button" className="result-filter-clear" aria-label={t('Clear {filter}', { filter: label })}
        onClick={() => { change([]); trigger.current?.focus({ preventScroll: true }) }}><X size={12} aria-hidden="true" /></button>}
    </span>
    <Popover.Portal>
      <Popover.Positioner side="bottom" align="start" sideOffset={6} collisionAvoidance={{ fallbackAxisSide: 'none' }} collisionPadding={12} positionMethod="fixed" className="ask-selector-positioner">
        <Popover.Popup ref={popup} className="ask-picker search-filter-picker" aria-label={label} onKeyDown={key}
          initialFocus={multiple ? input : () => popup.current?.querySelector<HTMLElement>('[aria-checked=true]') ?? true} finalFocus={trigger}>
          {multiple && <input ref={input} className="ask-picker-search" type="search" value={query} maxLength={200}
            placeholder={t('Search…')} aria-label={t('Search…')} onChange={e => setQuery(e.target.value)} />}
          <div className="ask-picker-results" role={multiple ? 'group' : 'radiogroup'} aria-label={label}>
            {matches.map(c => multiple ? <label key={c.value} className="search-filter-option">
              <Checkbox data-filter-choice={c.value} checked={values.includes(c.value)} onChange={() => choose(c.value)}
                disabled={values.length >= SEARCH_FILTER_LIMIT && !values.includes(c.value)} />
              {c.icon}<span>{c.label}</span>
            </label> : <button type="button" key={c.value} role="radio" aria-checked={c.value ? values.includes(c.value) : !values.length} data-filter-choice={c.value}
              onClick={() => choose(c.value)}><span>{c.label}</span>{(c.value ? values.includes(c.value) : !values.length) && <Check size={14} aria-hidden="true" />}</button>)}
            {!matches.length && <p role="status">{t('No matches')}</p>}
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
