import type { IUnicodeVersionProvider } from '@xterm/xterm';

// Character widths as Windows' console counts them.
//
// Every terminal here runs behind ConPTY, and ConPTY redraws the screen by
// skipping over cells it believes are already right (cursor-forward). If
// xterm gives a character a different width than ConPTY, every later cell on
// the line lands one column off and old characters show through. Unicode 11
// fixed the plain emoji; what it still gets wrong, measured on this machine
// against the real console (8,541 strings, see the comments below):
//
//  1. Emoji newer than Unicode 11 (🥲 🫠 🪴 …) and a few symbols: OVERRIDES.
//  2. Emoji clusters. Windows gives ANY emoji cluster two cells:
//       - a symbol followed by VS16, the "emoji version" mark (⚠️ ✔️ ❤️ 1️⃣),
//         two cells in all 1,799 cases measured, even for plain arrows;
//       - skin tones (👍🏽) and ZWJ sequences (👨‍💻, families, ❤️‍🔥).
//     Unicode 11 counts VS16 as nothing and adds up the pieces of a cluster
//     (👨‍👩‍👧‍👦 = 8 cells instead of 2).
//
// VS15 (the "text version" mark) keeps the symbol's own width on Windows,
// which is what Unicode 11 already does. Flags and keycaps without VS16
// already matched.

// [first, last, width]: codepoints where the console disagrees with the
// Unicode 11 table. Generated from the measurements, sorted, non-overlapping.
const OVERRIDES: ReadonlyArray<readonly [number, number, 0 | 1 | 2]> = [
  [0x2630, 0x2637, 2], [0x268A, 0x268F, 2], [0x1F6D6, 0x1F6D7, 2], [0x1F6DC, 0x1F6DF, 2],
  [0x1F6FB, 0x1F6FC, 2], [0x1F7F0, 0x1F7F0, 2], [0x1F90C, 0x1F90C, 2], [0x1F93B, 0x1F93B, 1],
  [0x1F946, 0x1F946, 1], [0x1F972, 0x1F972, 2], [0x1F977, 0x1F979, 2], [0x1F9A3, 0x1F9A4, 2],
  [0x1F9AB, 0x1F9AD, 2], [0x1F9CB, 0x1F9CC, 2], [0x1FA74, 0x1FA77, 2], [0x1FA7B, 0x1FA7C, 2],
  [0x1FA83, 0x1FA89, 2], [0x1FA8F, 0x1FA8F, 2], [0x1FA96, 0x1FAC6, 2], [0x1FACE, 0x1FADC, 2],
  [0x1FADF, 0x1FAE9, 2], [0x1FAF0, 0x1FAF8, 2],
];

function overrideWidth(cp: number): 0 | 1 | 2 | -1 {
  let lo = 0;
  let hi = OVERRIDES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [first, last, width] = OVERRIDES[mid];
    if (cp < first) hi = mid - 1;
    else if (cp > last) lo = mid + 1;
    else return width;
  }
  return -1;
}

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const SKIN_TONE_FIRST = 0x1f3fb;
const SKIN_TONE_LAST = 0x1f3ff;
// Join state carried to the next character: "the cluster ends with a ZWJ, so
// the next symbol belongs to it".
const AFTER_ZWJ = 1;

// Same bit layout as xterm's UnicodeService.createPropertyValue.
function props(state: number, width: number, join: boolean): number {
  return ((state & 0xffffff) << 3) | ((width & 3) << 1) | (join ? 1 : 0);
}

/**
 * A provider to register with `term.unicode.register`, built on the Unicode 11
 * one (passed in, so its table isn't copied here).
 */
export function windowsUnicodeProvider(base: IUnicodeVersionProvider): IUnicodeVersionProvider {
  const wcwidth = (cp: number): 0 | 1 | 2 => {
    const w = overrideWidth(cp);
    return w === -1 ? base.wcwidth(cp) : w;
  };
  return {
    version: 'windows',
    wcwidth,
    charProperties(cp: number, preceding: number): number {
      const prevWidth = (preceding >> 1) & 3;
      if (preceding !== 0 && prevWidth > 0) {
        // The symbol right after a ZWJ joins the cluster. Letters and digits
        // (below U+2000) never continue an emoji, so they stay separate.
        if (preceding >> 3 === AFTER_ZWJ && cp >= 0x2000) return props(0, prevWidth, true);
        // Emoji version mark: the whole cluster becomes two cells.
        if (cp === VS16) return props(0, 2, true);
        if (prevWidth === 2) {
          if (cp >= SKIN_TONE_FIRST && cp <= SKIN_TONE_LAST) return props(0, 2, true);
          if (cp === ZWJ) return props(AFTER_ZWJ, 2, true);
        }
      }
      // Everything else: Unicode 11's own rule (zero-width marks join the
      // previous cell), with the corrected widths.
      let width: number = wcwidth(cp);
      let join = width === 0 && preceding !== 0;
      if (join) {
        if (prevWidth === 0) join = false;
        else if (prevWidth > width) width = prevWidth;
      }
      return props(0, width, join);
    },
  };
}
