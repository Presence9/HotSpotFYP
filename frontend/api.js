/**
 * Firestore API Wrappers
 * ======================
 *
 * This module is the single place where the rest of the frontend reads
 * from / writes to Cloud Firestore. Keeping every query here means:
 *
 *   * UI code stays readable (no vendor imports or query boilerplate).
 *   * Schema changes only touch one file.
 *   * A handful of user-data lookups can share a tiny in-memory cache
 *     (`userCache`) without every caller re-implementing it.
 *
 * Conventions used throughout the file:
 *
 *   * `getXxx(id)` — one-shot fetch returning a Promise<data>.
 *   * `subscribeToXxx(args..., callback) => unsubscribe` — real-time
 *     Firestore listener. Callers *must* invoke the returned function
 *     when their page is torn down to stop the listener.
 *   * Writes return Promises that resolve after the server ACKs.
 *
 * This file must be loaded after `script.js` has initialised Firebase
 * and assigned `window.firestoreFunctions` — hence the `initAPI()` /
 * `getFS()` dance below.
 */

let db = null;          // Firestore instance, set by initAPI().
let userCache = {};     // uid → user profile snapshot (bounded to signed-in sessions).
let fs = null;          // Firestore SDK functions (collection, doc, query, etc.).

/**
 * Hook this module up to the app-wide Firestore instance.
 * Called once by `script.js` after `initializeApp` succeeds.
 * @param {Firestore} firestoreInstance
 */
function initAPI(firestoreInstance) {
  db = firestoreInstance;
  if (typeof window !== 'undefined' && window.firestoreFunctions) {
    fs = window.firestoreFunctions;
  }
}

/**
 * Resolve the Firestore SDK function bundle.
 * `script.js` exposes the tree-shaken functions on
 * `window.firestoreFunctions` so this classic-script module can use
 * them without its own CDN import (which would create a second SDK
 * instance and break auth persistence).
 */
function getFS() {
  if (!fs && typeof window !== 'undefined' && window.firestoreFunctions) {
    fs = window.firestoreFunctions;
  }
  if (!fs) {
    console.error('Firestore functions not available. Make sure script.js is loaded first.');
  }
  return fs;
}

// ========== User Operations ==========

/**
 * Fetch a user profile, with a small in-memory cache.
 *
 * The cache is intentionally *not* invalidated on every read: a sign-in
 * flow typically looks up the current user multiple times in a row, and
 * serving those from memory spares Firestore reads. Any mutation that
 * changes the profile calls `clearCache()` to evict stale entries.
 *
 * Legacy / partial records that have a non-empty `email` without an `@`
 * are treated as corrupted and re-fetched so the onboarding bootstrap
 * in `script.js` can fix them up.
 */
async function getUserData(userId) {
  if (userCache[userId]) {
    const cached = userCache[userId];
    const em = cached && cached.email;
    if (typeof em === 'string' && em.length > 0 && !em.includes('@')) {
      delete userCache[userId];
    } else {
      return userCache[userId];
    }
  }
  
  if (!db) {
    console.error('API not initialized - db is null');
    return { display_name: 'Unknown User', email: '', avatar_url: '' };
  }
  
  const f = getFS();
  if (!f) {
    return { display_name: 'Unknown User', email: '', avatar_url: '' };
  }
  
  try {
    const userDoc = await f.getDoc(f.doc(db, 'users', userId));
    if (userDoc.exists()) {
      userCache[userId] = userDoc.data();
      return userCache[userId];
    }
  } catch (error) {
    console.error('Error fetching user data:', error);
  }
  
  // No Firestore doc: empty email so auth bootstrap can create users/{uid}
  return { display_name: 'Unknown User', email: '', avatar_url: '' };
}

/**
 * Create a blank user profile in Firestore for a freshly signed-in
 * Google account. The role stays `null` until the user picks one in
 * the onboarding modal — that way a business user who cancels
 * onboarding doesn't accidentally end up with a stray consumer record.
 *
 * @param {string} userId - Firebase auth UID.
 * @param {{displayName?:string, email:string, photoURL?:string}} userData
 */
async function createUserProfile(userId, userData) {
  const f = getFS();
  if (!f || !db) return;

  const userRef = f.doc(db, 'users', userId);
  // New users are created WITHOUT a role. account_type and onboarded are
  // filled in later by completeOnboarding() once the user picks Consumer
  // or Business via the onboarding modal.
  await f.setDoc(userRef, {
    user_id: userId,
    display_name: userData.displayName || '',
    email: userData.email,
    avatar_url: userData.photoURL || '',
    total_checkins: 0,
    account_type: null,
    onboarded: false,
    created_at: f.serverTimestamp()
  });
  userCache[userId] = {
    display_name: userData.displayName || '',
    email: userData.email,
    avatar_url: userData.photoURL || '',
    total_checkins: 0,
    account_type: null,
    onboarded: false
  };
}

/**
 * Persist the account type chosen in the onboarding modal.
 *
 * @param {string} userId
 * @param {'consumer'|'business'} role
 * @param {{ business_name?: string, contact_email?: string, phone?: string, website?: string }} [businessInfo]
 */
async function completeOnboarding(userId, role, businessInfo) {
  if (role !== 'consumer' && role !== 'business') {
    throw new Error(`Invalid account_type: ${role}`);
  }
  const f = getFS();
  if (!f || !db) throw new Error('Firestore not initialized');

  const userRef = f.doc(db, 'users', userId);
  const patch = {
    account_type: role,
    onboarded: true
  };

  if (role === 'business') {
    patch.business_profile = {
      business_name: (businessInfo && businessInfo.business_name) || '',
      contact_email: (businessInfo && businessInfo.contact_email) || '',
      phone: (businessInfo && businessInfo.phone) || '',
      website: (businessInfo && businessInfo.website) || '',
      verified: false,
      created_at: f.serverTimestamp()
    };
  }

  await f.updateDoc(userRef, patch);

  // Keep the in-memory cache in sync so getUserData() reflects the new state
  // immediately without a refetch.
  if (userCache[userId]) {
    userCache[userId] = { ...userCache[userId], ...patch };
  }

  return patch;
}

/**
 * True when the account exists and has finished onboarding. Missing/legacy
 * user docs are treated as NOT onboarded so the modal re-appears and their
 * role gets set properly.
 */
function isOnboarded(userData) {
  return !!(userData && userData.onboarded === true &&
    (userData.account_type === 'consumer' || userData.account_type === 'business'));
}

/**
 * Bump the running `total_checkins` counter on the user profile.
 *
 * Called internally by `checkIn()` so a user's profile always reflects
 * how many times they've checked in overall (used on the Profile page
 * and the leaderboard). Increment can be negative for corrections.
 */
async function updateUserCheckins(userId, increment = 1) {
  const f = getFS();
  if (!f || !db) return;
  
  const userRef = f.doc(db, 'users', userId);
  const userSnap = await f.getDoc(userRef);
  const currentTotal = userSnap.exists() ? (userSnap.data().total_checkins || 0) : 0;
  await f.updateDoc(userRef, { 
    total_checkins: currentTotal + increment 
  });
  if (userCache[userId]) {
    userCache[userId].total_checkins = currentTotal + increment;
  }
}

// ========== Reviews ==========

/**
 * Realtime listener for a venue's reviews, newest first. The callback
 * receives an array of review objects:
 *   { id, user_id, user_name, user_avatar, rating, text, created_at, updated_at? }
 *
 * We cap the live feed at 50 reviews to keep the payload small; if a
 * venue genuinely needs more, we can add pagination later.
 */
function subscribeToVenueReviews(venueId, callback) {
  const f = getFS();
  if (!f || !db || !venueId) { callback([]); return () => {}; }

  const col = f.collection(db, 'venues', venueId, 'reviews');
  const q = f.query(col, f.orderBy('created_at', 'desc'), f.limit(50));
  return f.onSnapshot(q, (snapshot) => {
    const reviews = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    callback(reviews);
  }, (error) => {
    console.error('subscribeToVenueReviews error:', error);
    callback([]);
  });
}

/**
 * Upsert the signed-in user's review for a venue. The review doc ID is
 * always the user's uid, so a second call replaces the first.
 *
 * `payload.rating` must be an integer 1-5. `payload.text` is optional
 * and capped at 500 chars by the security rules.
 */
async function submitReview(userId, venueId, payload) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  if (!userId || !venueId) throw new Error('submitReview: missing args');
  const rating = Math.round(Number(payload && payload.rating));
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    throw new Error('submitReview: rating must be 1-5');
  }
  const text = String((payload && payload.text) || '').slice(0, 500);

  // Denormalise the user's display name + avatar so the review feed
  // renders without a per-reviewer user lookup.
  const profile = await getUserData(userId);
  const userName = (profile && profile.display_name) || 'Anonymous';
  const userAvatar = (profile && profile.avatar_url) || '';

  const ref = f.doc(db, 'venues', venueId, 'reviews', userId);
  const existing = await f.getDoc(ref);
  const data = {
    user_id: userId,
    user_name: userName,
    user_avatar: userAvatar,
    rating,
    text,
    created_at: existing.exists() ? existing.data().created_at : f.serverTimestamp(),
    updated_at: f.serverTimestamp()
  };
  await f.setDoc(ref, data);
}

async function deleteReview(userId, venueId) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  if (!userId || !venueId) throw new Error('deleteReview: missing args');
  await f.deleteDoc(f.doc(db, 'venues', venueId, 'reviews', userId));
}

// ========== Venue Operations ==========

/** One-shot fetch of a single venue document. Resolves to `null` if the
 *  venue does not exist (so the caller can render a 404-style state). */
async function getVenue(venueId) {
  const f = getFS();
  if (!f || !db) return null;

  const venueRef = f.doc(db, 'venues', venueId);
  const venueSnap = await f.getDoc(venueRef);
  if (!venueSnap.exists()) return null;
  return { id: venueSnap.id, ...venueSnap.data() };
}

/**
 * Realtime listener over the entire `venues` collection.
 *
 * The callback receives an array of `docChanges()` entries (added,
 * modified, removed) plus the full snapshot. `map.js` uses this to
 * incrementally add/update/remove markers rather than rebuilding the
 * whole set on every tick.
 *
 * @param {(changes:Array, snapshot:QuerySnapshot|null) => void} callback
 * @returns {() => void} Unsubscribe function.
 */
function subscribeToVenues(callback) {
  const f = getFS();
  if (!f || !db) return () => {};
  
  const venuesCol = f.collection(db, 'venues');
  return f.onSnapshot(venuesCol, (snapshot) => {
    const changes = snapshot.docChanges().map(change => ({
      type: change.type,
      id: change.doc.id,
      data: change.doc.data()
    }));
    callback(changes, snapshot);
  }, (error) => {
    console.error('Error subscribing to venues:', error);
    callback([], null);
  });
}

/**
 * Recompute a venue's live stats (`occupancy`, `current_checkins`,
 * `status`) from the current active check-in count.
 *
 * Called after every check-in / check-out so the number shown on the
 * map marker and venue page is always in sync with the underlying
 * records. Ideally this would run in a Cloud Function (trusted server),
 * but for the FYP demo doing it client-side is acceptable — the
 * security rules pin which fields can change and to what.
 */
async function updateVenueOccupancy(venueId) {
  const f = getFS();
  if (!f || !db) return;

  const venueRef = f.doc(db, 'venues', venueId);
  const venueSnap = await f.getDoc(venueRef);
  
  if (!venueSnap.exists()) return;
  
  const capacity = venueSnap.data().capacity || 100;
  
  const q = f.query(
    f.collection(db, 'checkins'), 
    f.where('venue_id', '==', venueId), 
    f.where('checked_out', '==', false)
  );
  const snap = await f.getDocs(q);
  const activeCount = snap.size;
  const occupancyPercent = Math.min(Math.round((activeCount / capacity) * 100), 100);
  
  let status = 'Quiet';
  if (occupancyPercent >= 90) status = 'Full';
  else if (occupancyPercent >= 70) status = 'Busy';
  else if (occupancyPercent >= 40) status = 'Moderate';
  
  await f.updateDoc(venueRef, {
    occupancy: occupancyPercent,
    current_checkins: activeCount,
    status: status,
    last_updated: f.serverTimestamp()
  });
}

// ---- Business-owner venue operations (Phase 3) ------------------------------

/**
 * Create a new venue owned by the signed-in business.
 *
 * The caller passes the raw fields they collected from the form. We fill in
 * owner_uid, timestamps, and the live-stat defaults so the doc satisfies the
 * Phase 2 security rules on create (name, location, capacity, owner_uid).
 *
 * @param {string} ownerUid
 * @param {{
 *   name: string, type?: string, address?: string,
 *   location: { lat: number, lng: number },
 *   capacity: number
 * }} data
 * @returns {Promise<string>} the new venue's document id
 */
async function createVenue(ownerUid, data) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  if (!ownerUid) throw new Error('createVenue: missing ownerUid');
  if (!data || !data.name || !data.location || typeof data.capacity !== 'number') {
    throw new Error('createVenue: name, location, capacity are required');
  }

  const payload = {
    name: String(data.name).trim().slice(0, 120),
    type: (data.type || 'Venue').slice(0, 60),
    address: (data.address || '').slice(0, 200),
    location: {
      lat: Number(data.location.lat),
      lng: Number(data.location.lng)
    },
    capacity: Math.max(1, Math.floor(Number(data.capacity))),
    owner_uid: ownerUid,
    occupancy: 0,
    current_checkins: 0,
    status: 'Quiet',
    created_at: f.serverTimestamp(),
    last_updated: f.serverTimestamp()
  };

  const ref = await f.addDoc(f.collection(db, 'venues'), payload);
  return ref.id;
}

/**
 * Partial update of a venue the signed-in user owns. The rules enforce
 * ownership; we additionally forbid changing owner_uid here as a client
 * guard so a slipped-in field doesn't get sent to the server.
 */
async function updateVenue(venueId, patch) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  if (!venueId) throw new Error('updateVenue: missing venueId');

  const allowed = ['name', 'type', 'address', 'location', 'capacity'];
  const clean = {};
  for (const k of allowed) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, k)) {
      clean[k] = patch[k];
    }
  }
  if (Object.keys(clean).length === 0) return;
  clean.last_updated = f.serverTimestamp();

  const ref = f.doc(db, 'venues', venueId);
  await f.updateDoc(ref, clean);
}

/** Owner-only delete. Historical check-ins are left intact. */
async function deleteVenue(venueId) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  await f.deleteDoc(f.doc(db, 'venues', venueId));
}

/**
 * Claim a previously-unowned (legacy) venue for the signed-in business.
 * Performs a single-field update of owner_uid, which the Phase 2 security
 * rules explicitly permit for business accounts when the venue has no
 * existing owner.
 */
async function claimVenue(venueId, ownerUid) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');
  if (!venueId || !ownerUid) throw new Error('claimVenue: missing args');
  await f.updateDoc(f.doc(db, 'venues', venueId), { owner_uid: ownerUid });
}

/** Realtime listener for venues owned by `ownerUid`. */
function subscribeToOwnerVenues(ownerUid, callback) {
  const f = getFS();
  if (!f || !db) return () => {};
  const q = f.query(
    f.collection(db, 'venues'),
    f.where('owner_uid', '==', ownerUid)
  );
  return f.onSnapshot(q, (snapshot) => {
    const venues = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    callback(venues);
  }, (error) => {
    console.error('subscribeToOwnerVenues error:', error);
    callback([]);
  });
}

/**
 * Count check-ins for a venue since `startMs` (defaults to start of today).
 * Used for the "today's check-ins" stat on the owner dashboard.
 *
 * NOTE: requires a (venue_id asc, timestamp desc) composite index; see
 * firestore.indexes.json.
 */
async function getVenueCheckinsSince(venueId, startMs) {
  const docs = await listVenueCheckinsSince(venueId, startMs);
  return docs.length;
}

/**
 * Returns raw check-in documents for a venue since `startMs`, ordered by
 * timestamp ascending. Used by the Phase 4 trend chart. Falls back to an
 * unordered query + client filter if the time-range query fails for any
 * reason (permissions, missing index, etc.).
 */
async function listVenueCheckinsSince(venueId, startMs) {
  const f = getFS();
  if (!f || !db) return [];
  const sinceMs = typeof startMs === 'number'
    ? startMs
    : new Date(new Date().toDateString()).getTime(); // midnight local
  try {
    const q = f.query(
      f.collection(db, 'checkins'),
      f.where('venue_id', '==', venueId),
      f.where('timestamp', '>=', new Date(sinceMs)),
      f.orderBy('timestamp', 'asc')
    );
    const snap = await f.getDocs(q);
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn('listVenueCheckinsSince fallback:', err);
    const q = f.query(
      f.collection(db, 'checkins'),
      f.where('venue_id', '==', venueId)
    );
    const snap = await f.getDocs(q);
    const out = [];
    snap.forEach(doc => {
      const data = doc.data();
      const ts = data.timestamp;
      const ms = ts && typeof ts.toMillis === 'function' ? ts.toMillis() : 0;
      if (ms >= sinceMs) out.push({ id: doc.id, ...data });
    });
    out.sort((a, b) => {
      const am = a.timestamp && a.timestamp.toMillis ? a.timestamp.toMillis() : 0;
      const bm = b.timestamp && b.timestamp.toMillis ? b.timestamp.toMillis() : 0;
      return am - bm;
    });
    return out;
  }
}

/**
 * Realtime listener for a single venue document.
 * Used by the Venue Detail page so occupancy numbers update live as
 * people check in/out.
 */
function subscribeToVenue(venueId, callback) {
  const f = getFS();
  if (!f || !db) return () => {};

  const venueRef = f.doc(db, 'venues', venueId);
  return f.onSnapshot(venueRef, (snapshot) => {
    if (snapshot.exists()) {
      callback({ id: snapshot.id, ...snapshot.data() });
    }
  }, (error) => {
    console.error('Error subscribing to venue:', error);
  });
}

// ========== Check-in Operations ==========

/**
 * Check the signed-in user in at a venue.
 *
 * Flow:
 *   1. Refuse if they already have an active check-in here.
 *   2. Refuse if the venue doesn't exist (stops ghost check-ins from a
 *      stale bookmark).
 *   3. Create a `checkins` document with `checked_out: false`.
 *   4. Bump the user's lifetime counter.
 *   5. Recompute the venue's occupancy / status.
 *
 * Steps 3-5 happen sequentially rather than in a Firestore transaction
 * because the security rules already enforce the invariants we care
 * about (one active check-in per user per venue, matching user_id).
 */
async function checkIn(userId, venueId) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');

  // Check for existing active check-in
  const q = f.query(
    f.collection(db, 'checkins'), 
    f.where('user_id', '==', userId), 
    f.where('venue_id', '==', venueId), 
    f.where('checked_out', '==', false)
  );
  const existing = await f.getDocs(q);
  
  if (!existing.empty) {
    throw new Error('Already checked in at this venue');
  }
  
  // Verify venue exists
  const venue = await getVenue(venueId);
  if (!venue) {
    throw new Error('Venue not found');
  }
  
  // Create check-in
  await f.addDoc(f.collection(db, 'checkins'), {
    user_id: userId,
    venue_id: venueId,
    timestamp: f.serverTimestamp(),
    checked_out: false
  });
  
  // Update user stats
  await updateUserCheckins(userId, 1);
  
  // Update venue occupancy
  await updateVenueOccupancy(venueId);
}

/**
 * Check the signed-in user out of the most recent active session at a
 * venue. Marks `checked_out: true` rather than deleting the record so
 * historical data survives for analytics.
 */
async function checkOut(userId, venueId) {
  const f = getFS();
  if (!f || !db) throw new Error('API not initialized');

  const q = f.query(
    f.collection(db, 'checkins'), 
    f.where('user_id', '==', userId), 
    f.where('venue_id', '==', venueId), 
    f.where('checked_out', '==', false), 
    f.orderBy('timestamp', 'desc'), 
    f.limit(1)
  );
  const snap = await f.getDocs(q);
  
  if (snap.empty) {
    throw new Error('Not checked in at this venue');
  }
  
  const docRef = snap.docs[0].ref;
  await f.updateDoc(docRef, { 
    checked_out: true, 
    checkout_time: f.serverTimestamp() 
  });
  
  await updateVenueOccupancy(venueId);
}

/** Listen for the `limitCount` most recent check-ins at a single venue.
 *  Used by the Venue Detail page to show "X people checked in here". */
function subscribeToCheckins(venueId, callback, limitCount = 10) {
  const f = getFS();
  if (!f || !db) return () => {};

  const q = f.query(
    f.collection(db, 'checkins'),
    f.where('venue_id', '==', venueId),
    f.orderBy('timestamp', 'desc'),
    f.limit(limitCount)
  );
  return f.onSnapshot(q, (snapshot) => {
    const checkins = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    callback(checkins);
  }, (error) => {
    console.error('Error subscribing to checkins:', error);
  });
}

/** Global "who's doing what right now" feed. Shown on the Dashboard
 *  sidebar so users can see activity across every venue. */
function subscribeToActivityFeed(callback, limitCount = 20) {
  const f = getFS();
  if (!f || !db) return () => {};

  const q = f.query(
    f.collection(db, 'checkins'),
    f.orderBy('timestamp', 'desc'),
    f.limit(limitCount)
  );
  return f.onSnapshot(q, (snapshot) => {
    const activities = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    callback(activities);
  }, (error) => {
    console.error('Error subscribing to activity feed:', error);
  });
}

/** Top `limitCount` users by `total_checkins`. Powers the Leaderboard
 *  widget on the Dashboard sidebar. */
function subscribeToLeaderboard(callback, limitCount = 5) {
  const f = getFS();
  if (!f || !db) return () => {};

  const q = f.query(
    f.collection(db, 'users'),
    f.orderBy('total_checkins', 'desc'),
    f.limit(limitCount)
  );
  return f.onSnapshot(q, (snapshot) => {
    const leaders = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    callback(leaders);
  }, (error) => {
    console.error('Error subscribing to leaderboard:', error);
  });
}

// ========== Analytics Operations ==========

/**
 * One-shot fetch of the signed-in user's last `limitCount` check-ins,
 * newest first. Used by the Analytics page for the "recent history"
 * table. Requires a (user_id ASC, timestamp DESC) composite index —
 * declared in `firestore.indexes.json`.
 */
async function getUserActivity(userId, limitCount = 20) {
  const f = getFS();
  if (!f || !db) return [];

  const q = f.query(
    f.collection(db, 'checkins'),
    f.where('user_id', '==', userId),
    f.orderBy('timestamp', 'desc'),
    f.limit(limitCount)
  );
  const snap = await f.getDocs(q);
  return snap.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
}

/**
 * Realtime version of getUserActivity. Fires `callback(activities)` every
 * time the signed-in user's recent check-ins change, so the Profile page's
 * "Recent Activity" list updates live (e.g. when the user checks in from
 * another tab). Returns an unsubscribe function.
 *
 * Uses the (user_id ASC, timestamp DESC) composite index.
 */
function subscribeToUserActivity(userId, callback, limitCount = 20) {
  const f = getFS();
  if (!f || !db || !userId) { callback([]); return () => {}; }

  const q = f.query(
    f.collection(db, 'checkins'),
    f.where('user_id', '==', userId),
    f.orderBy('timestamp', 'desc'),
    f.limit(limitCount)
  );
  return f.onSnapshot(q, (snapshot) => {
    const activities = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    }));
    callback(activities);
  }, (error) => {
    console.error('Error subscribing to user activity:', error);
    callback([]);
  });
}

/**
 * Evict every entry from the in-memory `userCache`.
 * Called after sign-out (so the next user doesn't see the previous
 * user's data) and after any profile mutation.
 */
function clearCache() {
  userCache = {};
}

// Export API
if (typeof window !== 'undefined') {
  window.api = {
    init: initAPI,
    getUserData,
    createUserProfile,
    completeOnboarding,
    isOnboarded,
    getVenue,
    subscribeToVenues,
    subscribeToVenue,
    createVenue,
    updateVenue,
    deleteVenue,
    claimVenue,
    subscribeToOwnerVenues,
    getVenueCheckinsSince,
    listVenueCheckinsSince,
    updateVenueOccupancy,
    checkIn,
    checkOut,
    subscribeToCheckins,
    subscribeToActivityFeed,
    subscribeToLeaderboard,
    getUserActivity,
    subscribeToUserActivity,
    subscribeToVenueReviews,
    submitReview,
    deleteReview,
    clearCache
  };
}

