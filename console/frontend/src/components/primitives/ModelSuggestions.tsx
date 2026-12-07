import { useLayoutEffect, useRef, useState, type AriaAttributes, type KeyboardEvent } from "react";
import { positionDropdown, scrollDropdownOption, trackDropdown } from "./dropdown-position";

type Props = Pick<AriaAttributes, "aria-invalid" | "aria-describedby"> & {
  id: string;
  label: string;
  options?: readonly string[];
  value: string;
  disabled?: boolean;
  placeholder?: string;
  onValueChange: (value: string) => void;
};

export function ModelSuggestions(props: Props) {
  if (typeof HTMLElement.prototype.showPopover === "function") return <ThemedModelSuggestions {...props} />;

  const { id, label, options, value, disabled, placeholder, onValueChange, ...aria } = props;
  const listId = `${id}-options`;
  return <>
    <input id={id} className="input" list={listId} aria-label={label} {...aria}
      value={value} disabled={disabled} placeholder={placeholder}
      onChange={event => onValueChange(event.currentTarget.value)} />
    <datalist id={listId}>
      {options?.map(model => <option key={model} value={model} />)}
    </datalist>
  </>;
}

function ThemedModelSuggestions({ id, label, options = [], value, disabled, placeholder, onValueChange, ...aria }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLSpanElement>(null);
  const composing = useRef(false);
  const [browsing, setBrowsing] = useState<{ filter: string; choice: number } | null>(null);
  const listId = `${id}-options`;
  const filter = browsing?.filter.toLowerCase() ?? "";
  const matches = [...new Set(options.filter(option => option && option.toLowerCase().includes(filter)))];
  const expanded = Boolean(browsing && matches.length && !disabled);
  const active = expanded ? browsing?.choice ?? -1 : -1;
  const activeId = matches[active] === undefined ? undefined : `${listId}-${active}`;

  useLayoutEffect(() => {
    const field = input.current;
    const popup = list.current;
    if (!expanded || !field || !popup) return;
    popup.showPopover();
    const stopTracking = trackDropdown(field, popup);
    return () => {
      stopTracking();
      if (popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [expanded]);

  useLayoutEffect(() => {
    if (expanded && input.current && list.current) positionDropdown(input.current, list.current);
  }, [expanded, matches.length]);

  useLayoutEffect(() => {
    const popup = list.current;
    const option = popup?.children.item(active);
    if (popup && option instanceof HTMLElement) scrollDropdownOption(popup, option);
  }, [active]);

  function choose(model: string) {
    setBrowsing(null);
    onValueChange(model);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if ((event.key === "ArrowDown" || event.key === "ArrowUp") && matches.length) {
      event.preventDefault();
      const last = matches.length - 1;
      const choice = event.key === "ArrowDown" ? Math.min(active + 1, last)
        : active < 0 ? last : Math.max(active - 1, 0);
      setBrowsing({ filter, choice });
    } else if (event.key === "Escape" && browsing) {
      event.preventDefault();
      setBrowsing(null);
    } else if (event.key === "Enter" && activeId) {
      event.preventDefault();
      choose(matches[active]);
    } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) && browsing && active >= 0) {
      setBrowsing({ ...browsing, choice: -1 });
    }
  }

  return <span className="relative block min-w-0">
    <input ref={input} className={options.length ? "input block w-full pe-8" : "input block w-full"}
      id={id} role="combobox" aria-label={label} aria-autocomplete="list" aria-expanded={expanded} {...aria}
      aria-controls={listId} aria-activedescendant={activeId} autoComplete="off"
      value={value} disabled={disabled} placeholder={placeholder}
      onChange={event => {
        const text = event.currentTarget.value;
        if (!composing.current) setBrowsing({ filter: text, choice: -1 });
        onValueChange(text);
      }}
      onCompositionStart={() => {
        composing.current = true;
        setBrowsing(null);
      }}
      onCompositionEnd={event => {
        composing.current = false;
        setBrowsing({ filter: event.currentTarget.value, choice: -1 });
      }}
      onClick={() => { if (!expanded) setBrowsing({ filter: "", choice: -1 }); }}
      onBlur={() => setBrowsing(null)}
      onKeyDown={onKeyDown} />
    {!!options.length && <svg className="pointer-events-none absolute end-2.5 top-1/2 size-4 -translate-y-1/2 text-muted"
      viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>}
    <span ref={list} id={listId} popover="manual" className="dropdown-popup" role="listbox" aria-label={label}>
      {expanded && matches.map((model, index) => <span className="dropdown-option" key={model} role="option"
        id={`${listId}-${index}`} aria-selected={index === active} data-active={index === active || undefined}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          event.preventDefault();
          choose(model);
        }}>{model}</span>)}
    </span>
  </span>;
}
