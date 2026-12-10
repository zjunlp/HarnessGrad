import { flushSync } from 'react-dom';

let active: ViewTransition | undefined;

export function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function transition(kind: 'page' | 'theme', change: () => void): ViewTransition | undefined {
  if (active || document.hidden || prefersReducedMotion() || !document.startViewTransition
      || document.querySelector('dialog[open]')) {
    active?.skipTransition();
    change();
    return;
  }
  const root = document.documentElement;
  root.dataset.viewMotion = kind;
  const started = document.startViewTransition(() => flushSync(change));
  active = started;
  void started.ready.catch(() => {});
  const finish = () => {
    if (active !== started) return;
    active = undefined;
    delete root.dataset.viewMotion;
  };
  void started.finished.then(finish, finish);
  return started;
}

export async function transitionPage(change: () => void) {
  await transition('page', change)?.updateCallbackDone;
}

export function transitionTheme(change: () => void, point: { x: number; y: number }) {
  const started = transition('theme', change);
  if (!started) return;
  void started.ready.then(() => {
    const { x, y } = point;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 260, easing: 'ease-out', pseudoElement: '::view-transition-new(root)' },
    );
  }).catch(() => started.skipTransition());
}
