import { flushSync } from 'react-dom';

let active: ViewTransition | undefined;

export function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function cancelThemeTransition() {
  active?.skipTransition();
}

export function transitionTheme(change: () => void, point: { x: number; y: number }) {
  if (active || document.hidden || prefersReducedMotion() || !document.startViewTransition
      || document.querySelector('dialog[open]')) {
    cancelThemeTransition();
    change();
    return;
  }
  const root = document.documentElement;
  root.dataset.viewMotion = 'theme';
  const started = document.startViewTransition(() => flushSync(change));
  active = started;
  const finish = () => {
    if (active !== started) return;
    active = undefined;
    delete root.dataset.viewMotion;
  };
  void started.finished.then(finish, finish);
  void started.ready.then(() => {
    const { x, y } = point;
    const radius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    document.documentElement.animate(
      { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
      { duration: 260, easing: 'ease-out', pseudoElement: '::view-transition-new(root)' },
    );
  }).catch(() => started.skipTransition());
}
