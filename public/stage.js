// Projector view: the last few sentences in large type, centred, plus the sentence being spoken.
// Used by the main page (Projector button) and by the caption-only window (/?display).
import { nextTheme, setTheme } from './theme.js';
const PREFS_KEY = 'stage';
const DEFAULTS = { size: 4.5, lines: 3 }; // size in % of the screen width
export const SIZE = { min: 2.5, max: 10, step: 0.5 };
const IDLE_MS = 2500;
/** The saved size and lines; a `theme` saved by earlier versions (their own caption colours) is left out: the theme decides now (#77). */
export function loadPrefs() {
    try {
        const { size, lines } = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(PREFS_KEY)) }; // nothing saved: null, which parses to null and spreads to nothing
        return { size, lines };
    }
    catch {
        return { ...DEFAULTS };
    }
}
export function savePrefs(prefs) {
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); // other windows pick this up via the storage event
    }
    catch {
        // private mode: prefs last until the page closes
    }
}
export function createStage(root, hooks = {}) {
    const linesEl = root.querySelector('.stage-lines');
    const frame = root.querySelector('.stage-frame');
    const hint = root.querySelector('.stage-hint');
    const hintText = hint.querySelector('.stage-hint-text'); // after the logo, which the SENS themes show
    const toolbar = root.querySelector('.stage-toolbar');
    const button = (action) => toolbar.querySelector(`[data-action="${action}"]`);
    let prefs = loadPrefs();
    let snap = { finals: [], partials: [], recording: false, speaking: false };
    let idleTimer = null;
    let leavingFullscreen = false;
    button('toggle').hidden = !hooks.onToggle;
    button('settings').hidden = !hooks.onSettings;
    button('close').hidden = !hooks.onClose;
    function applyPrefs() {
        root.style.setProperty('--stage-size', `${prefs.size}vw`);
        button('lines').textContent = `${prefs.lines} ${prefs.lines === 1 ? 'line' : 'lines'}`;
        render();
    }
    function setPrefs(patch) {
        prefs = { ...prefs, ...patch };
        savePrefs(prefs);
        applyPrefs();
    }
    function render() {
        const finals = snap.finals.slice(-prefs.lines);
        const rows = finals.map((l, i) => ({ ...l, kind: i === finals.length - 1 ? 'latest' : 'older' }));
        // Live sentences go underneath (one per mic when people talk at once); an empty row keeps the block from
        // jumping when someone starts talking.
        if (snap.partials.length)
            rows.push(...snap.partials.map((p) => ({ ...p, kind: 'partial' })));
        else
            rows.push({ key: 'next', text: '', kind: 'placeholder' });
        // Reuse elements by key so a live sentence turns final in place instead of being redrawn.
        const existing = new Map([...linesEl.children].map((el) => [el.dataset.key, el]));
        const wanted = new Set(rows.map((r) => String(r.key)));
        for (const [key, el] of existing)
            if (!wanted.has(key))
                el.remove();
        rows.forEach((row, i) => {
            let el = existing.get(String(row.key));
            if (!el) {
                el = document.createElement('p');
                el.dataset.key = String(row.key);
            }
            el.className = `stage-line ${row.kind}`;
            if (row.mic === null || row.mic === undefined)
                delete el.dataset.mic;
            else
                el.dataset.mic = String(row.mic + 1); // with several mics, each speaker's text has the mic's colour
            if (row.who)
                el.dataset.who = row.who; // the speaker's name before the sentence (style.css)
            else
                delete el.dataset.who;
            if (el.textContent !== row.text)
                el.textContent = row.text;
            el.setAttribute('aria-hidden', String(row.kind === 'partial' || row.kind === 'placeholder'));
            if (linesEl.children[i] !== el)
                linesEl.insertBefore(el, linesEl.children[i] ?? null);
        });
        // offsetHeight ignores the slide-in animation's transform, so a new line doesn't count as overflow.
        frame.classList.toggle('overflowing', linesEl.offsetHeight > frame.clientHeight + 1);
        const empty = !finals.length && !snap.partials.length;
        hint.hidden = !empty;
        hintText.textContent = snap.waiting
            ? 'Waiting for the transcriber window…'
            : !snap.recording ? 'Microphone is off' : 'Listening…';
        root.dataset.state = !snap.recording ? 'off' : snap.speaking ? 'speech' : 'listening';
        if (hooks.onToggle)
            button('toggle').textContent = snap.recording ? 'Stop' : 'Start';
    }
    // Controls and cursor fade out so the audience only sees text; any movement brings them back.
    function wake() {
        root.classList.remove('idle');
        clearTimeout(idleTimer ?? undefined);
        idleTimer = setTimeout(() => {
            if (!toolbar.matches(':hover, :focus-within'))
                root.classList.add('idle');
        }, IDLE_MS);
    }
    async function toggleFullscreen() {
        try {
            if (document.fullscreenElement) {
                leavingFullscreen = true;
                await document.exitFullscreen();
            }
            else {
                // The whole page goes full screen (not just this view) so the Settings panel can open on top of it.
                await document.documentElement.requestFullscreen();
            }
        }
        catch {
            // not allowed (e.g. no user gesture); the view still fills the window
        }
    }
    function onKey(e) {
        if (root.hidden || e.target?.closest?.('input, select, textarea, .drawer'))
            return;
        const keys = {
            '+': () => setPrefs({ size: Math.min(SIZE.max, prefs.size + SIZE.step) }),
            '=': () => setPrefs({ size: Math.min(SIZE.max, prefs.size + SIZE.step) }),
            '-': () => setPrefs({ size: Math.max(SIZE.min, prefs.size - SIZE.step) }),
            f: toggleFullscreen,
            l: () => setPrefs({ lines: (prefs.lines % 5) + 1 }),
            t: () => setTheme(nextTheme()),
            Escape: () => hooks.onClose?.(),
        };
        const action = keys[e.key];
        if (!action)
            return;
        e.preventDefault();
        action();
        wake();
    }
    /**
     * The page under the projector takes no keys while it is open. Tab used to go to its buttons, which nobody saw, and
     * from one of its menus Esc no longer closed the projector (found by the tester, 2026-12-24).
     */
    let opener = null; // what had the focus before, which gets it back
    function cover(on) {
        if (on)
            opener = document.activeElement;
        for (const el of document.querySelectorAll('body > header, body > main'))
            el.inert = on;
        if (!on && opener !== document.body)
            opener?.focus({ preventScroll: true });
    }
    toolbar.addEventListener('click', (e) => {
        const action = e.target.closest('button')?.dataset.action;
        if (action === 'toggle')
            hooks.onToggle?.(); // a button without its hook is hidden (above)
        else if (action === 'smaller')
            setPrefs({ size: Math.max(SIZE.min, prefs.size - SIZE.step) });
        else if (action === 'bigger')
            setPrefs({ size: Math.min(SIZE.max, prefs.size + SIZE.step) });
        else if (action === 'lines')
            setPrefs({ lines: (prefs.lines % 5) + 1 });
        else if (action === 'settings')
            hooks.onSettings?.();
        else if (action === 'fullscreen')
            toggleFullscreen();
        else if (action === 'close')
            hooks.onClose?.();
    });
    root.addEventListener('dblclick', (e) => !e.target.closest('.stage-toolbar') && toggleFullscreen());
    root.addEventListener('pointermove', wake);
    root.addEventListener('focusin', wake); // Tab reached the toolbar
    document.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', () => {
        const full = Boolean(document.fullscreenElement);
        button('fullscreen').textContent = full ? 'Exit full screen' : 'Full screen';
        // Esc in full screen leaves the projector view entirely; the button only leaves full screen.
        if (!full && !leavingFullscreen && !root.hidden)
            hooks.onClose?.();
        leavingFullscreen = false;
        render();
    });
    window.addEventListener('storage', (e) => {
        if (e.key === PREFS_KEY) {
            prefs = loadPrefs();
            applyPrefs();
        }
    });
    window.addEventListener('resize', render);
    applyPrefs();
    return {
        get open() {
            return !root.hidden;
        },
        show({ fullscreen = true } = {}) {
            if (root.hidden)
                cover(true);
            root.hidden = false;
            render();
            wake();
            if (fullscreen)
                toggleFullscreen();
        },
        hide() {
            if (document.fullscreenElement) {
                leavingFullscreen = true;
                document.exitFullscreen().catch(() => { });
            }
            if (!root.hidden)
                cover(false);
            root.hidden = true;
        },
        update(next) {
            snap = next;
            if (!root.hidden)
                render();
        },
        get prefs() {
            return prefs;
        },
        setPrefs,
    };
}
