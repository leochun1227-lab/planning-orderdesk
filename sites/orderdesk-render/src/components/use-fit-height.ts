// Planning, 2026-12-08: the table's horizontal scroll bar has to be visible without scrolling the page down. The grid
// box is sized to end at the bottom of the window (from where it starts on the page), so its own scroll bars — the
// horizontal one included — are always on screen; rows scroll inside the table. Re-measured when the window is resized
// or when what sits above the table (cards, tabs, chips) grows or shrinks.
import { useEffect, useRef, useState } from 'react';

export function useFitHeight<T extends HTMLElement>({ min = 360, gap = 10 } = {}) {
  const ref = useRef<T>(null);
  const [height, setHeight] = useState<number | undefined>(undefined);
  useEffect(() => {
    let last = -1;
    const measure = () => {
      const el = ref.current; if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      const h = Math.max(min, Math.floor(window.innerHeight - top - gap));
      if (h !== last) { last = h; setHeight(h); }
    };
    measure();
    window.addEventListener('resize', measure);
    const timer = window.setInterval(measure, 400); // content above the table changes without a resize event
    return () => { window.removeEventListener('resize', measure); window.clearInterval(timer); };
  }, [min, gap]);
  return { ref, style: height ? { height, minHeight: min } : undefined };
}
