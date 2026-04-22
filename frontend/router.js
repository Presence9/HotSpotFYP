/**
 * Simple Client-Side Router
 * =========================
 *
 * A tiny SPA router built from scratch rather than pulling in
 * something like `page.js`. Doing it by hand was part of the FYP
 * learning goals and also keeps the dependency footprint to zero.
 *
 * Features
 *   * Parameterised routes:   `/venue/:id`
 *   * HTML5 history API (real URLs — `/profile`, not `/#profile`).
 *   * `popstate` support for the browser back/forward buttons.
 *   * A 404 fall-through handler.
 *
 * What it doesn't do
 *   * No lazy-loading of route bundles (everything is pre-included).
 *   * No built-in authentication guard — route handlers check
 *     `auth.currentUser` themselves (see script.js).
 *
 * Public surface is exposed via `window.router` so that ES modules
 * (which can't share a top-level binding with classic scripts) can
 * still navigate.
 */

/**
 * Trim the trailing slash and any query/fragment so `/help/`,
 * `/help?x=1`, `/help#top` all resolve to the same registered route.
 */
function normalizeRoutePath(path) {
  if (!path || path === '/') return '/';
  let p = String(path).split('?')[0].split('#')[0];
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p || '/';
}

class Router {
  constructor() {
    /** @type {Object<string, (params:object)=>void>} pattern → handler */
    this.routes = {};
    /** @type {string|null} Most recently navigated-to path. */
    this.currentRoute = null;
    /** @type {Function|null} Optional 404 handler. */
    this.notFoundHandler = null;
  }

  /**
   * Register a route pattern.
   *
   * @param {string} path - Path pattern, supports `:param` segments
   *   (e.g. `/venue/:id`). Exact strings match literally.
   * @param {(params: Object<string, string>) => void} handler
   *   Called when the current URL matches. Receives a params object
   *   populated with the `:param` captures.
   */
  on(path, handler) {
    this.routes[path] = handler;
  }

  /**
   * Register the fallback handler invoked when `navigate(path)` doesn't
   * match any registered pattern. Used to render the 404 page.
   */
  notFound(handler) {
    this.notFoundHandler = handler;
  }

  /**
   * Navigate to `path`, updating both the browser URL and the visible
   * page. Internally drives `matchRoute` and the handler lookup.
   *
   * @param {string} path
   * @param {boolean} [replace=false] - When true, uses
   *   `history.replaceState` instead of `pushState` — used during the
   *   initial page load and browser back/forward so we don't fill the
   *   history with duplicate entries.
   */
  navigate(path, replace = false) {
    path = normalizeRoutePath(path);

    const route = this.matchRoute(path);
    if (route) {
      this.currentRoute = path;
      if (replace) {
        window.history.replaceState({ path }, '', path);
      } else {
        window.history.pushState({ path }, '', path);
      }
      route.handler(route.params);
      this.updateActiveNav();
    } else if (this.notFoundHandler) {
      this.notFoundHandler(path);
    }
  }

  /**
   * Resolve a concrete path against the registered patterns.
   *
   * Returns `{ handler, params }` for the first matching pattern, or
   * `null` if nothing matches. A segment prefixed with `:` captures
   * the corresponding path segment into `params[name]`.
   */
  matchRoute(path) {
    path = normalizeRoutePath(path);
    for (const pattern in this.routes) {
      const params = {};
      const patternParts = pattern.split('/');
      const pathParts = path.split('/');

      if (patternParts.length !== pathParts.length) continue;

      let match = true;
      for (let i = 0; i < patternParts.length; i++) {
        if (patternParts[i].startsWith(':')) {
          // Parameter
          const paramName = patternParts[i].substring(1);
          params[paramName] = pathParts[i];
        } else if (patternParts[i] !== pathParts[i]) {
          match = false;
          break;
        }
      }

      if (match) {
        return { handler: this.routes[pattern], params };
      }
    }
    return null;
  }

  /**
   * Wire the router into the browser.
   * Must be called once, after every route has been registered via
   * `on()`. Handles the initial page load and subsequent
   * back/forward navigation.
   */
  init() {
    // Handle browser back/forward
    window.addEventListener('popstate', (e) => {
      const path = e.state?.path || window.location.pathname;
      this.navigate(path, true);
    });

    // Handle initial load (normalize /index.html so the home route matches)
    let initialPath = window.location.pathname || '/';
    if (initialPath === '/index.html' || initialPath.endsWith('/index.html')) {
      initialPath = '/';
    }
    initialPath = normalizeRoutePath(initialPath);
    this.navigate(initialPath, true);

    // SPA link clicks: handled in script.js (bootstrapApp) so the listener is
    // registered after routes exist and together with the Get Started button.
  }

  /**
   * Toggle the `.active` class on nav links that match the current
   * route, so the menu highlights the current page. Called after every
   * successful navigation.
   */
  updateActiveNav() {
    const cur = this.currentRoute;
    const navLinks = document.querySelectorAll('a[data-route]');
    navLinks.forEach(link => {
      const href = link.getAttribute('href');
      if (href === cur || (cur && href && cur.startsWith(href + '/'))) {
        link.classList.add('active');
      } else {
        link.classList.remove('active');
      }
    });
  }

  /**
   * Return the most recently navigated-to path, or `null` before the
   * first `navigate()` call has completed. Used by script.js to decide
   * whether to auto-redirect users to `/dashboard` after sign-in.
   */
  getCurrentRoute() {
    return this.currentRoute;
  }
}

// Export router instance (on window so ES modules in script.js can access it)
const router = new Router();
window.router = router;
