import { ArrowLeft } from './Icons'

export function BackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" className="ghost-btn back-button" onClick={onClick}>
    <ArrowLeft size={14} className="rtl:-scale-x-100" aria-hidden="true" />{label}
  </button>
}
