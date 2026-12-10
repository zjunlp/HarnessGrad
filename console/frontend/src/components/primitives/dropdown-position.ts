const gap = 4;
const inset = 8;
const maxMenuHeight = 288;

type DropdownLayout = { width?: number; maxHeight?: number; align?: 'start' | 'end' };

export function positionDropdown(anchor: HTMLElement, popup: HTMLElement, layout: DropdownLayout = {}) {
  const bounds = anchor.getBoundingClientRect();
  const viewport = document.documentElement;
  const width = Math.min(Math.max(layout.width ?? bounds.width, 160), Math.max(0, viewport.clientWidth - 2 * inset));
  const maxHeight = layout.maxHeight ?? maxMenuHeight;
  const lowerEdge = Math.max(inset, bounds.bottom + gap);
  const upperEdge = Math.min(viewport.clientHeight - inset, bounds.top - gap);
  const below = Math.max(0, viewport.clientHeight - lowerEdge - inset);
  const above = Math.max(0, upperEdge - inset);
  const rtl = getComputedStyle(anchor).direction === 'rtl';
  const rightAligned = layout.align === 'end' ? !rtl : rtl;
  const edge = rightAligned ? bounds.right - width : bounds.left;
  const left = Math.max(inset, Math.min(edge, viewport.clientWidth - width - inset));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${maxHeight}px`;
  const fitsBelow = popup.getBoundingClientRect().height <= below;
  const placeAbove = !fitsBelow && above > below;
  popup.style.maxHeight = `${Math.min(maxHeight, placeAbove ? above : below)}px`;
  popup.style.left = `${left}px`;
  popup.style.top = placeAbove
    ? `${upperEdge - popup.getBoundingClientRect().height}px`
    : `${lowerEdge}px`;
}

export function trackDropdown(anchor: HTMLElement, popup: HTMLElement, layout?: DropdownLayout) {
  const reposition = (event?: Event) => {
    if (event?.target instanceof Node && popup.contains(event.target)) return;
    positionDropdown(anchor, popup, layout);
  };
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => reposition());
  });
  reposition();
  observer.observe(anchor);
  observer.observe(popup);
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener('resize', reposition);
    window.removeEventListener('scroll', reposition, true);
  };
}

export function scrollDropdownOption(popup: HTMLElement, option: HTMLElement) {
  const list = popup.getBoundingClientRect();
  const row = option.getBoundingClientRect();
  if (row.top < list.top) popup.scrollTop += row.top - list.top;
  else if (row.bottom > list.bottom) popup.scrollTop += row.bottom - list.bottom;
}
