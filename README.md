# HotSpot

HotSpot is a real-time venue occupancy tracker. Users sign in with Google, see live occupancy on an interactive map, check in and out of venues, leave reviews, and browse an activity feed and leaderboard. Business accounts can register their own venues, claim existing ones, and view analytics.

The application is a static single-page app that talks directly to Firebase (Firestore + Auth) over the client SDK. An optional Flask backend is included for server-side tooling (seeding, bulk reads), but is **not required** for the frontend to run.

> **Security status:** This is an academic prototype, not a production-ready service. A code-level security review identified issues around client-controlled occupancy updates and unauthenticated optional Flask API routes. See [SECURITY.md](SECURITY.md) for findings and recommended fixes before any public deployment.

---

## 1. Architecture

```
HotSpot-project-fyp/
├── frontend/                     # Static SPA (no build step)
│   ├── index.html                # Shell, modals, route templates
│   ├── style.css                 # Main stylesheet + themes
│   ├── skeletons.css             # Loading-state styles
│   ├── config.js                 # Firebase / Maps / feature config
│   ├── script.js                 # Firebase bootstrap, auth, router glue
│   ├── api.js                    # Thin Firestore wrapper (read/write/subscribe)
│   ├── router.js                 # Minimal client-side router
│   ├── pages.js                  # Per-route rendering + subscriptions
│   ├── map.js                    # Google Map, markers, custom heatmap, filters
│   ├── reviews.js                # Venue review UI + writes
│   ├── favorites.js              # localStorage-backed favourites
│   ├── theme.js                  # Auto / light / dark theme manager
│   ├── keyboard.js               # Global keyboard shortcuts
│   ├── geo-util.js               # Haversine distance helper
│   ├── utils.js                  # Toasts, loading, escape, debounce, etc.
│   └── serve_spa.py              # Dev HTTP server that rewrites deep links to index.html
├── backend/                      # OPTIONAL Flask API + seed script
│   ├── app.py                    # Flask app (health, venues, analytics, users)
│   ├── seed_venues.py            # Seed Firestore with sample venues
│   ├── requirements.txt
│   └── serviceAccountKey.json    # NEVER COMMIT (gitignored)
├── firebase/                     # Firestore deployment artefacts
│   ├── firebase.json             # Hosting, rules, indexes, emulator ports
│   ├── firestore.rules           # Security rules
│   ├── firestore.indexes.json    # Composite indexes
│   └── .firebaserc
├── package.json                  # npm scripts (dev, deploy, emulators)
├── START_SERVER.bat              # One-click frontend launcher (Windows)
└── README.md
```

### Tech stack

| Layer | Technology |
|---|---|
| Frontend | Vanilla HTML, CSS, ES modules (no bundler) |
| Auth / DB | Firebase Authentication (Google) + Cloud Firestore |
| Map | Google Maps JavaScript API (`AdvancedMarkerElement`, `PinElement`) |
| Charts | Chart.js (CDN) |
| Backend (optional) | Flask, flask-cors, flask-limiter, Firebase Admin SDK |
| Hosting (optional) | Firebase Hosting |

---

## 2. Prerequisites

- **Python 3.8+** — required for the dev HTTP server and the optional backend.
- **Node.js 18+** — only required to install `firebase-tools` for deploying rules / indexes / hosting (see `.nvmrc`).
- A **Firebase project** with:
  - Google sign-in enabled (Authentication → Sign-in method → Google).
  - Cloud Firestore enabled.
- A **Google Maps JavaScript API key** (Maps JavaScript API enabled in Google Cloud Console).

---

## 3. Configuration

### Frontend — `frontend/config.js`

`config.js` reads each value from a `window.*` global first and falls back to a hard-coded default. The defaults in the committed file point at the demo Firebase project used during development. Replace them if you are deploying your own instance:

```js
firebase: {
  apiKey: window.FIREBASE_API_KEY || "…",
  authDomain: window.FIREBASE_AUTH_DOMAIN || "<project>.firebaseapp.com",
  projectId: window.FIREBASE_PROJECT_ID || "<project-id>",
  storageBucket: window.FIREBASE_STORAGE_BUCKET || "<project>.appspot.com",
  messagingSenderId: window.FIREBASE_MESSAGING_SENDER_ID || "…",
  appId: window.FIREBASE_APP_ID || "…"
},
maps: {
  apiKey: window.GOOGLE_MAPS_API_KEY || "…",
  defaultCenter: { lat: 53.3498, lng: -6.2603 },   // Dublin
  defaultZoom: 13,
  libraries: ['marker'],                           // AdvancedMarkerElement + PinElement
  mapId: window.GOOGLE_MAPS_ID || 'DEMO_MAP_ID'    // required for AdvancedMarkerElement
}
```

> The Firebase web API key is not a secret (it only identifies the project), but you **must** protect the project itself with Firestore security rules (already included, see §6) and restrict the Google Maps key in Google Cloud Console to your allowed HTTP referrers before any public deploy.

### Backend — `backend/serviceAccountKey.json`

Only required if you plan to run `app.py` or `seed_venues.py`. In Firebase Console → Project settings → Service accounts → *Generate new private key*, save the downloaded JSON as `backend/serviceAccountKey.json`.

This file is listed in `.gitignore`; **do not** commit it or include it in a submission bundle.

---

## 4. Running the project

### Frontend only (typical development flow)

From the project root:

```bash
npm run dev:frontend
```

or on Windows, double-click `START_SERVER.bat`. Either way you get an SPA-aware HTTP server (so deep links like `/profile` resolve to `index.html`) on <http://localhost:8000>.

The frontend talks directly to Firestore using the config in `frontend/config.js`. The Flask backend is **not** required.

### Seeding sample venues (one-off)

If Firestore is empty, populate it with the built-in sample venues in Dublin:

```bash
cd backend
pip install -r requirements.txt
python seed_venues.py          # add/merge sample venues
python seed_venues.py --clean  # remove only sample venues
```

`seed_venues.py` uses deterministic document IDs (slug of the venue name), so re-running it is idempotent.

### Optional Flask backend

```bash
cd backend
pip install -r requirements.txt
python app.py
```

Runs on <http://localhost:5000> with CORS enabled for the dev frontend. Exposes:

| Method | Path | Description |
|---|---|---|
| GET | `/health` | Health check |
| GET | `/api/venues` | List all venues |
| GET | `/api/venues/<id>` | Fetch a single venue |
| POST | `/api/venues` | Create a venue (server-side write) |
| GET | `/api/analytics/summary` | Aggregate occupancy summary |
| GET | `/api/analytics/trends?days=7` | Daily check-in counts |
| GET | `/api/users` | List users (admin/debugging) |
| GET | `/update_sample` | Create/refresh the `sample_venue` document |

### Deploying Firestore rules and indexes

The security rules and composite indexes are code-owned and live under `firebase/`. Deploy them whenever they change:

```bash
npx firebase login           # first time only
cd firebase
npx firebase use <project-id>
npx firebase deploy --only firestore:rules,firestore:indexes
```

### Deploying the frontend to Firebase Hosting (optional)

```bash
npm run firebase:deploy      # scripts `cd firebase && firebase deploy --only hosting`
```

The hosting config (`firebase/firebase.json`) already adds sensible security headers (CSP, HSTS, `X-Frame-Options`, etc.) and rewrites every route to `/index.html` so the client-side router can handle it.

---

## 5. Database schema

### `users/{uid}`

```
uid:              string
display_name:     string
email:            string
avatar_url:       string
account_type:     'consumer' | 'business'
onboarded:        boolean
total_checkins:   number
created_at:       timestamp
```

### `venues/{venueId}`

```
name:             string
type:             string          // e.g. 'cafe', 'bar', 'gym'
description:      string?
location:         { lat: number, lng: number }
capacity:         number
occupancy:        number          // 0-100, percent full
current_checkins: number
status:           'Quiet' | 'Moderate' | 'Busy' | 'Full'
owner_uid:        string | null   // business user who claimed the venue
last_updated:     timestamp
```

### `venues/{venueId}/reviews/{reviewerId}`

```
rating:           number          // 1-5
text:             string?
updated_at:       timestamp
```

### `checkins/{id}`

```
user_id:          string
venue_id:         string
timestamp:        timestamp
checked_out:      boolean
checkout_time:    timestamp?
```

---

## 6. Security rules (summary)

Full definitions live in `firebase/firestore.rules`. At a glance:

- **`users/{uid}`** — any authenticated user can read; only the user themselves can create/update their own document. Deletes are blocked.
- **`venues/{venueId}`** — any authenticated user can read. Creates require the caller to set themselves as `owner_uid`. Updates are allowed when (a) the caller already owns the venue, (b) the write only touches live occupancy counters (`occupancy`, `current_checkins`, `status`, `last_updated`) so check-ins work, or (c) the venue is currently unowned and the write is exclusively setting `owner_uid` to the caller (the "claim" path). Deletes are restricted to the owner.
- **`venues/{venueId}/reviews/{reviewerId}`** — any authenticated user can read; users can only write their own review, and the rating must be an integer between 1 and 5.
- **`checkins/{id}`** — any authenticated user can read; users can only create/update check-ins where `user_id` is themselves. Deletes are blocked.
- Everything else is denied.

## 7. Required composite indexes

Defined in `firebase/firestore.indexes.json`. They support the subscription / query patterns used by the UI:

| Collection | Fields |
|---|---|
| `checkins` | `user_id ASC`, `venue_id ASC`, `checked_out ASC` |
| `checkins` | `venue_id ASC`, `checked_out ASC` |
| `checkins` | `user_id ASC`, `venue_id ASC`, `checked_out ASC`, `timestamp DESC` |
| `checkins` | `user_id ASC`, `timestamp DESC` |

Deploy them with `firebase deploy --only firestore:indexes` — indexes can take a few minutes to build after deploy.

---

## 8. Features

- **Google sign-in** with onboarding modal (choose consumer or business on first login).
- **Live map** with colour-coded `AdvancedMarkerElement` markers and a custom circle-based heatmap overlay.
- **Filters**: venue type, status, "near me" (uses geolocation + Haversine distance).
- **Check in / check out** with automatic occupancy recalculation.
- **Reviews** (1–5 stars + free text) per venue.
- **Favourites** stored in `localStorage` for instant sidebar display.
- **Activity feed** and **leaderboard** driven by real-time Firestore listeners.
- **Business accounts** can register/claim venues on the "My Venues" page and see per-venue analytics.
- **Consumer analytics** page showing the user's own check-in history (Chart.js).
- **Theme manager** with Auto / Light / Dark and `prefers-color-scheme` awareness.
- **Keyboard shortcuts** — press `Shift + ?` in the app to see the full list.

---

## 9. Project scripts (package.json)

| Script | What it does |
|---|---|
| `npm run dev:frontend` | Start the SPA-aware dev server on port 8000 |
| `npm run dev:backend` | Start the Flask API on port 5000 |
| `npm run firebase:login` | One-time Firebase CLI login |
| `npm run firebase:deploy` | Deploy frontend to Firebase Hosting |
| `npm run firebase:emulators` | Start the hosting emulator |

---

## 10. Troubleshooting

**Map is blank or markers don't appear.** Confirm the Google Maps API key in `config.js` is valid, that the Maps JavaScript API is enabled in Google Cloud Console, and that the key's HTTP referrer restrictions (if any) allow `http://localhost:8000`.

**`The query requires an index. That index is currently building…`** The composite index exists but Firestore is still building it. Wait a few minutes and retry. If the error persists, `firebase deploy --only firestore:indexes` from the `firebase/` folder.

**`Missing or insufficient permissions`** on a write. Confirm the latest `firestore.rules` has been deployed (`firebase deploy --only firestore:rules`). The rules file in this repo is authoritative.

**`Service account not found at 'serviceAccountKey.json'`.** You're running `python app.py` or `python seed_venues.py` from the project root. Both scripts expect to be run from the `backend/` folder, which is where the service account key lives.

**Deep links 404 in development.** Make sure you're running `python serve_spa.py 8000` (or `npm run dev:frontend`) and not plain `python -m http.server`. The built-in `http.server` doesn't rewrite `/profile` to `/index.html`.

---

## 11. Security checklist

1. Do **not** commit `backend/serviceAccountKey.json`. It is already in `.gitignore`; double-check before zipping the project for submission.
2. Restrict the Google Maps API key to your allowed HTTP referrers in Google Cloud Console.
3. Keep `firestore.rules` deployed — the client SDK cannot protect data on its own.
4. For production, enable Firebase App Check and consider rotating API keys.

---

## 12. License

Academic project — not licensed for redistribution.
