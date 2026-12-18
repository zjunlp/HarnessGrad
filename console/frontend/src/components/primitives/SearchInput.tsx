import { useRef } from 'react';
import { useI18n } from '../../core/preferences';
import { useSearchShortcut } from '../../core/search-shortcut';
import { ShellIcon } from '../../shell/ShellIcon';

export default function SearchInput({ id, label, placeholder, value, onChange, disabled, className = '' }: {
  id?: string;
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  useSearchShortcut(input, !disabled);

  return <div className={'group relative min-w-0 ' + className}>
    <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 start-3 flex items-center text-muted">
      <ShellIcon name="search" />
    </span>
    <input id={id} ref={input} type="search" aria-keyshortcuts="/" aria-label={label}
      className="input w-full appearance-none ps-9 pe-9 [&::-webkit-search-cancel-button]:hidden"
      placeholder={placeholder} value={value} disabled={disabled}
      onChange={event => onChange(event.currentTarget.value)} />
    {value ? (
      <button type="button" className="btn btn--ghost btn--sm absolute end-1 top-1/2 size-7 -translate-y-1/2 p-0"
        aria-label={t('Clear search', '清空搜索')} disabled={disabled}
        onClick={() => {
          onChange('');
          input.current?.focus();
        }}>
        <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 16 16"
          fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="m4 4 8 8m0-8-8 8" />
        </svg>
      </button>
    ) : !disabled && (
      <kbd aria-hidden="true"
        className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2 rounded bg-inset px-1.5 text-xs text-muted group-focus-within:invisible">/</kbd>
    )}
  </div>;
}
