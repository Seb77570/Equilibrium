import { Terminal, IDisposable, IUnicodeVersionProvider } from '@xterm/xterm';
import { windowsUnicodeProvider } from './windowsUnicode';
import { terminalLinkHandler, urlLinkProvider } from './terminalLinks';
// Type-only import: the fit addon's bundle is a UMD wrapper that touches
// `self` at module scope, which crashes Next's static prerender. It is
// required lazily below instead — getOrCreateTerminalEntry only ever runs in
// the browser, so the module is never evaluated on the server.
import type { FitAddon } from '@xterm/addon-fit';

// Persistent xterm registry, keyed by tab id.
//
// Why this exists in two parts:
//
// 1. Bleed prevention. React reuses TerminalTab across tab switches when JSX
//    position is the same — without `key={tab.id}` and per-id state, the new
//    tab inherits the previous tab's xterm via useRef and shows old content.
//
// 2. xterm.open() can only be called ONCE per parent. Calling it on a fresh
//    React-managed div on every remount leaves xterm's renderer in an
//    inconsistent state (orphaned canvas, missing helpers) and produces a
//    permanently black terminal.
//
// The fix is the "stable wrapper" pattern: xterm renders into a plain DOM
// div that lives at module scope. React's TerminalTab just moves that
// wrapper into and out of its container via appendChild. The canvas and
// internal renderer never see their parent change — they just travel with
// the wrapper.

export interface TerminalEntry {
  term: Terminal;
  fitAddon: FitAddon;
  // Stable DOM root passed to term.open(). Never destroyed until the entry
  // is disposed; React only moves it in/out of containers.
  wrapper: HTMLDivElement;
  opened: boolean;
  // Keyboard shortcut handler bound (once per entry — see TerminalTab).
  keyHandlerBound: boolean;
  // PTY listener + onData persist for the entry's lifetime so terminal
  // output is never dropped while a tab is hidden.
  unlistenPty?: () => void;
  onDataDisposable?: IDisposable;
  // Setup phase guards (used by TerminalTab).
  spawnInitiated: boolean;
  setupComplete: boolean;
  // Last (rows, cols) we sent to the PTY. Used to dedupe ResizeObserver
  // bursts so we don't flood a freshly-spawned shell → claude chain
  // with SIGWINCH while it's still installing handlers.
  lastSentRows: number;
  lastSentCols: number;
}

const registry = new Map<string, TerminalEntry>();

/** The entry for a tab if its terminal exists, without creating one. */
export function peekTerminalEntry(id: string): TerminalEntry | undefined {
  return registry.get(id);
}

export function getOrCreateTerminalEntry(id: string): TerminalEntry {
  const existing = registry.get(id);
  if (existing) return existing;

  const wrapper = document.createElement('div');
  wrapper.style.width = '100%';
  wrapper.style.height = '100%';
  wrapper.style.position = 'relative';

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: '"Cascadia Code", "Fira Code", Consolas, monospace',
    fontSize: 13,
    lineHeight: 1.4,
    scrollback: 5000,
    // Required by the Unicode 11 width table below: `term.unicode` is gated
    // behind xterm's proposed-API check, and without this flag loading the
    // addon throws at runtime (tsc cannot see it — it is a runtime guard).
    allowProposedApi: true,
    // Ctrl + click on a link opens it in the browser (see terminalLinks.ts).
    linkHandler: terminalLinkHandler(() => registry.get(id)?.term, id),
    theme: {
      background: '#0f1016',
      foreground: '#d4d4d4',
      cursor: '#a78bfa',
      black: '#1e1e1e',
      brightBlack: '#666666',
    },
  });
  const { FitAddon } = require('@xterm/addon-fit') as typeof import('@xterm/addon-fit');
  const fitAddon: FitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.registerLinkProvider(urlLinkProvider(term, id));

  // Character widths must match Windows ConPTY's, or the screen corrupts.
  // xterm defaults to Unicode 6, where modern emoji (🟢 🔒 💰 …) are ONE cell;
  // ConPTY counts them as TWO. Each one then shifts xterm's grid a cell away
  // from ConPTY's model, and ConPTY's diff renderer — which skips cells it
  // believes already correct with cursor-forward (ESC[nC) — lands on stale
  // leftovers: "le back-office" rendered "lelback-office". Proven by replaying
  // a raw capture through headless xterm: 5/5 corrupted fragments without
  // this, 0/5 with it, and 0 width mismatches vs Windows across all 53
  // non-ASCII characters in that capture. Required lazily only for
  // consistency with the fit addon: unlike that one, this bundle's UMD
  // wrapper passes `this`, not `self`, so it is prerender-safe either way.
  const { Unicode11Addon } = require('@xterm/addon-unicode11') as typeof import('@xterm/addon-unicode11');
  term.loadAddon(new Unicode11Addon());
  // Unicode 11 still misses newer emoji and emoji clusters (⚠️, 👍🏽, 👨‍💻),
  // which brought the same shifted-text corruption back. On top of it go
  // the widths Windows' console really uses (windowsUnicode.ts, measured).
  // The addon's provider is captured by activating it against a stand-in,
  // so its width table is reused rather than copied.
  let v11: IUnicodeVersionProvider | undefined;
  new Unicode11Addon().activate({
    unicode: { register: (p: IUnicodeVersionProvider) => { v11 = p; } },
  } as unknown as Terminal);
  if (v11) {
    term.unicode.register(windowsUnicodeProvider(v11));
    term.unicode.activeVersion = 'windows';
  } else {
    term.unicode.activeVersion = '11';
  }

  // Programs can copy through the terminal with an OSC 52 escape sequence —
  // Claude Code does it for its own mouse selection (the "N characters
  // copied" message). xterm ignores OSC 52 unless this addon is loaded, so the
  // text never reached the clipboard and Ctrl+V pasted the old content.
  // Write-only on purpose: a read request gets an empty answer, so no program
  // can read the user's clipboard through the terminal. Required lazily: the
  // bundle's UMD wrapper references `self`, which doesn't exist during the
  // static-export prerender.
  const { ClipboardAddon } = require('@xterm/addon-clipboard') as typeof import('@xterm/addon-clipboard');
  // The shipped constructor is (base64, provider) — the provider is the SECOND
  // argument, whatever the 0.1.0 typings claim. Passed first, it was taken as the base64 decoder, decoding threw,
  // and the addon's default provider wrote an EMPTY string — every copy wiped
  // the clipboard. Our own decoder also skips the addon's strict round-trip
  // check, which rejects (→ empties) any payload not in canonical form.
  type Mod = typeof import('@xterm/addon-clipboard');
  const Addon = ClipboardAddon as unknown as new (
    base64: import('@xterm/addon-clipboard').IBase64,
    provider: { readText: () => string; writeText: (selection: string, text: string) => void | Promise<void> }
  ) => InstanceType<Mod['ClipboardAddon']>;
  term.loadAddon(
    new Addon(
      {
        encodeText: () => '',
        decodeText: (data: string) => {
          const bin = atob(data.replace(/\s+/g, ''));
          return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
        },
      },
      {
        readText: () => '',
        writeText: (_selection, text) =>
          text
            ? navigator.clipboard.writeText(text).catch((err) => console.error('OSC 52 copy failed:', err))
            : undefined,
      }
    )
  );

  const entry: TerminalEntry = {
    term,
    fitAddon,
    wrapper,
    opened: false,
    keyHandlerBound: false,
    spawnInitiated: false,
    setupComplete: false,
    lastSentRows: 0,
    lastSentCols: 0,
  };
  registry.set(id, entry);
  return entry;
}

export function disposeTerminalEntry(id: string): void {
  const entry = registry.get(id);
  if (!entry) return;
  // Order matters: stop receiving events before disposing the xterm,
  // otherwise a late event triggers a write on a disposed instance.
  try { entry.unlistenPty?.(); } catch (e) { console.error('[terminalRegistry] unlisten:', e); }
  try { entry.onDataDisposable?.dispose(); } catch (e) { console.error('[terminalRegistry] onData dispose:', e); }
  try { entry.term.dispose(); } catch (e) { console.error('[terminalRegistry] term dispose:', e); }
  try { entry.wrapper.parentElement?.removeChild(entry.wrapper); } catch (e) { console.error('[terminalRegistry] detach:', e); }
  registry.delete(id);
}
