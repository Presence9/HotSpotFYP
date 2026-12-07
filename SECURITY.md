# Security Notes

HotSpot is an academic prototype, not a production-ready service. The following items should be addressed before using it with real venues or personal data.

## Findings from the current repository

### 1. Occupancy updates are not restricted to the check-in owner

In `firebase/firestore.rules`, any authenticated user can update a venue when the changed fields are limited to `occupancy`, `current_checkins`, `status`, and `last_updated`. The rules do not verify that the user has an active check-in for that venue or that the counters are mathematically consistent.

**Impact:** a signed-in user could potentially manipulate live occupancy values directly through the client SDK.

**Recommended fix:** route check-in/check-out through a trusted Cloud Function or authenticated backend. Derive occupancy from validated active check-in records in a transaction rather than accepting client-supplied counter values.

### 2. Optional Flask API uses privileged Firebase Admin credentials

The Flask service initialises the Firebase Admin SDK, which bypasses Firestore security rules. The inspected routes for venue and user data do not show caller authentication or role-based authorisation. CORS is enabled globally.

**Impact:** if this API is exposed publicly with valid service-account credentials, callers may be able to access or modify data through endpoints that bypass Firestore rules.

**Recommended fix:** add Firebase ID-token verification and role-based authorisation to every protected route, restrict CORS to known origins, and do not expose admin/debug endpoints publicly. Keep the service-account JSON outside version control.

### 3. Client-side API configuration must be restricted

The frontend configuration contains Firebase web configuration and a Google Maps API key. Firebase web configuration is expected to be present in a browser app and is not a substitute for database security. The Google Maps key should be restricted in Google Cloud Console to the required APIs and approved HTTP referrers.

**Recommended fix:** review key restrictions and usage quotas, and rotate any key that has been exposed beyond its intended scope.

## Before a public deployment

- [ ] Replace client-controlled occupancy counters with trusted server-side transactions.
- [ ] Authenticate Flask requests using Firebase ID tokens.
- [ ] Add authorisation checks for business-owner and admin operations.
- [ ] Restrict CORS to the deployed frontend origin.
- [ ] Restrict the Google Maps key by API and HTTP referrer.
- [ ] Enable Firebase App Check and review Firestore rules with the emulator.
- [ ] Avoid using real personal data in demo or seed environments.

These notes are a code-level review of the repository files, not a penetration test or a guarantee that every vulnerability has been identified.
