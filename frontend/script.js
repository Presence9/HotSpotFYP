/**
 * HotSpot — Top-level SPA bootstrap
 * =================================
 *
 * This is the first module loaded by `index.html`. Its responsibilities are:
 *
 *   1. Initialise Firebase (Auth + Firestore) with a cross-tab
 *      persistent cache so the app still works after a short network
 *      blip. If Firebase fails to start we *continue* anyway so the
 *      static pages (Home, Help, 404) still render — the auth-gated
 *      routes simply prompt the user to sign in.
 *
 *   2. Expose the Firestore primitives we actually use on
 *      `window.firestoreFunctions` so modules loaded via plain
 *      `<script>` tags (which have their own scope) can call them
 *      without re-importing from the CDN.
 *
 *   3. Track auth state. `onAuthStateChanged` is the single source of
 *      truth for "is someone signed in?" — every role-dependent UI
 *      toggle funnels through `syncRoleSpecificNav()`.
 *
 *   4. Register every SPA route with the little custom `Router`
 *      defined in `router.js`.
 *
 *   5. Hook global event delegates (click capture for in-app links,
 *      sign-in CTA, nav toggles, etc.).
 */
// Frontend logic (modular firebase v11)
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { getFirestore, initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache, CACHE_SIZE_UNLIMITED, collection, doc, getDoc, setDoc, addDoc, deleteDoc, query, where, orderBy, limit, onSnapshot, getDocs, updateDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
// Firebase may fail (network, ad blocker, bad config). Router/Help must still work.
let app = null;
let auth = null;
let db = null;
let provider = null;

try {
  const firebaseConfig = typeof window.CONFIG !== 'undefined' && window.CONFIG.firebase ? window.CONFIG.firebase : {
    apiKey: "YOUR_FIREBASE_API_KEY",
    authDomain: "YOUR_FIREBASE_PROJECT_ID.firebaseapp.com",
    projectId: "YOUR_FIREBASE_PROJECT_ID",
    storageBucket: "YOUR_FIREBASE_PROJECT_ID.appspot.com",
    messagingSenderId: "YOUR_SENDER_ID",
    appId: "YOUR_APP_ID"
  };

  app = initializeApp(firebaseConfig);
  auth = getAuth(app);

  // Configure Firestore with the modern localCache setting (replaces the
  // deprecated enableIndexedDbPersistence). If offline mode is enabled we use
  // a persistent IndexedDB cache that is safe across multiple tabs;
  // otherwise we use an in-memory cache.
  const offlineEnabled = !!(
    typeof window.CONFIG !== 'undefined' &&
    window.CONFIG.app &&
    window.CONFIG.app.features &&
    window.CONFIG.app.features.enableOfflineMode
  );
  try {
    db = initializeFirestore(app, {
      localCache: offlineEnabled
        ? persistentLocalCache({
            tabManager: persistentMultipleTabManager(),
            cacheSizeBytes: CACHE_SIZE_UNLIMITED
          })
        : memoryLocalCache()
    });
  } catch (cacheErr) {
    // initializeFirestore throws if already called. Fall back to getFirestore
    // so hot-reloads / duplicate init attempts don't break the app.
    console.warn('Firestore cache init skipped, falling back:', cacheErr);
    db = getFirestore(app);
  }

  provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });

  window.firestoreFunctions = {
    collection,
    doc,
    getDoc,
    setDoc,
    addDoc,
    deleteDoc,
    query,
    where,
    orderBy,
    limit,
    onSnapshot,
    getDocs,
    updateDoc,
    serverTimestamp
  };

  window.auth = auth;
  if (typeof window.api !== 'undefined' && window.api.init) {
    window.api.init(db);
  }
} catch (err) {
  console.error('[HotSpot] Firebase did not initialize. Sign-in and Firestore will not work until this is fixed.', err);
  window.auth = null;
}

// DOM Elements
// Note: there is no dedicated "Sign in with Google" button in the header
// anymore. The home page's "Get Started" CTA (#home-login-btn) is handled
// via the capture-phase click delegate in onSpaClickCapture().
const logoutBtn = document.getElementById('logout-btn');
const mobileLogoutBtn = document.getElementById('mobile-logout-btn');
const mainNav = document.getElementById('main-nav');
const mobileMenuToggle = document.getElementById('mobile-menu-toggle');
const mobileNav = document.getElementById('mobile-nav');

// Use utility functions from utils.js
const showToast = window.utils?.showToast || ((type, title, msg) => console.log(`${type}: ${title} - ${msg}`));
const showLoading = window.utils?.showLoading || (() => {});
const hideLoading = window.utils?.hideLoading || (() => {});
const handleAsyncOperation = window.utils?.handleAsyncOperation || (async (op) => await op());
const getUserData = window.api?.getUserData || (async () => ({}));

/** True when the browser URL is the marketing home (not /help, /dashboard, etc.). */
function isBrowserPathHome() {
  let p = window.location.pathname || '/';
  if (p === '/index.html' || p.endsWith('/index.html')) return true;
  return p === '/' || p === '';
}

/**
 * After sign-in, go to the map if we're on the home page. Handles router race:
 * onAuthStateChanged often fires before router.init() sets currentRoute (still null).
 */
function shouldAutoNavigateToDashboardAfterSignIn() {
  if (!isBrowserPathHome()) return false;
  const route = window.router && typeof window.router.getCurrentRoute === 'function'
    ? window.router.getCurrentRoute()
    : null;
  return route === '/' || route === null || route === undefined;
}

/** Google sign-in: popup first; if blocked, full-page redirect (works on strict browsers).
 *
 * We deliberately do NOT show a toast or loading overlay before the popup
 * opens — the Google popup is its own confirmation UI, and pre-popup
 * toasts would linger after the user cancels, making it look like we're
 * "still signing you in" when we're not.
 */
async function runGoogleSignIn() {
  if (!auth || !provider) {
    showToast('error', 'Sign-in unavailable', 'Firebase did not load. Disable ad blockers for this site, check your network, and see the console for errors.');
    return;
  }
  try {
    await signInWithPopup(auth, provider);
    // Show the loading overlay only after a successful sign-in so the
    // user has feedback while we fetch their profile / do onboarding.
    showLoading('Finishing sign-in…');
    showToast('success', 'Signed in', 'Welcome!');
  } catch (err) {
    const code = err && err.code;
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      showToast('warning', 'Popup blocked', 'Using a full-page sign-in instead…');
      await signInWithRedirect(auth, provider);
      return;
    }
    // User closing the popup or triggering a second popup is a benign
    // cancel. We don't toast — but we do offer a reload-page escape
    // hatch in case any prior state is lingering in the UI.
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request' || code === 'auth/user-cancelled') {
      // Make sure any overlay that might be up from a previous attempt
      // is cleared before showing the prompt.
      hideLoading();
      if (window.utils && window.utils.showReloadPrompt) {
        window.utils.showReloadPrompt({
          title: 'Sign-in cancelled',
          message: 'No worries — you closed the Google window. If the page feels stuck after this, a quick reload usually fixes it.',
          reloadLabel: 'Reload page',
          dismissLabel: 'Stay here'
        });
      }
      return;
    }
    console.error('Google sign-in error:', code, err);
    showToast('error', 'Sign-in failed', (err && err.message) || 'Check the browser console and Firebase Auth settings (Google provider, authorized domains).');
  }
}

let homeSignInBusy = false;
/** Single capture handler: data-route links (Help, nav, etc.) + Get Started */
function onSpaClickCapture(e) {
  let el = e.target;
  if (el && el.nodeType === Node.TEXT_NODE) el = el.parentElement;
  if (!el || typeof el.closest !== 'function') return;

  const routeLink = el.closest('a[data-route]');
  if (routeLink && window.router) {
    const path = routeLink.getAttribute('href');
    if (path) {
      e.preventDefault();
      window.router.navigate(path);
      return;
    }
  }

  if (!el.closest('#home-login-btn')) return;
  e.preventDefault();
  if (homeSignInBusy) return;
  homeSignInBusy = true;
  runGoogleSignIn().finally(() => {
    homeSignInBusy = false;
  });
}

// ========== Authentication ==========
if (logoutBtn) {
logoutBtn.addEventListener('click', async () => {
    if (!auth) return;
    try {
      await handleAsyncOperation(
        () => signOut(auth),
        'Logout failed',
        2
      );
      showToast('info', 'Logged Out', 'You have been signed out.');
      if (window.api && window.api.clearCache) window.api.clearCache();
    } catch (error) {
      // Error already handled
    }
  });
}

// ---------- Session lifecycle ----------
// `onAuthStateChanged` is the single entry point for "something changed
// about who is signed in". Firebase invokes it on:
//   - initial page load (fires once with the cached user or null),
//   - successful sign-in / sign-up,
//   - sign-out,
//   - token expiry / revocation.
// All role-aware UI is kicked off from here so that every transition
// funnels through the same code path.
if (auth) {
onAuthStateChanged(auth, async (user) => {
  if (user) {
    if (logoutBtn) logoutBtn.style.display = 'inline-block';
    syncMainNavVisibility(true);

    // Ensure user profile exists, then drive onboarding if it hasn't been
    // completed yet. We re-fetch after create/update so window.currentUserData
    // always reflects what's in Firestore.
    try {
      if (window.api) {
        let userData = await window.api.getUserData(user.uid);
        const hasRealEmail =
          userData &&
          typeof userData.email === 'string' &&
          userData.email.includes('@');
        if (!hasRealEmail) {
          await window.api.createUserProfile(user.uid, {
            displayName: user.displayName,
            email: user.email,
            photoURL: user.photoURL
          });
          if (window.api.clearCache) window.api.clearCache();
          userData = await window.api.getUserData(user.uid);
        }

        // Phase 1: if the user hasn't picked consumer/business yet, prompt.
        const onboarded = window.api.isOnboarded
          ? window.api.isOnboarded(userData)
          : userData && userData.onboarded === true;

        if (!onboarded && window.pages && window.pages.showOnboardingModal) {
          try {
            const choice = await window.pages.showOnboardingModal();
            await window.api.completeOnboarding(
              user.uid,
              choice.role,
              choice.businessInfo
            );
            if (window.api.clearCache) window.api.clearCache();
            userData = await window.api.getUserData(user.uid);
            showToast(
              'success',
              'Welcome!',
              choice.role === 'business'
                ? 'Your business account is ready.'
                : 'You\'re all set. Happy exploring!'
            );
          } catch (err) {
            console.error('Onboarding failed:', err);
            showToast('error', 'Onboarding', 'Could not save your selection. Please try again.');
          }
        }

        // Expose the canonical user record for role-aware UI elsewhere.
        window.currentUserData = userData || null;
        syncRoleSpecificNav();

        // Start the favorites listener for this user. Safe to call repeatedly;
        // favorites.init() is idempotent on same-uid calls.
        if (window.favorites && window.favorites.init) {
          window.favorites.init(user.uid);
        }

      }
    } catch (error) {
      console.error('Error setting up user profile:', error);
    }

    // Redirect to dashboard if on home page (see shouldAutoNavigateToDashboardAfterSignIn)
    if (window.router && shouldAutoNavigateToDashboardAfterSignIn()) {
      window.router.navigate('/dashboard');
    }

    // Sign-in processing is done — hide the "Finishing sign-in…" overlay
    // shown by runGoogleSignIn (no-op if it's not currently visible, e.g.
    // on session restore where no overlay was shown in the first place).
    hideLoading();
  } else {
    if (logoutBtn) logoutBtn.style.display = 'none';
    syncMainNavVisibility(false);
    window.currentUserData = null;
    syncRoleSpecificNav();
    // Defensive: make sure any stray sign-in overlay is gone on sign-out.
    hideLoading();

    // Clear subscriptions
    if (window.pages && window.pages.clearSubscriptions) {
      window.pages.clearSubscriptions();
    }

    // Tear down favorites listener + clear in-memory state.
    if (window.favorites && window.favorites.destroy) {
      window.favorites.destroy();
    }

    // Redirect to home if on protected pages
    if (window.router) {
      const currentRoute = window.router.getCurrentRoute();
      if (currentRoute && currentRoute !== '/' && currentRoute !== '/help') {
        window.router.navigate('/');
      }
    }
  }
});
}

// ========== Map Initialization ==========
// Delegate to map.js module (must be set before loading Google Maps script)
window.initMap = function initMap() {
  if (window.mapModule && window.mapModule.init) {
    window.mapModule.init();
  }
};

// Load Google Maps API after initMap is defined (avoids callback race)
function loadGoogleMaps() {
  const cfg = typeof window.CONFIG !== 'undefined' && window.CONFIG.maps ? window.CONFIG.maps : { apiKey: '', libraries: [] };
  if (!cfg.apiKey || cfg.apiKey === 'YOUR_GOOGLE_MAPS_API_KEY') return;
  if (document.querySelector('script[src*="maps.googleapis.com"]')) return;

  const params = new URLSearchParams();
  params.set('key', cfg.apiKey);
  // loading=async is the Google-recommended pattern and silences the
  // "loaded directly without loading=async" console warning.
  params.set('loading', 'async');
  params.set('callback', 'initMap');
  if (Array.isArray(cfg.libraries) && cfg.libraries.length > 0) {
    params.set('libraries', cfg.libraries.join(','));
  }

  const script = document.createElement('script');
  script.async = true;
  script.defer = true;
  script.src = `https://maps.googleapis.com/maps/api/js?${params.toString()}`;
  script.onerror = () => {
    console.error('Failed to load Google Maps API');
    if (typeof showToast === 'function') showToast('error', 'Map Error', 'Failed to load Google Maps. Check your API key and console.');
  };
  document.head.appendChild(script);
}
loadGoogleMaps();

// ========== Check-in / Check-out Functions ==========
// Router lives on window.router (set in router.js); script.js is a module and cannot see classic script `const router`.

// Check-in/check-out functions are now in map.js and pages.js modules
// They're exposed globally there for onclick handlers

// Feed, leaderboard, filters, and map functionality is now in map.js module

if (!window.router) {
  console.error('Router not loaded. Ensure router.js runs before script.js');
}

// ========== Router Integration ==========
// The Router from router.js is a very small hash/path-based SPA router.
// `showPage(id)` is the shared "switch visible page" helper that every
// route handler calls before kicking off page-specific logic in
// `pages.js` / `map.js`. Auth gating lives at each route's callback
// because redirecting from the router itself would couple it to
// Firebase in a way I wanted to avoid for testability.
function showPage(pageId) {
  // Hide all pages
  document.querySelectorAll('.page').forEach(page => {
    page.style.display = 'none';
  });
  
  // Show requested page
  const page = document.getElementById(`page-${pageId}`);
  if (page) {
    page.style.display = 'block';
    
    // Focus management for accessibility
    const firstFocusable = page.querySelector('button, a, input, [tabindex]:not([tabindex="-1"])');
    if (firstFocusable) {
      setTimeout(() => firstFocusable.focus(), 100);
    }
  }
  
  // Close mobile menu on navigation
  if (mobileNav) {
    mobileNav.style.display = 'none';
  }
  
  // Scroll to top
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ========== Page Handlers ==========
let routerSetupComplete = false;

function initRouter() {
  const r = window.router;
  if (!r) {
    console.error('Router not available');
    return;
  }
  if (routerSetupComplete) {
    return;
  }
  routerSetupComplete = true;

  // Home page
  r.on('/', () => {
    showPage('home');
    document.title = 'HotSpot - Home';
  });

  // Dashboard/Map page (requires auth)
  r.on('/dashboard', () => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    showPage('dashboard');
    document.title = 'HotSpot - Map';
    // Initialize map if not already done
    if (window.mapModule && !window.mapModule.getMap()) {
      if (typeof window.initMap === 'function') {
        window.initMap();
      } else if (window.mapModule.init) {
        window.mapModule.init();
      }
    }
    
    // Setup filters and heatmap toggle
    if (window.mapModule) {
      setTimeout(() => {
        if (window.mapModule.setupFilters) window.mapModule.setupFilters();
        if (window.mapModule.setupHeatmapToggle) window.mapModule.setupHeatmapToggle();
      }, 100);
    }
  });

  // Venue detail page
  r.on('/venue/:id', (params) => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    showPage('venue');
    document.title = 'HotSpot - Venue';
    if (window.pages && window.pages.loadVenueDetail) {
      window.pages.loadVenueDetail(params.id);
    }
  });

  // Profile page
  r.on('/profile', () => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    showPage('profile');
    document.title = 'HotSpot - Profile';
    if (window.pages && window.pages.loadProfile) {
      window.pages.loadProfile(auth);
    }
  });

  // Settings page
  r.on('/settings', () => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    showPage('settings');
    document.title = 'HotSpot - Settings';
    if (window.pages && window.pages.loadSettings) {
      window.pages.loadSettings(auth);
    }
  });

  // My Venues (business owners only)
  r.on('/my-venues', () => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    // If the current user isn't a business account, bounce them to the map.
    // window.currentUserData is populated in the onAuthStateChanged handler
    // and kept in sync whenever the user doc changes.
    const isBusiness =
      window.utils && window.utils.isBusinessAccount && window.utils.isBusinessAccount();
    if (!isBusiness) {
      r.navigate('/dashboard');
      return;
    }
    showPage('my-venues');
    document.title = 'HotSpot - My Venues';
    if (window.pages && window.pages.loadMyVenues) {
      window.pages.loadMyVenues();
    }
  });

  // Analytics page
  r.on('/analytics', () => {
    if (!auth || !auth.currentUser) {
      r.navigate('/');
      return;
    }
    showPage('analytics');
    document.title = 'HotSpot - Analytics';
    if (window.pages && window.pages.loadAnalytics) {
      window.pages.loadAnalytics();
    }
  });

  // Help page
  r.on('/help', () => {
    showPage('help');
    document.title = 'HotSpot - Help';
  });

  // 404 handler
  r.notFound((path) => {
    showPage('404');
    document.title = 'HotSpot - Page Not Found';
  });

  // Initialize router
  r.init();

  // Persisted session: auth restores before / during router init — send signed-in users off home
  if (auth && auth.currentUser && isBrowserPathHome()) {
    r.navigate('/dashboard');
  }
}

// Page loaders are now in pages.js module
// These functions are kept for backwards compatibility but delegate to modules
async function loadVenueDetail(venueId) {
  if (window.pages && window.pages.loadVenueDetail) {
    return window.pages.loadVenueDetail(venueId);
  }
}

async function loadProfile() {
  if (window.pages && window.pages.loadProfile) {
    return window.pages.loadProfile(auth);
  }
}

function loadSettings() {
  if (window.pages && window.pages.loadSettings) {
    return window.pages.loadSettings(auth);
  }
}

async function loadAnalytics() {
  if (window.pages && window.pages.loadAnalytics) {
    return window.pages.loadAnalytics();
  }
}

// ========== Navigation Management ==========
const mobileBreakpoint = window.matchMedia('(max-width: 768px)');
let lastAuthState = false;

/**
 * Show or hide role-specific nav links (currently: [data-role="business"])
 * based on window.currentUserData.account_type. Called whenever the user
 * data changes (sign-in, onboarding completion, sign-out).
 *
 * Scoped to `[data-route]` so we only toggle navigation links, not other
 * elements that happen to use `data-role="business"` (e.g. the
 * onboarding role-picker tile, which must stay visible to new users).
 */
function syncRoleSpecificNav() {
  const isBusiness =
    window.utils && window.utils.isBusinessAccount && window.utils.isBusinessAccount();
  document.querySelectorAll('[data-route][data-role="business"]').forEach((el) => {
    el.style.display = isBusiness ? '' : 'none';
  });
}

// Expose so pages.js (e.g. the Settings "Switch to business" flow) can
// force a nav refresh after window.currentUserData changes mid-session.
if (typeof window !== 'undefined') {
  window.syncRoleSpecificNav = syncRoleSpecificNav;
}

function syncMainNavVisibility(isAuthenticated) {
  lastAuthState = isAuthenticated;
  const isMobile = mobileBreakpoint.matches;
  if (mainNav) {
    // On mobile the main nav is hidden regardless of auth (mobile nav overlay is used instead)
    mainNav.style.display = isAuthenticated && !isMobile ? 'flex' : 'none';
  }
  if (mobileMenuToggle) {
    // Hamburger only shows on mobile when authenticated
    mobileMenuToggle.style.display = isAuthenticated && isMobile ? 'block' : 'none';
  }
}

// Re-sync on viewport changes so the header adapts when the window is resized
mobileBreakpoint.addEventListener('change', () => syncMainNavVisibility(lastAuthState));

// Back button handlers
const venueBackBtn = document.getElementById('venue-back-btn');
if (venueBackBtn) {
  venueBackBtn.addEventListener('click', () => {
    if (window.router) window.router.navigate('/dashboard');
  });
}

// Back to Map (Profile, Settings, Analytics, Help)
document.querySelectorAll('.back-to-map-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (window.router) window.router.navigate('/dashboard');
  });
});

// Logout handlers
if (mobileLogoutBtn) {
  mobileLogoutBtn.addEventListener('click', async () => {
    if (!auth) return;
    try {
      await handleAsyncOperation(() => signOut(auth), 'Logout failed', 2);
      showToast('info', 'Logged Out', 'You have been signed out.');
      if (window.api && window.api.clearCache) window.api.clearCache();
    } catch (error) {
      // Error already handled
    }
  });
}

// Mobile menu toggle
if (mobileMenuToggle && mobileNav) {
  mobileMenuToggle.addEventListener('click', () => {
    const isVisible = mobileNav.style.display !== 'none';
    mobileNav.style.display = isVisible ? 'none' : 'block';
    
    // Close on outside click
    if (!isVisible) {
      setTimeout(() => {
        const closeMenu = (e) => {
          if (!mobileNav.contains(e.target) && e.target !== mobileMenuToggle) {
            mobileNav.style.display = 'none';
            document.removeEventListener('click', closeMenu);
          }
        };
        document.addEventListener('click', closeMenu);
      }, 0);
    }
  });
}

// Close mobile nav when clicking links
if (mobileNav) {
  mobileNav.addEventListener('click', (e) => {
    if (e.target.tagName === 'A' || e.target.closest('a')) {
      mobileNav.style.display = 'none';
    }
  });
}

// ========== Bootstrap ==========
// The whole module runs top-to-bottom on import; `bootstrapApp` is
// deferred until DOMContentLoaded so the router can find every `.page`
// element before attempting to route. The capture-phase click listener
// is attached *after* router.init() so a user who clicks a `data-route`
// link on first paint still ends up on the right page.
let spaCaptureAttached = false;

function bootstrapApp() {
  if (window.utils && window.utils.createToastContainer) {
    window.utils.createToastContainer();
  }

  const startRouter = () => {
    if (window.router) {
      initRouter();
    } else {
      console.error('Router failed to load');
    }
    if (auth) {
      getRedirectResult(auth)
        .then((result) => {
          if (!result || !result.user) return;
          showToast('success', 'Signed in', `Welcome, ${result.user.displayName || 'there'}!`);
          if (window.router && shouldAutoNavigateToDashboardAfterSignIn()) {
            window.router.navigate('/dashboard');
          }
        })
        .catch((err) => {
          console.error('getRedirectResult:', err);
          const c = err && err.code;
          if (c && c !== 'auth/redirect-cancelled-by-user') {
            showToast('error', 'Sign-in error', err.message || String(err));
          }
        });
    }
  };
  startRouter();

  // Help + other data-route links + Get Started (after routes are registered)
  if (!spaCaptureAttached) {
    spaCaptureAttached = true;
    document.addEventListener('click', onSpaClickCapture, true);
  }

  window.addEventListener('online', () => {
    if (window.utils) {
      window.utils.showToast('success', 'Back Online', 'Connection restored. Syncing data...');
    }
  });

  window.addEventListener('offline', () => {
    if (window.utils) {
      window.utils.showToast('warning', 'Offline Mode', 'You are offline. Some features may be limited.');
    }
  });

  if (!navigator.onLine && window.utils) {
    window.utils.showToast('warning', 'Offline Mode', 'You are currently offline.');
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapApp);
} else {
  bootstrapApp();
}
