import { invoke } from '@tauri-apps/api/core';

/**
 * Ctrl+V of a screenshot in a to-do field. A text field only takes text, so a
 * copied image used to do nothing: it is saved to Documents\Equilibrium
 * captures\ and a link to it is typed at the caret instead. Text on the
 * clipboard always wins (Excel also puts a picture of copied cells there).
 */
export async function pasteImageAsLink(e: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
  if (e.clipboardData.getData('text/plain')) return;
  const image = Array.from(e.clipboardData.items).find((i) => i.type.startsWith('image/'));
  const file = image?.getAsFile();
  if (!image || !file) return;
  e.preventDefault();
  const el = e.currentTarget;
  try {
    const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
    const ext = image.type.split('/')[1] || 'png';
    const url = await invoke<string>('save_todo_image', { bytes, ext });
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    const space = before && !/\s$/.test(before) ? ' ' : '';
    el.focus();
    // Goes through the field's own input event, so React state follows.
    document.execCommand('insertText', false, `${space}${url} `);
  } catch (err) {
    console.error('[todo] image paste failed:', err);
  }
}
