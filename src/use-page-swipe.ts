import { useEffect, useRef, type RefObject } from 'react';

// Let the reader keep native scrolling and text selection. Only a short,
// predominantly horizontal, single-finger gesture turns a page.
export function usePageSwipe(
  area: RefObject<HTMLElement | null>,
  enabled: boolean,
  turn: (direction: -1 | 1) => void,
  allowPan = false,
) {
  const latest = useRef(turn);
  latest.current = turn;
  useEffect(() => {
    const element = area.current;
    if (!enabled || !element) return;
    let origin: { x: number; y: number; time: number } | null = null;
    const clear = () => { origin = null; };
    const selected = () => window.getSelection()?.isCollapsed === false;
    const start = (event: TouchEvent) => {
      clear();
      if (event.touches.length !== 1 || selected()) return;
      if (allowPan && element.scrollWidth > element.clientWidth + 1) return;
      const touch = event.touches[0];
      origin = { x: touch.clientX, y: touch.clientY, time: event.timeStamp };
    };
    const end = (event: TouchEvent) => {
      const from = origin;
      clear();
      if (!from || event.touches.length || selected() || event.timeStamp - from.time > 500) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = touch.clientX - from.x;
      const dy = touch.clientY - from.y;
      if (Math.abs(dx) >= 52 && Math.abs(dx) >= 1.35 * Math.abs(dy)) {
        if (event.cancelable) event.preventDefault();
        latest.current(dx < 0 ? 1 : -1);
      }
    };
    const turnPage = (event: Event) => latest.current((event as CustomEvent<number>).detail < 0 ? -1 : 1);
    element.addEventListener('note:page-turn', turnPage);
    element.addEventListener('touchstart', start, { passive: true });
    element.addEventListener('touchend', end, { passive: false });
    element.addEventListener('touchcancel', clear);
    return () => {
      element.removeEventListener('note:page-turn', turnPage);
      element.removeEventListener('touchstart', start);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', clear);
    };
  }, [area, enabled, allowPan]);
}
