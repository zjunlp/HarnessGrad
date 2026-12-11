import { useEffect, useSyncExternalStore } from 'react';
import { confirmDiscard, settleConfirmation } from './confirmation';
import { cancelThemeTransition } from './motion';

export type ConsolePage = 'runs' | 'trace' | 'version' | 'domain' | 'harness'
  | 'launch' | 'submit' | 'evidence' | 'evolve' | 'plugins';

const documents: Readonly<Record<string, ConsolePage | undefined>> = {
  '/domain.html': 'domain',
  '/evidence.html': 'evidence',
  '/evolve.html': 'evolve',
  '/harness.html': 'harness',
  '/launch.html': 'launch',
  '/plugins.html': 'plugins',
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
const guards = new Set<() => string | null>();
const entry = 'hgConsoleNavigation';
let current = new URL(window.location.href);
const initialPosition: unknown = history.state?.[entry];
let position = typeof initialPosition === 'number' && Number.isSafeInteger(initialPosition) ? initialPosition : 0;
let restoring: (() => void) | null = null;
let approvedTraversal: { href: string; position: number } | null = null;

function canonical(url: URL): URL {
  if ((url.pathname === '/' || url.pathname === '/index.html')
      && !/^#\/?(?:runs(?:\/|$)|trace(?:\?|$)|(?:version|harness)(?:[/?]|$))/.test(url.hash)) {
    url.hash = '/runs';
  }
  return url;
}

function writeLocation(url: URL, replace: boolean, statePatch?: Record<string, unknown>) {
  if (!replace) position += 1;
  const state = { ...(replace ? history.state : {}), ...statePatch, [entry]: position };
  if (replace) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
}

current = canonical(current);
writeLocation(current, true);

function publish(url: URL, updateHistory: () => void) {
  // Publish the new route before the next paint, without an outgoing page snapshot.
  if (consolePage(current) !== consolePage(url)) cancelThemeTransition();
  updateHistory();
  current = url;
  settleConfirmation(false);
  listeners.forEach((listener) => listener());
}

function leaveMessage() {
  for (const guard of guards) {
    const message = guard();
    if (message) return message;
  }
  return null;
}

export async function navigate(href: string, options: { replace?: boolean; state?: Record<string, unknown> } = {}): Promise<boolean> {
  const origin = current;
  const next = canonical(new URL(href, origin));
  if (restoring || approvedTraversal || next.origin !== origin.origin || !consolePage(next)) return false;
  if (next.href === origin.href) return true;
  const message = leaveMessage();
  if (message && (!await confirmDiscard(message) || current !== origin || restoring || approvedTraversal)) return false;
  publish(next, () => writeLocation(next, Boolean(options.replace), options.state));
  return current.href === next.href;
}

function showTraversal(destination: URL, destinationPosition: unknown) {
  const next = canonical(destination);
  publish(next, () => {
    if (typeof destinationPosition === 'number') position = destinationPosition;
    writeLocation(next, true);
  });
}

function confirmTraversal(destination: URL, destinationPosition: unknown, message: string) {
  const origin = current;
  const offset = typeof destinationPosition === 'number' ? destinationPosition - position : 0;
  const ask = async () => {
    if (!await confirmDiscard(message) || current !== origin || restoring) return;
    if (typeof destinationPosition === 'number' && offset) {
      approvedTraversal = { href: destination.href, position: destinationPosition };
      history.go(offset);
    } else {
      showTraversal(destination, destinationPosition);
    }
  };

  // Keep the address on the draft while asking. A confirmed traversal can then
  // use the original entry without duplicating or truncating browser history.
  if (offset) {
    restoring = () => { void ask(); };
    history.go(-offset);
  } else {
    writeLocation(origin, true);
    void ask();
  }
}

window.addEventListener('popstate', () => {
  const destination = new URL(window.location.href);
  const destinationPosition: unknown = history.state?.[entry];
  if (restoring) {
    const afterRestore = restoring;
    restoring = null;
    if (destination.href === current.href && destinationPosition === position) {
      afterRestore();
      return;
    }
  }
  if (approvedTraversal) {
    const approved = approvedTraversal;
    approvedTraversal = null;
    if (approved.href === destination.href && approved.position === destinationPosition) {
      showTraversal(destination, destinationPosition);
      return;
    }
  }
  if (destination.href === current.href) {
    if (typeof destinationPosition === 'number') position = destinationPosition;
    return;
  }
  const message = leaveMessage();
  if (message) confirmTraversal(destination, destinationPosition, message);
  else showTraversal(destination, destinationPosition);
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
  void navigate(url.href);
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useConsoleLocation(): URL {
  return useSyncExternalStore(subscribe, () => current);
}

export function consoleHistoryPosition() {
  return position;
}

export function updateConsoleQuery(update: (query: URLSearchParams) => void, options: { replace?: boolean } = {}) {
  const next = new URL(current);
  update(next.searchParams);
  return navigate(next.href, options);
}

function preventUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = '';
}

export function useNavigationGuard(guard: (() => string | null) | null) {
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
