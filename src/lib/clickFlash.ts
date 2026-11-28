// Briefly highlights the clicked element (see `.click-flash` in globals.css),
// so a shortcut that opens something in another window still shows the click
// registered. Restarts cleanly on rapid repeat clicks.
export function flashClick(el: HTMLElement) {
  el.classList.remove('click-flash');
  void el.offsetWidth; // force reflow so the animation replays
  el.classList.add('click-flash');
  el.addEventListener('animationend', () => el.classList.remove('click-flash'), { once: true });
}
