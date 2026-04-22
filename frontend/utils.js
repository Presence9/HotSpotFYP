/**
 * Utility Functions
 * =================
 *
 * Small, framework-free helpers that are shared by every other module.
 * Everything exported here ends up on `window.utils` so ES-module files
 * (which have their own scope) can still reach it.
 *
 * Guiding principles:
 *   * No external dependencies — these helpers work even if the
 *     network is down.
 *   * Defensive: every function tolerates `null`/`undefined` inputs so
 *     callers don't need to guard each call-site.
 *   * UI helpers (`showToast`, `showLoading`, `showReloadPrompt`) share
 *     the same look & feel via CSS classes defined in `style.css`.
 */

// ========== Toast Notification System ==========

/** Lazily create the `<div id="toast-container">` that every toast is
 *  appended to. Idempotent — safe to call from anywhere. */
function createToastContainer() {
  if (!document.getElementById('toast-container')) {
    const container = document.createElement('div');
    container.id = 'toast-container';
    document.body.appendChild(container);
  }
}

/**
 * Show a non-blocking toast message in the top-right corner.
 *
 * @param {'success'|'error'|'warning'|'info'} type - Style / icon.
 * @param {string} title - Short heading (NOT escaped — pass trusted strings).
 * @param {string} message - Body text (escaped before insertion).
 * @param {number} [duration=5000] - Auto-dismiss delay in ms.
 */
function showToast(type, title, message, duration = 5000) {
  createToastContainer();
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  
  const icons = {
    success: '✓',
    error: '✕',
    warning: '⚠',
    info: 'ℹ'
  };

  toast.innerHTML = `
    <div class="toast-content">
      <div class="toast-title">${icons[type] || ''} ${title}</div>
      <div class="toast-message">${escapeHtml(message)}</div>
    </div>
    <button class="toast-close" onclick="this.parentElement.remove()">×</button>
  `;
  
  container.appendChild(toast);
  
  // Auto-remove after duration
  setTimeout(() => {
    if (toast.parentElement) {
      toast.style.animation = 'slideIn 0.3s ease-out reverse';
      setTimeout(() => toast.remove(), 300);
    }
  }, duration);
}

// ========== Reload Prompt ==========
/**
 * Centred modal that asks the user whether they'd like to reload the page.
 * Used as an escape hatch after sign-in cancellations or other flows
 * that may leave lingering state. Auto-dismisses on Reload or Dismiss.
 *
 * @param {object} opts
 * @param {string} [opts.title]   Heading text.
 * @param {string} [opts.message] Body copy.
 * @param {string} [opts.reloadLabel]   Label on the primary button.
 * @param {string} [opts.dismissLabel]  Label on the secondary button.
 */
function showReloadPrompt(opts = {}) {
  // Only one at a time — if we're already showing the prompt, bail.
  if (document.getElementById('reload-prompt-overlay')) return;

  const title = opts.title || 'Something look off?';
  const message = opts.message || 'If the page seems stuck, reloading usually sorts it out.';
  const reloadLabel = opts.reloadLabel || 'Reload page';
  const dismissLabel = opts.dismissLabel || 'Dismiss';

  const overlay = document.createElement('div');
  overlay.id = 'reload-prompt-overlay';
  overlay.className = 'modal-overlay reload-prompt-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'reload-prompt-title');

  overlay.innerHTML = `
    <div class="modal-card reload-prompt-card">
      <h3 id="reload-prompt-title">${escapeHtml(title)}</h3>
      <p>${escapeHtml(message)}</p>
      <div class="reload-prompt-actions">
        <button type="button" class="secondary" data-reload-prompt-dismiss>${escapeHtml(dismissLabel)}</button>
        <button type="button" class="primary" data-reload-prompt-reload>${escapeHtml(reloadLabel)}</button>
      </div>
    </div>
  `;

  const close = () => {
    if (overlay.parentElement) overlay.parentElement.removeChild(overlay);
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  overlay.querySelector('[data-reload-prompt-dismiss]').addEventListener('click', close);
  overlay.querySelector('[data-reload-prompt-reload]').addEventListener('click', () => {
    window.location.reload();
  });

  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);

  // Focus the primary button so keyboard users can Enter to reload.
  const reloadBtn = overlay.querySelector('[data-reload-prompt-reload]');
  if (reloadBtn) setTimeout(() => reloadBtn.focus(), 30);
}

// ========== Loading States ==========

/**
 * Show a full-viewport spinner while an async task is running.
 * Safe to call repeatedly — the second call is a no-op until
 * `hideLoading` runs.
 */
function showLoading(message = 'Loading...') {
  if (document.getElementById('loading-overlay')) return;
  
  const overlay = document.createElement('div');
  overlay.id = 'loading-overlay';
  overlay.className = 'loading-overlay';
  overlay.innerHTML = `
    <div class="loading-content">
      <div class="loader"></div>
      <div>${escapeHtml(message)}</div>
    </div>
  `;
  document.body.appendChild(overlay);
}

/** Remove the spinner shown by `showLoading`. */
function hideLoading() {
  const overlay = document.getElementById('loading-overlay');
  if (overlay) overlay.remove();
}

// ========== Error Handling ==========

/**
 * Run an async operation with automatic retry + toast-based error
 * reporting. Uses exponential backoff (1s, 2s, 4s, ...) between
 * attempts so we don't hammer the service during an outage.
 *
 * @template T
 * @param {() => Promise<T>} operation - The async work to run.
 * @param {string} [errorMessage] - Prefix used in the console log /
 *   toast when every retry has failed.
 * @param {number} [retries=3] - Total attempts (not additional retries).
 * @returns {Promise<T>} The resolved value from `operation`.
 * @throws  Re-throws the final error after the last attempt fails.
 */
async function handleAsyncOperation(operation, errorMessage = 'An error occurred', retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const isLastAttempt = attempt === retries - 1;
      
      if (isLastAttempt) {
        console.error(errorMessage, error);
        showToast('error', 'Error', `${errorMessage}: ${error.message || 'Unknown error'}`);
        throw error;
      }
      
      // Wait before retry (exponential backoff)
      await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 1000));
    }
  }
}

// ========== Security: Input Sanitization ==========

/**
 * Escape HTML metacharacters in `text` so user-supplied strings can be
 * safely interpolated into `innerHTML` templates.
 *
 * Uses the DOM's own text-node → HTML conversion which handles every
 * edge case (named entities, unicode, etc.) for free — much safer than
 * a hand-written regex replacer.
 */
function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

// ========== Time Utilities ==========

/**
 * Convert a JS `Date` into a short "time ago" string.
 * e.g. `new Date(Date.now() - 2*60*60*1000)` → `"2 hours ago"`.
 * Returns `"just now"` for non-Date inputs so calling code never has
 * to worry about `null`/`undefined` timestamps from Firestore.
 */
function timeSince(date) {
  if (!date || !(date instanceof Date)) return 'just now';
  
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  
  if (seconds < 60) return 'just now';
  
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' minute' + (minutes !== 1 ? 's' : '') + ' ago';
  
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' hour' + (hours !== 1 ? 's' : '') + ' ago';
  
  const days = Math.floor(hours / 24);
  if (days < 7) return days + ' day' + (days !== 1 ? 's' : '') + ' ago';
  
  const weeks = Math.floor(days / 7);
  return weeks + ' week' + (weeks !== 1 ? 's' : '') + ' ago';
}

// ========== Debounce ==========

/**
 * Return a debounced wrapper around `func` that only fires `wait` ms
 * after the last call. Used e.g. in `map.js` to coalesce rapid-fire
 * search-input events into a single query.
 *
 * @param {Function} func - The function to debounce.
 * @param {number} wait - Idle delay in milliseconds.
 * @returns {Function} Debounced function that preserves arguments.
 */
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

// ========== Account Role Helpers ==========
// Thin wrappers around window.currentUserData (populated by script.js after
// sign-in). Centralising these makes it easy for the rest of the code to
// branch on role without reaching into globals directly.

/** Return `'consumer'`, `'business'` or `null` (signed out / not loaded). */
function currentAccountType() {
  const u = typeof window !== 'undefined' ? window.currentUserData : null;
  return (u && u.account_type) || null;
}

/** True if the signed-in user picked "business" during onboarding. */
function isBusinessAccount() {
  return currentAccountType() === 'business';
}

// ========== Default Avatar (inline SVG, no network) ==========

/**
 * Generate a monogram avatar as a data-URI SVG.
 *
 * Why inline SVG?
 *   Public placeholder services (via.placeholder.com, ui-avatars.com …)
 *   have gone offline in the past and broke every avatar on the site.
 *   Generating the SVG locally means avatars keep rendering even with
 *   no network at all.
 *
 * The hue is derived from the label's character codes so a given name
 * always gets the same colour — no "flashing" when the component
 * rerenders.
 *
 * @param {number} size - Width & height in px.
 * @param {string} label - Source for the initial letter and colour hash.
 * @returns {string} A `data:image/svg+xml;utf8,...` URL.
 */
function defaultAvatar(size = 40, label = '') {
  const s = Number(size) || 40;
  const letter = (typeof label === 'string' && label.trim())
    ? label.trim().charAt(0).toUpperCase()
    : '?';

  // Deterministic hue from the label so the same user always gets the same color
  let hash = 0;
  for (let i = 0; i < label.length; i++) {
    hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  }
  const hue = hash % 360;
  const bg = `hsl(${hue}, 60%, 55%)`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">` +
      `<rect width="100%" height="100%" rx="${s / 2}" ry="${s / 2}" fill="${bg}"/>` +
      `<text x="50%" y="50%" dy=".35em" text-anchor="middle" ` +
      `font-family="-apple-system,Segoe UI,Roboto,sans-serif" ` +
      `font-size="${Math.round(s * 0.5)}" font-weight="600" fill="#ffffff">` +
      `${letter === '<' || letter === '&' ? '?' : letter}` +
      `</text>` +
    `</svg>`;

  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

// Export for use in modules
if (typeof window !== 'undefined') {
  window.utils = {
    showToast,
    showLoading,
    hideLoading,
    showReloadPrompt,
    createToastContainer,
    handleAsyncOperation,
    escapeHtml,
    timeSince,
    debounce,
    defaultAvatar,
    isBusinessAccount
  };
}

