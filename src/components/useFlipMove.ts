'use client';
import { RefObject, useCallback, useLayoutEffect, useRef } from 'react';

// Animate a task to its new place when its step changes (the ▲▼ arrows), so
// the eye can follow it instead of seeing it vanish and reappear elsewhere.
// FLIP: remember where every row was, let React re-render, then start each
// row from its old place and slide it to the new one. The moved task's
// background also travels: from its old zone's colour, lighter on the way,
// then easing into its new zone's colour.
//
// Rows are found by `data-flip-id` inside `containerRef`. Positions are taken
// relative to the container, so scrolling between two renders is not mistaken
// for movement. Only renders that follow `markMoved` animate: adding, editing
// or dragging tasks (dnd-kit has its own animation) stay instant.

const MOVE_MS = 520; // the moved task's slide
const SHIFT_MS = 320; // the tasks making room for it
const HOLD_MS = 320; // lit up on arrival
const SETTLE_MS = 1200; // back to the new zone's colour
const EASE_MOVE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const EASE_SOFT = 'cubic-bezier(0.4, 0, 0.2, 1)';
// A step change goes through disk before it shows: give up waiting after this.
const WAIT_MS = 1500;

type Rgba = [number, number, number, number];

function parseColor(css: string): Rgba {
  const m = css.match(/rgba?\(([^)]+)\)/);
  if (!m) return [0, 0, 0, 0];
  const [r, g, b, a] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  return [r, g, b, Number.isFinite(a) ? a : 1];
}

const toCss = ([r, g, b, a]: Rgba) =>
  `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a.toFixed(3)})`;

// The same colour with a layer of white over it: lighter, whatever the tint
// (rows are mostly transparent tints over the panel).
function lighten([r, g, b, a]: Rgba, white = 0.13): Rgba {
  const alpha = Math.min(1, a + white);
  const mix = (c: number) => (c * a + 255 * white) / alpha;
  return [mix(r), mix(g), mix(b), alpha];
}

export function useFlipMove(containerRef: RefObject<HTMLElement | null>) {
  const rects = useRef(new Map<string, { x: number; y: number }>());
  const pending = useRef<{ id: string; at: number; from: string } | null>(null);

  useLayoutEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const base = root.getBoundingClientRect();
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-flip-id]'));
    const next = new Map<string, { x: number; y: number }>();
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      next.set(el.dataset.flipId!, { x: r.left - base.left, y: r.top - base.top });
    }

    const move = pending.current;
    if (move && Date.now() - move.at > WAIT_MS) pending.current = null;
    const before = move ? rects.current.get(move.id) : undefined;
    const after = move ? next.get(move.id) : undefined;
    // The change hasn't reached the screen yet (still saving): keep the old
    // positions and the pending move for the next render.
    const arrived = move && (!after || !before || before.x !== after.x || before.y !== after.y);

    if (move && arrived && pending.current) {
      pending.current = null;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        for (const el of rows) {
          const id = el.dataset.flipId!;
          const was = rects.current.get(id);
          const now = next.get(id)!;
          const isMoved = id === move.id;
          if (was) {
            const dx = was.x - now.x;
            const dy = was.y - now.y;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
              el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
                duration: isMoved ? MOVE_MS : SHIFT_MS,
                easing: EASE_MOVE,
              });
            }
          }
          if (isMoved) animateColour(el, move.from);
        }
      }
      rects.current = next;
      return;
    }
    if (!pending.current) rects.current = next;
  });

  /** Call right before changing a task's step. */
  const markMoved = useCallback(
    (id: string) => {
      const el = containerRef.current?.querySelector<HTMLElement>(`[data-flip-id="${CSS.escape(id)}"]`);
      const from = el ? getComputedStyle(el).backgroundColor : 'rgba(0, 0, 0, 0)';
      pending.current = { id, at: Date.now(), from };
    },
    [containerRef]
  );

  return markMoved;
}

// Old zone's colour → lighter while travelling → held a moment → the new
// zone's colour. The row's own colour transition is switched off for the
// duration: a CSS transition outranks an animation, and the two fighting
// over the same colour is what made the fade stutter.
function animateColour(el: HTMLElement, fromCss: string) {
  const previousTransition = el.style.transition;
  el.style.transition = 'none';
  const to = parseColor(getComputedStyle(el).backgroundColor);
  const from = parseColor(fromCss);
  const lit = lighten(from[3] > to[3] ? from : to);
  const total = MOVE_MS + HOLD_MS + SETTLE_MS;
  const anim = el.animate(
    [
      { backgroundColor: toCss(from), easing: EASE_SOFT },
      { backgroundColor: toCss(lit), offset: MOVE_MS / total },
      { backgroundColor: toCss(lit), offset: (MOVE_MS + HOLD_MS) / total, easing: EASE_SOFT },
      { backgroundColor: toCss(to) },
    ],
    { duration: total }
  );
  const restore = () => {
    el.style.transition = previousTransition;
  };
  anim.onfinish = restore;
  anim.oncancel = restore;
}
