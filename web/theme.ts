// The theme (#77): Simple dark, Simple light, SENS dark or SENS light, one for the whole app: the page, the projector
// view and the caption window. It is <html data-theme>; style.css does the rest. An inline script in index.html sets it
// before the first paint (the same rule as currentTheme() below); this module keeps it up to date and wires every
// switch: the swatches in the header and the projector toolbar, the tiles in Settings, and T in the projector.
import type { ThemeId } from '../types/page.ts';

export const THEMES: Record<ThemeId, string> = {
  'simple-dark': 'Simple dark',
  'simple-light': 'Simple light',
  'sens-dark': 'SENS dark',
  'sens-light': 'SENS light',
};

/** localStorage key, a JSON string. Other windows of the page (the caption window) follow it via the storage event. */
const KEY = 'theme';
const IDS = Object.keys(THEMES) as ThemeId[];
const systemLight = matchMedia('(prefers-color-scheme: light)');

export const isTheme = (value: unknown): value is ThemeId => IDS.includes(value as ThemeId);

/** The theme chosen in this browser; null before anyone chose one. */
export function storedTheme(): ThemeId | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) as string); // nothing saved: null, which parses to null
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The theme chosen in this page: stored, picked here, or picked in another window (the storage event). Kept here as well
 * as in localStorage, so a choice the browser cannot save (storage blocked or full) still lasts until the page closes.
 */
let chosen: ThemeId | null = storedTheme();

/** The chosen theme; until one is chosen, Simple dark or Simple light as the system's appearance is. */
export const currentTheme = (): ThemeId => chosen ?? (systemLight.matches ? 'simple-light' : 'simple-dark');

/** The theme after this one, in the order of THEMES, then back to the first (T in the projector). */
export const nextTheme = (from: ThemeId = currentTheme()): ThemeId => IDS[(IDS.indexOf(from) + 1) % IDS.length];

export function setTheme(id: ThemeId) {
  chosen = id;
  try {
    localStorage.setItem(KEY, JSON.stringify(id)); // other windows pick this up via the storage event
  } catch {
    // private mode: the theme lasts until the page closes
  }
  apply(id);
}

/** Show a theme: on <html>, on every switch, and in the theme colour the desktop app paints its window with. */
function apply(id: ThemeId) {
  document.documentElement.dataset.theme = id;
  for (const el of document.querySelectorAll<HTMLElement>('[data-set-theme]')) {
    const on = el.dataset.setTheme === id;
    el.setAttribute('aria-checked', String(on));
    el.tabIndex = on ? 0 : -1; // one stop per group for Tab; the arrow keys move within it
  }
  // The caption window is all projector; the main window is the page. desktop/main.ts paints the window with it, so a
  // resize shows no stripe of another colour.
  const ground = getComputedStyle(document.documentElement).getPropertyValue(document.body.classList.contains('display-only') ? '--stage-bg' : '--bg').trim();
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = ground;
}

/** Arrow keys move the choice within a group of swatches or tiles, as in any group of radio buttons. */
function onKey(e: KeyboardEvent) {
  const here = (e.target as Element | null)?.closest?.<HTMLElement>('[data-set-theme]');
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!here || !step) return;
  const group = [...(here.closest('[role="radiogroup"]') ?? document).querySelectorAll<HTMLElement>('[data-set-theme]')];
  const next = group[(group.indexOf(here) + step + group.length) % group.length];
  e.preventDefault();
  setTheme(next.dataset.setTheme as ThemeId); // every switch carries one of THEMES
  next.focus();
}

/** Show the current theme and follow it: clicks on any switch, other windows, the system while none is chosen. */
export function initTheme() {
  apply(currentTheme());
  document.addEventListener('click', (e) => {
    const sw = (e.target as Element).closest<HTMLElement>('[data-set-theme]');
    if (sw) setTheme(sw.dataset.setTheme as ThemeId);
  });
  document.addEventListener('keydown', onKey);
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY && e.key !== null) return; // null: storage cleared
    chosen = storedTheme();
    apply(currentTheme());
  });
  systemLight.addEventListener('change', () => !chosen && apply(currentTheme()));
}
