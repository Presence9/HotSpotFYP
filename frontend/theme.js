/**
 * Theme manager.
 *
 * Handles a 3-state theme preference:
 *   - 'system' (default)  — follow the OS via prefers-color-scheme
 *   - 'light'             — explicit light
 *   - 'dark'              — explicit dark
 *
 * Responsibilities:
 *   - Apply the effective theme to <html data-theme> and
 *     <html style="color-scheme"> so form controls and scrollbars adapt.
 *   - Update <meta name="theme-color"> so the mobile browser chrome matches.
 *   - Persist the user's preference to localStorage.
 *   - Re-run when the OS preference changes while we're on 'system'.
 *   - Fire a `themechange` CustomEvent on `document` so map and chart
 *     modules can redraw without a page reload.
 *
 * Loaded as a CLASSIC script early in <head> so the theme is applied
 * before first paint (avoids a flash of the wrong theme).
 */

(function () {
  const STORAGE_KEY = 'hotspot-theme';
  const VALID = ['system', 'light', 'dark'];
  const META_LIGHT = '#2563eb';
  const META_DARK = '#0f172a';

  const listeners = new Set();
  let preference = loadPreference();
  let currentEffective = null;

  const mql = typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

  function loadPreference() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && VALID.includes(saved)) return saved;
    } catch (_) { /* localStorage may be disabled */ }
    return 'system';
  }

  function savePreference(value) {
    try { localStorage.setItem(STORAGE_KEY, value); }
    catch (_) { /* ignore */ }
  }

  /** Resolve the user's preference into either 'light' or 'dark'. */
  function effective(pref) {
    if (pref === 'light' || pref === 'dark') return pref;
    return (mql && mql.matches) ? 'dark' : 'light';
  }

  /**
   * Apply the currently resolved theme to the document.
   * Updates:
   *   * `<html data-theme>` — CSS variable selector hook.
   *   * `<html style="color-scheme">` — native form-control theming.
   *   * `<meta name="theme-color">` — mobile browser chrome.
   * Also fires a `themechange` event so modules that draw their own
   * canvases (the map, analytics charts) can redraw.
   */
  function apply() {
    const next = effective(preference);
    const prev = currentEffective;
    currentEffective = next;

    const root = document.documentElement;
    root.setAttribute('data-theme', next);
    root.style.colorScheme = next;

    let meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'dark' ? META_DARK : META_LIGHT);

    if (prev !== next) {
      const detail = { theme: next, preference };
      document.dispatchEvent(new CustomEvent('themechange', { detail }));
      listeners.forEach(cb => {
        try { cb(detail); } catch (err) { console.warn('theme listener error:', err); }
      });
    }
  }

  /** Persist a new preference and re-apply. Silently ignores invalid
   *  values so callers can safely forward any user-selected option. */
  function setPreference(value) {
    if (!VALID.includes(value)) return;
    preference = value;
    savePreference(value);
    apply();
  }

  /**
   * Advance to the next preference in the cycle
   *  `system → light → dark → system`.
   * Exposed so UI buttons (the theme toggle in the nav) can stay dumb.
   * @returns {'system'|'light'|'dark'} the new preference value.
   */
  function toggle() {
    // Cycle: system -> light -> dark -> system
    const order = ['system', 'light', 'dark'];
    const idx = order.indexOf(preference);
    const next = order[(idx + 1) % order.length];
    setPreference(next);
    return next;
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  // Re-apply whenever the OS flips and we're in 'system' mode.
  if (mql) {
    const handler = () => { if (preference === 'system') apply(); };
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', handler);
    else if (typeof mql.addListener === 'function') mql.addListener(handler); // older Safari
  }

  // Expose
  window.themeManager = {
    get preference() { return preference; },
    get effective() { return currentEffective; },
    set: setPreference,
    toggle,
    onChange
  };

  // Initial apply — runs synchronously so <html data-theme> is set before
  // first paint (this file is loaded with a blocking <script> in <head>).
  apply();
})();
