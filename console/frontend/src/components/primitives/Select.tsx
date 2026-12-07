import { useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { AriaAttributes, KeyboardEvent, Ref } from 'react';
import { positionDropdown, scrollDropdownOption, trackDropdown } from './dropdown-position';

interface Option {
  value: string | number;
  label: string;
  detail?: string;
  disabled?: boolean;
}

interface SelectProps extends AriaAttributes {
  id?: string;
  className?: string;
  disabled?: boolean;
  value: string | number;
  onValueChange: (value: string) => void;
  options: readonly Option[];
  detailsInMenu?: boolean;
  ref?: Ref<HTMLButtonElement | HTMLSelectElement>;
}

const hasPopover = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';

export function SelectChevron() {
  return <svg data-chevron width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

export default function Select({ id, className, disabled, value, onValueChange, options, detailsInMenu, ref, ...aria }: SelectProps) {
  const generatedId = useId();
  const triggerId = id ?? generatedId;
  const listId = `${triggerId}-options`;
  const trigger = useRef<HTMLButtonElement>(null);
  const native = useRef<HTMLSelectElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef({ text: '', time: 0 });
  const [open, setOpen] = useState(false);
  const [activeValue, setActive] = useState<string | null>(null);

  const enabled = options.filter(option => !option.disabled);
  const selected = options.find(option => String(option.value) === String(value)) ?? enabled[0];
  const activeIndex = options.findIndex(option => !option.disabled && String(option.value) === activeValue);
  const activeId = activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined;
  const menuWidth = detailsInMenu && options.some(option => option.detail) ? 240 : undefined;
  const sizer = options.reduce((longest, option) => {
    const text = option.detail && !detailsInMenu ? `${option.label}  ${option.detail}` : option.label;
    return text.length > longest.length ? text : longest;
  }, '');
  useImperativeHandle(ref, () => (trigger.current ?? native.current)!);

  useLayoutEffect(() => {
    if (!open || !trigger.current || !list.current) return;
    return trackDropdown(trigger.current, list.current, menuWidth ? { width: menuWidth, align: 'end' } : undefined);
  }, [open, menuWidth]);

  useLayoutEffect(() => {
    if (!open || !trigger.current || !list.current) return;
    positionDropdown(trigger.current, list.current, menuWidth ? { width: menuWidth, align: 'end' } : undefined);
    const option = activeId && document.getElementById(activeId);
    if (option) scrollDropdownOption(list.current, option);
  }, [open, activeId, options.length, menuWidth]);

  function close() {
    if (list.current?.matches(':popover-open')) list.current.hidePopover();
    setOpen(false);
    search.current.text = '';
  }

  function show(option?: Option) {
    if (!trigger.current || !list.current || trigger.current.matches(':disabled')) return;
    trigger.current.focus({ preventScroll: true });
    setActive(option ? String(option.value) : null);
    if (!list.current.matches(':popover-open')) list.current.showPopover();
    setOpen(true);
  }

  function choose(option?: Option) {
    close();
    if (option && !option.disabled && String(option.value) !== String(value)) onValueChange(String(option.value));
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const current = enabled.findIndex(option => String(option.value) === activeValue);
    const { key } = event;
    if (key === 'Tab' && open) {
      choose(enabled[current]);
      return;
    }
    if (key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if ((key === 'Enter' || key === ' ') && open) {
      event.preventDefault();
      choose(enabled[current]);
      return;
    }
    if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'Home' || key === 'End') {
      event.preventDefault();
      const last = enabled.length - 1;
      const next = key === 'Home' ? 0 : key === 'End' ? last
        : key === 'ArrowUp' ? (current < 0 ? last : Math.max(0, current - 1))
          : Math.min(last, current + 1);
      show(!open && key.startsWith('Arrow') && !selected?.disabled ? selected : enabled[next]);
      return;
    }
    if (key.length !== 1 || key === ' ') return;
    const now = performance.now();
    const char = key.toLocaleLowerCase();
    const prefix = (now - search.current.time < 650 ? search.current.text : '') + char;
    search.current = { text: prefix, time: now };
    const repeated = [...prefix].every(letter => letter === char);
    const start = repeated ? current + 1 : Math.max(0, current);
    const ordered = [...enabled.slice(start), ...enabled.slice(0, start)];
    const match = ordered.find(option => option.label.toLocaleLowerCase().startsWith(repeated ? char : prefix));
    if (match) {
      event.preventDefault();
      show(match);
    }
  }

  if (!hasPopover) return (
    <select id={id} ref={native} className={className} {...aria} disabled={disabled} value={value}
            onChange={event => onValueChange(event.currentTarget.value)}>
      {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>
        {option.detail ? `${option.label} (${option.detail})` : option.label}
      </option>)}
    </select>
  );

  return <>
    <button {...aria} id={triggerId} ref={trigger} className={`${className ?? 'input'} dropdown-trigger`} type="button"
            role="combobox" value={selected?.value ?? value} disabled={disabled || !options.length}
            aria-expanded={open} aria-controls={listId} aria-activedescendant={open ? activeId : undefined}
            popoverTarget={listId} onBlur={close} onKeyDown={onKeyDown}
            onClick={event => {
              event.preventDefault();
              if (list.current?.matches(':popover-open')) close();
              else show(selected?.disabled ? enabled[0] : selected);
            }}>
      <span className="dropdown-label">
        <span aria-hidden="true" className="dropdown-sizer">{sizer}</span>
        <span>
          {selected?.label ?? '—'}
          {!detailsInMenu && selected?.detail && <> <small className="ms-1.5 text-xs text-muted">{selected.detail}</small></>}
        </span>
      </span>
      <SelectChevron />
    </button>
    <div className="dropdown-popup" ref={list} id={listId} popover="auto" role="listbox"
         aria-label={aria['aria-label']} aria-labelledby={aria['aria-labelledby'] ?? (aria['aria-label'] ? undefined : triggerId)}
         onToggle={event => {
           if (!event.currentTarget.matches(':popover-open')) close();
         }}>
      {options.map((option, index) => (
        <div key={option.value} id={`${listId}-${index}`} className="dropdown-option" role="option"
             aria-selected={option === selected} aria-disabled={option.disabled || undefined}
             data-value={String(option.value)} data-active={index === activeIndex || undefined}
             onMouseDown={event => event.preventDefault()}
             onClick={event => {
               event.preventDefault();
               if (!option.disabled) choose(option);
             }}>
          <span>{option.label}</span>
          {option.detail && <span className="ms-auto text-end text-xs text-muted">{option.detail}</span>}
          {option === selected && <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="m3.5 8 3 3 6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
        </div>
      ))}
    </div>
  </>;
}
