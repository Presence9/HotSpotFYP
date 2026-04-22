/**
 * Configuration Management
 * =========================
 *
 * One place for every tunable value the app needs at runtime: Firebase
 * credentials, the Google Maps API key, feature flags, etc.
 *
 * Why not a build step?
 *   The project is a plain static SPA served by `serve_spa.py`, so there
 *   is no bundler to do string substitution. Each field falls back to a
 *   `window.FOO` global (which a hosting environment could inject via
 *   an inline `<script>`) and finally to a hard-coded default that works
 *   for the FYP demo.
 *
 * Anything read from this file goes through `window.CONFIG` so ES
 * modules (which have their own scope) can still access it.
 */

/**
 * Build the configuration object for the current environment.
 * @returns {object} The frozen-ish config tree consumed by the rest of
 *   the frontend.
 */
const getConfig = () => {
  // Treat localhost / 127.0.0.1 as "development" so we can enable extra
  // logging and point to the local Flask backend automatically.
  const isDevelopment = window.location.hostname === 'localhost' ||
                        window.location.hostname === '127.0.0.1';
  
  return {
    // Firebase Configuration
    firebase: {
      apiKey: window.FIREBASE_API_KEY || "AIzaSyDBbzf5rZVAG04ghxLcdqq1sCEl1BtDw4M",
      authDomain: window.FIREBASE_AUTH_DOMAIN || "hotspot-f2999.firebaseapp.com",
      projectId: window.FIREBASE_PROJECT_ID || "hotspot-f2999",
      storageBucket: window.FIREBASE_STORAGE_BUCKET || "hotspot-f2999.firebasestorage.app",
      messagingSenderId: window.FIREBASE_MESSAGING_SENDER_ID || "620573609406",
      appId: window.FIREBASE_APP_ID || "1:620573609406:web:a1f54537bd0b4c9c02fdef"
    },
    
    // Google Maps Configuration
    maps: {
      apiKey: window.GOOGLE_MAPS_API_KEY || "AIzaSyCPAUbz-HUJ0hyua0Oe_RoyKA69Ne36Zjs",
      defaultCenter: { lat: 53.3498, lng: -6.2603 }, // Dublin
      defaultZoom: 13,
      // 'marker' pulls in AdvancedMarkerElement / PinElement (replaces the
      // deprecated google.maps.Marker). Heatmap is a custom Circle overlay
      // inside map.js, so we don't need the 'visualization' library.
      libraries: ['marker'],
      // A Map ID is required to render AdvancedMarkerElement. DEMO_MAP_ID
      // is a Google-provided placeholder that works anywhere; swap this
      // for a real Cloud-based map style (with Branding / POIs configured
      // the way you want) in the Google Cloud console when you're ready.
      mapId: window.GOOGLE_MAPS_ID || 'DEMO_MAP_ID'
    },
    
    // Application Settings
    app: {
      name: "HotSpot",
      version: "1.0.0",
      environment: isDevelopment ? 'development' : 'production',
      debug: isDevelopment,

      // Feature flags actually consumed by script.js (Firestore offline cache).
      features: {
        enableOfflineMode: true
      }
    },

    // Flask backend base URL. The live app talks to Firestore directly, but
    // backend/app.py is available for optional server-side endpoints.
    api: {
      baseUrl: window.API_BASE_URL || (isDevelopment ? 'http://localhost:5000' : '')
    }
  };
};

// Export configuration (must also set window.CONFIG so ES modules in script.js can read it)
const CONFIG = getConfig();
if (typeof window !== 'undefined') {
  window.CONFIG = CONFIG;
}

/**
 * Sanity-check critical keys on boot.
 * Surfaces a warning (dev) or error (prod) in the console if the config
 * still contains placeholder strings — that way we fail loudly instead
 * of silently booting against an unusable backend.
 * @returns {boolean} True if every critical key has a non-placeholder value.
 */
const validateConfig = () => {
  const errors = [];

  if (CONFIG.firebase.apiKey === "YOUR_FIREBASE_API_KEY" ||
      CONFIG.firebase.projectId === "YOUR_FIREBASE_PROJECT_ID") {
    errors.push("Firebase configuration is not set. Please update config.js or set environment variables.");
  }

  if (CONFIG.maps.apiKey === "YOUR_GOOGLE_MAPS_API_KEY") {
    errors.push("Google Maps API key is not set. Please update config.js or set GOOGLE_MAPS_API_KEY environment variable.");
  }

  if (errors.length > 0 && CONFIG.app.environment === 'production') {
    // In production a misconfigured key is fatal — log loudly so we
    // notice in Sentry / the browser console instead of a cryptic
    // Firebase error later.
    console.error('Configuration Errors:', errors);
  } else if (errors.length > 0) {
    console.warn('Configuration Warnings:', errors);
  }

  return errors.length === 0;
};

// Auto-validate on load
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    validateConfig();
  });
}

// Export for use in other modules
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { CONFIG, validateConfig };
}

