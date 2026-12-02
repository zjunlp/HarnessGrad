const gap = 4;
const inset = 8;
const maxMenuHeight = 288;

export function positionDropdown(anchor: HTMLElement, popup: HTMLElement) {
  const bounds = anchor.getBoundingClientRect();
  const viewport = document.documentElement;
  const width = Math.min(Math.max(bounds.width, 160), viewport.clientWidth - 2 * inset);
  const below = Math.max(0, viewport.clientHeight - bounds.bottom - gap - inset);
  const above = Math.max(0, bounds.top - gap - inset);
  const left = Math.max(inset, Math.min(bounds.left, viewport.clientWidth - width - inset));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${maxMenuHeight}px`;
  const fitsBelow = popup.getBoundingClientRect().height <= below;
  const placeAbove = !fitsBelow && above > below;
  popup.style.maxHeight = `${Math.min(maxMenuHeight, placeAbove ? above : below)}px`;
  popup.style.left = `${left}px`;
  popup.style.top = placeAbove
    ? `${bounds.top - gap - popup.getBoundingClientRect().height}px`
    : `${bounds.bottom + gap}px`;
}

export function trackDropdown(anchor: HTMLElement, popup: HTMLElement) {
  const reposition = (event?: Event) => {
    if (event?.target instanceof Node && popup.contains(event.target)) return;
    positionDropdown(anchor, popup);
  };
  reposition();
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);
  return () => {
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
