import { useEffect, useSyncExternalStore } from 'react';

export type ConsolePage = 'runs' | 'trace' | 'version' | 'domain' | 'harness'
  | 'launch' | 'submit' | 'evidence' | 'evolve';

const documents: Readonly<Record<string, ConsolePage | undefined>> = {
  '/domain.html': 'domain',
  '/evidence.html': 'evidence',
  '/evolve.html': 'evolve',
  '/harness.html': 'harness',
  '/launch.html': 'launch',
  '/submit.html': 'submit',
  '/trace.html': 'trace',
};

export function consolePage(url: URL): ConsolePage | undefined {
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const hash = url.hash.replace(/^#\/?/, '');
    if (/^trace(?:\?|$)/.test(hash)) return 'trace';
    if (/^(?:version|harness)(?:[/?]|$)/.test(hash)) return 'version';
    return 'runs';
  }
  return Object.hasOwn(documents, url.pathname) ? documents[url.pathname] : undefined;
}

const listeners = new Set<() => void>();
const guards = new Set<() => boolean>();
const entry = 'hgConsoleNavigation';
let current = new URL(window.location.href);
const initialPosition: unknown = history.state?.[entry];
let position = typeof initialPosition === 'number' && Number.isSafeInteger(initialPosition) ? initialPosition : 0;
let restoring = false;

function canonical(url: URL): URL {
  if ((url.pathname === '/' || url.pathname === '/index.html')
      && !/^#\/?(?:runs(?:\/|$)|trace(?:\?|$)|(?:version|harness)(?:[/?]|$))/.test(url.hash)) {
    url.hash = '/runs';
  }
  return url;
}

function writeLocation(url: URL, replace: boolean) {
  if (!replace) position += 1;
  const state = { ...history.state, [entry]: position };
  if (replace) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
}

current = canonical(current);
writeLocation(current, true);

function publish(url: URL) {
  current = url;
  listeners.forEach((listener) => listener());
}

function canLeave(): boolean {
  for (const guard of guards) {
    if (!guard()) return false;
  }
  return true;
}

export function navigate(href: string, options: { replace?: boolean } = {}): boolean {
  const next = canonical(new URL(href, current));
  if (restoring || next.origin !== current.origin || !consolePage(next)) return false;
  if (next.href === current.href) return true;
  if (!canLeave()) return false;
  writeLocation(next, Boolean(options.replace));
  publish(next);
  return true;
}

window.addEventListener('popstate', () => {
  const destination = new URL(window.location.href);
  const destinationPosition: unknown = history.state?.[entry];
  if (restoring) {
    restoring = false;
    if (destination.href === current.href) return;
  }
  if (destination.href === current.href) return;
  if (!canLeave()) {
    if (typeof destinationPosition === 'number' && destinationPosition !== position) {
      restoring = true;
      history.go(position - destinationPosition);
    } else {
      writeLocation(current, true);
    }
    return;
  }
  if (typeof destinationPosition === 'number') position = destinationPosition;
  const next = canonical(destination);
  writeLocation(next, true);
  publish(next);
});

document.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const link = target.closest<HTMLAnchorElement>('a[href]');
  if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
  const url = new URL(link.href);
  if (url.origin !== current.origin || !consolePage(url)) return;
  event.preventDefault();
  navigate(url.href);
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useConsoleLocation(): URL {
  return useSyncExternalStore(subscribe, () => current);
}

function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = '';
}

export function useNavigationGuard(guard: (() => boolean) | null) {
  useEffect(() => {
    if (!guard) return;
    guards.add(guard);
    window.addEventListener('beforeunload', preventUnload);
    return () => {
      guards.delete(guard);
      if (!guards.size) window.removeEventListener('beforeunload', preventUnload);
    };
  }, [guard]);
}
