/**
 * Page Loaders and Content Management
 * ===================================
 *
 * One file per SPA page quickly gets unwieldy, so every page except the
 * Dashboard (owned by `map.js`) lives here. Each page has a
 * `loadXxx()` entry point that the router calls on navigation.
 *
 * Lifecycle
 * ---------
 * Every page function is expected to:
 *   1. Call `clearSubscriptions()` first to tear down any listeners
 *      from the previous page.
 *   2. Render a skeleton immediately so the UI feels fast.
 *   3. Either call one-shot `get…()` helpers or start a real-time
 *      `subscribeTo…()` listener. In the latter case the returned
 *      unsubscribe function is pushed into `currentSubscriptions` so
 *      the next `clearSubscriptions()` cleans it up.
 *
 * Why a shared `currentSubscriptions` array?
 *   Firestore listeners are easy to leak — if we forget to unsubscribe
 *   when the user navigates away, the callback keeps firing against a
 *   DOM that no longer exists. Funnelling every listener through this
 *   array means there's one place to audit and one place to clean up.
 */

/** Active Firestore unsubscribe callbacks for the current page. */
let currentSubscriptions = [];

/**
 * Tear down every listener / timer started by the previous page.
 * Always called at the top of each page loader so we never double-
 * subscribe or leak an `onSnapshot` into a destroyed DOM.
 */
function clearSubscriptions() {
  currentSubscriptions.forEach(unsub => {
    if (typeof unsub === 'function') unsub();
  });
  currentSubscriptions = [];
  // Phase 3: also tear down any owner-venues listener that may be live.
  if (typeof myVenuesUnsub === 'function') {
    myVenuesUnsub();
    myVenuesUnsub = null;
  }
  // Phase 5: cancel pending chart refresh timers so a debounced refresh
  // doesn't fire against a page that's already been navigated away from.
  if (typeof venueTrendRefreshTimer !== 'undefined' && venueTrendRefreshTimer) {
    clearTimeout(venueTrendRefreshTimer);
    venueTrendRefreshTimer = null;
  }
  if (analyticsChart) {
    try { analyticsChart.destroy(); } catch (_) {}
    analyticsChart = null;
  }
}

let analyticsChart = null;

// ========== Venue Detail Page ==========

/**
 * Render the "/venue/:id" page.
 *
 * Opens two real-time listeners:
 *   * `subscribeToVenue` — keeps the header stats (occupancy, status,
 *     capacity) live as people check in/out.
 *   * `subscribeToCheckins` — updates the "people currently here" list.
 *
 * Also bootstraps the review section via `reviews.js`. Consumer
 * accounts see check-in / check-out buttons; business accounts see a
 * "Claim this venue" or owner-controls section instead.
 */
async function loadVenueDetail(venueId) {
  clearSubscriptions();
  
  const titleEl = document.getElementById('venue-detail-title');
  const mainInfoEl = document.getElementById('venue-main-info');
  const statsEl = document.getElementById('venue-stats-content');
  const checkinsEl = document.getElementById('venue-checkins-list');
  const loadingEl = document.getElementById('venue-loading');
  
  // Show skeleton
  if (mainInfoEl) {
    mainInfoEl.innerHTML = `
      <div class="skeleton-venue-card">
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text" style="margin-top: 20px;"></div>
        <div class="skeleton skeleton-text short"></div>
        <div class="skeleton skeleton-text medium"></div>
      </div>
    `;
  }
  
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="skeleton-stat">
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text"></div>
      </div>
      <div class="skeleton-stat">
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text"></div>
      </div>
      <div class="skeleton-stat">
        <div class="skeleton skeleton-title"></div>
        <div class="skeleton skeleton-text"></div>
      </div>
    `;
  }
  
  if (checkinsEl) {
    checkinsEl.innerHTML = Array(5).fill(0).map(() => `
      <li class="skeleton-list-item">
        <div class="skeleton skeleton-avatar"></div>
        <div style="flex: 1;">
          <div class="skeleton skeleton-text"></div>
          <div class="skeleton skeleton-text short" style="margin-top: 8px;"></div>
        </div>
      </li>
    `).join('');
  }
  
  try {
    // Subscribe to real-time venue updates
    const unsubscribeVenue = window.api.subscribeToVenue(venueId, (venueData) => {
      updateVenueDetailContent(venueData, titleEl, mainInfoEl, statsEl);
      // Let the reviews module know the venue data has refreshed so it
      // can recompute the "is the signed-in user the owner?" gate.
      const reviewsEl = document.getElementById('venue-reviews-content');
      if (reviewsEl && window.reviews) {
        window.reviews.mount(venueId, venueData, reviewsEl);
      }
    });
    currentSubscriptions.push(unsubscribeVenue);

    // Tear down the reviews subscription when we leave this venue.
    currentSubscriptions.push(() => {
      if (window.reviews) window.reviews.unmount();
    });

    
    // Subscribe to real-time check-ins. Each tick updates the recent-check-ins
    // list AND kicks a debounced trend-chart rebuild for owners.
    const unsubscribeCheckins = window.api.subscribeToCheckins(venueId, async (checkins) => {
      await updateVenueCheckins(checkins, checkinsEl);
      requestVenueTrendRefresh(venueId);
    }, 10);
    currentSubscriptions.push(unsubscribeCheckins);
    
    // Initial load
    const venue = await window.api.getVenue(venueId);
    if (!venue) {
      window.utils.showToast('error', 'Not Found', 'Venue not found.');
      if (window.router) window.router.navigate('/dashboard');
      return;
    }
    
    updateVenueDetailContent(venue, titleEl, mainInfoEl, statsEl);
    
  } catch (error) {
    console.error('Error loading venue:', error);
    window.utils.showToast('error', 'Error', 'Failed to load venue details.');
    if (mainInfoEl) mainInfoEl.innerHTML = '<p style="color: var(--text-light);">Failed to load venue details.</p>';
  } finally {
    if (loadingEl) loadingEl.style.display = 'none';
  }
}

function updateVenueDetailContent(venueData, titleEl, mainInfoEl, statsEl) {
  const occupancy = venueData.occupancy || 0;
  const status = venueData.status || (occupancy < 40 ? 'Quiet' : occupancy < 70 ? 'Moderate' : occupancy < 90 ? 'Busy' : 'Full');
  const statusColors = {
    'Quiet': '#10b981',
    'Moderate': '#eab308',
    'Busy': '#f59e0b',
    'Full': '#ef4444'
  };
  
  if (titleEl) titleEl.textContent = window.utils.escapeHtml(venueData.name || 'Venue Details');
  
  if (mainInfoEl) {
    // Figure out which actions the signed-in user is entitled to.
    const user = window.auth && window.auth.currentUser;
    const myUid = user ? user.uid : null;
    const ownerUid = venueData.owner_uid || null;
    const isOwner = !!myUid && !!ownerUid && ownerUid === myUid;
    const isBusiness = window.utils.isBusinessAccount();
    const isUnowned = !ownerUid;

    const shareButton = navigator.share
      ? `<button class="secondary" onclick="shareVenue('${venueData.id}', '${window.utils.escapeHtml(venueData.name)}')">Share</button>`
      : '';

    // Star / unstar button. Any signed-in user (consumer or business) can
    // favorite a venue — including owners favoriting their own venues.
    const isFavorited = !!(window.favorites && window.favorites.isFavorited(venueData.id));
    const favButton = myUid
      ? `<button class="secondary venue-detail-fav ${isFavorited ? 'is-favorited' : ''}"
                 data-venue-action="favorite"
                 aria-pressed="${isFavorited}"
                 aria-label="${isFavorited ? 'Remove from favorites' : 'Add to favorites'}">
           ${isFavorited ? '★ Favorited' : '☆ Favorite'}
         </button>`
      : '';

    let actionsHtml = '';
    if (isOwner) {
      actionsHtml = `
        <div class="venue-role-note venue-role-note--info">You own this venue. Use Edit to update its details.</div>
        <button class="primary" data-venue-action="edit">Edit</button>
        <button class="danger" data-venue-action="delete">Delete</button>
        ${favButton}
        ${shareButton}
      `;
    } else if (isBusiness && isUnowned) {
      actionsHtml = `
        <div class="venue-role-note venue-role-note--info">This venue hasn't been claimed yet. Claim it to manage its listing.</div>
        <button class="primary" data-venue-action="claim">Claim this venue</button>
        ${favButton}
        ${shareButton}
      `;
    } else if (isBusiness) {
      actionsHtml = `
        <div class="venue-role-note">Business accounts can't check in. You don't own this venue either.</div>
        ${favButton}
        ${shareButton}
      `;
    } else {
      actionsHtml = `
        <button class="success" onclick="checkInVenue('${venueData.id}')">Check In</button>
        <button class="secondary" onclick="checkOutVenue('${venueData.id}')">Check Out</button>
        ${favButton}
        ${shareButton}
      `;
    }

    mainInfoEl.innerHTML = `
      <h3>${window.utils.escapeHtml(venueData.name || 'Venue')}</h3>
      <div style="display: grid; gap: 16px; margin-top: 20px;">
        <div><strong>Type:</strong> ${window.utils.escapeHtml(venueData.type || 'Venue')}</div>
        <div><strong>Status:</strong> <span style="color: ${statusColors[status]}; font-weight: 600;">${status}</span></div>
        <div><strong>Occupancy:</strong> ${occupancy}%</div>
        <div><strong>People here:</strong> ${venueData.current_checkins || 0} / ${venueData.capacity || 100}</div>
        ${venueData.location ? `<div><strong>Location:</strong> ${venueData.location.lat.toFixed(4)}, ${venueData.location.lng.toFixed(4)}</div>` : ''}
      </div>
      <div class="venue-detail-actions" style="margin-top: 24px; display: flex; gap: 12px; flex-wrap: wrap; align-items: center;">
        ${actionsHtml}
      </div>
    `;

    // Wire up role-gated action buttons. onclick= handles check-in/out already;
    // here we only attach to the Phase 4 owner/claim actions via delegation.
    const actionsRoot = mainInfoEl.querySelector('.venue-detail-actions');
    if (actionsRoot) {
      actionsRoot.onclick = (evt) => {
        const btn = evt.target.closest('button[data-venue-action]');
        if (!btn) return;
        const action = btn.dataset.venueAction;
        if (action === 'edit' && window.pages.showVenueFormModal) {
          window.pages.showVenueFormModal({ mode: 'edit', venue: venueData });
        } else if (action === 'delete' && window.pages.confirmAndDeleteVenue) {
          window.pages.confirmAndDeleteVenue(venueData, () => {
            // After delete, bounce owners back to My Venues.
            if (window.router) window.router.navigate('/my-venues');
          });
        } else if (action === 'claim') {
          handleClaimVenue(venueData, btn);
        } else if (action === 'favorite' && window.favorites) {
          window.favorites.toggle(venueData.id, venueData).then(() => {
            // Re-render to flip the star label. The venue listener will
            // already fire, but this keeps the UI snappy.
            updateVenueDetailContent(venueData, titleEl, mainInfoEl, statsEl);
          });
        }
      };
    }

    // Update the trend card visibility/content based on role.
    updateVenueTrendCard(venueData, isOwner);
  }
  
  if (statsEl) {
    statsEl.innerHTML = `
      <div class="stat-item">
        <div class="stat-value">${occupancy}%</div>
        <div class="stat-label">Occupancy</div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${venueData.current_checkins || 0}</div>
        <div class="stat-label">Current Visitors</div>
      </div>
      <div class="stat-item">
        <div class="stat-value">${venueData.capacity || 100}</div>
        <div class="stat-label">Capacity</div>
      </div>
    `;
  }
}

async function updateVenueCheckins(checkins, checkinsEl) {
  if (!checkinsEl) return;
  
  checkinsEl.innerHTML = '';
  
  if (checkins.length === 0) {
    checkinsEl.innerHTML = '<li style="color: var(--text-light); padding: 20px; text-align: center;">No recent check-ins</li>';
    return;
  }
  
  for (const checkin of checkins) {
    const userData = await window.api.getUserData(checkin.user_id);
    const when = checkin.timestamp && checkin.timestamp.toDate ? window.utils.timeSince(checkin.timestamp.toDate()) : 'just now';
    const action = checkin.checked_out ? 'checked out' : 'checked in';
    
    const li = document.createElement('li');
    li.className = 'activity-item';
    const checkinName = userData.display_name || userData.email || 'User';
    const checkinFallback = window.utils.defaultAvatar(32, checkinName);
    const checkinSrc = userData.avatar_url || checkinFallback;
    li.innerHTML = `
      <img src="${checkinSrc}"
           class="activity-avatar"
           alt="${window.utils.escapeHtml(checkinName)}"
           data-fallback="${checkinFallback}"
           onerror="this.onerror=null;this.src=this.dataset.fallback;">
      <div class="activity-content">
        <div>
          <span class="activity-user">${window.utils.escapeHtml(userData.display_name || 'User')}</span>
          <span class="activity-action"> ${action}</span>
        </div>
        <div class="activity-time">${when}</div>
      </div>
    `;
    checkinsEl.appendChild(li);
  }
}

// ========== Profile Page ==========
/**
 * Render the Profile page.
 *
 * Uses `subscribeToUserActivity` (rather than `subscribeToActivityFeed`
 * + client-side filtering) so the "Recent Activity" list hits a
 * server-side composite index and returns only the signed-in user's
 * check-ins. That keeps the query cheap even as the global feed grows.
 */
async function loadProfile(auth) {
  clearSubscriptions();
  
  const user = auth.currentUser;
  if (!user) return;
  
  const profileInfoEl = document.getElementById('profile-info');
  const profileStatsEl = document.getElementById('profile-stats-content');
  const profileHistoryEl = document.getElementById('profile-history-list');
  
  // Show skeletons
  if (profileInfoEl) {
    profileInfoEl.innerHTML = `
      <div style="display: flex; align-items: center; gap: 20px;">
        <div class="skeleton skeleton-avatar" style="width: 100px; height: 100px;"></div>
        <div style="flex: 1;">
          <div class="skeleton skeleton-title"></div>
          <div class="skeleton skeleton-text short" style="margin-top: 12px;"></div>
        </div>
      </div>
    `;
  }
  
  try {
    const userData = await window.api.getUserData(user.uid);
    const profileDisplayName =
      userData.display_name && userData.display_name !== 'Unknown User'
        ? userData.display_name
        : (user.displayName || user.email || 'User');
    const profileFallback = window.utils.defaultAvatar(100, profileDisplayName);
    const profileAvatar =
      userData.avatar_url || user.photoURL || profileFallback;

    if (profileInfoEl) {
      profileInfoEl.innerHTML = `
        <div style="display: flex; align-items: center; gap: 20px; margin-bottom: 24px;">
          <img src="${profileAvatar.replace(/"/g, '&quot;')}"
               style="width: 100px; height: 100px; border-radius: 50%; border: 3px solid var(--primary);"
               alt="${window.utils.escapeHtml(profileDisplayName)}"
               data-fallback="${profileFallback}"
               onerror="this.onerror=null;this.src=this.dataset.fallback;">
          <div>
            <h3 style="margin: 0 0 8px 0; font-size: 24px;">${window.utils.escapeHtml(profileDisplayName)}</h3>
            <p style="margin: 0; color: var(--text-light);">${window.utils.escapeHtml(user.email)}</p>
          </div>
        </div>
      `;
    }
    
    if (profileStatsEl) {
      profileStatsEl.innerHTML = `
        <div class="stat-item">
          <div class="stat-value">${userData.total_checkins || 0}</div>
          <div class="stat-label">Total Check-ins</div>
        </div>
      `;
    }

    // Subscribe to THIS user's recent check-ins directly (server-side
    // filter). Previously this filtered the global activity feed client
    // side, which meant a busy DB would push the user's own rows out of
    // the top-20 and the list would look empty.
    const unsubscribe = window.api.subscribeToUserActivity(user.uid, async (userActivities) => {
      await updateProfileHistory(userActivities, profileHistoryEl);
    }, 20);
    currentSubscriptions.push(unsubscribe);
    
  } catch (error) {
    console.error('Error loading profile:', error);
    window.utils.showToast('error', 'Error', 'Failed to load profile.');
  }
}

async function updateProfileHistory(activities, profileHistoryEl) {
  if (!profileHistoryEl) return;
  
  profileHistoryEl.innerHTML = '';
  
  if (activities.length === 0) {
    profileHistoryEl.innerHTML = '<li style="color: var(--text-light); padding: 20px; text-align: center;">No activity yet</li>';
    return;
  }
  
  for (const activity of activities) {
    const venue = await window.api.getVenue(activity.venue_id);
    const venueName = venue ? venue.name : activity.venue_id;
    const when = activity.timestamp && activity.timestamp.toDate ? window.utils.timeSince(activity.timestamp.toDate()) : 'just now';
    const action = activity.checked_out ? 'checked out of' : 'checked into';
    
    const li = document.createElement('li');
    li.className = 'activity-item';
    li.innerHTML = `
      <div class="activity-content">
        <div>
          <span class="activity-action">${action}</span>
          <span class="activity-venue"> ${window.utils.escapeHtml(venueName)}</span>
        </div>
        <div class="activity-time">${when}</div>
      </div>
    `;
    profileHistoryEl.appendChild(li);
  }
}

// ========== Settings Page ==========
/**
 * Render the Settings page.
 *
 * Currently exposes account info, theme preference, and the
 * "Switch to business" action for consumer accounts. The upgrade path
 * reuses the onboarding modal (see `handleSwitchToBusiness` below) so
 * there's a single code path for collecting business details.
 */
function loadSettings(auth) {
  const accountEl = document.getElementById('settings-account');
  const user = auth.currentUser;

  if (!accountEl || !user) return;

  renderAccountSettings(accountEl, user);
}

function renderAccountSettings(accountEl, user) {
  const isBusiness = window.utils && window.utils.isBusinessAccount && window.utils.isBusinessAccount();
  const roleLabel = isBusiness ? 'Business' : 'Visitor';
  const roleHint = isBusiness
    ? 'You can manage venues and see their analytics.'
    : 'You can check into venues and track your activity.';

  // Only offer the upgrade path to consumers. Downgrading business → consumer
  // intentionally isn't exposed here: businesses may own venues whose data
  // would be orphaned, and handling that correctly is a bigger change.
  const upgradeBtn = isBusiness
    ? ''
    : `<button type="button" id="switch-to-business-btn" class="primary">Switch to business</button>`;

  accountEl.innerHTML = `
    <div class="settings-item">
      <div>
        <label>Email</label>
        <p style="margin: 4px 0 0 0; color: var(--text-light); font-size: 14px;">${window.utils.escapeHtml(user.email)}</p>
      </div>
    </div>
    <div class="settings-item">
      <div>
        <label>Display Name</label>
        <p style="margin: 4px 0 0 0; color: var(--text-light); font-size: 14px;">${window.utils.escapeHtml(user.displayName || 'Not set')}</p>
      </div>
    </div>
    <div class="settings-item">
      <div>
        <label>Account type</label>
        <p style="margin: 4px 0 0 0; color: var(--text-light); font-size: 14px;">
          <strong>${roleLabel}</strong> — ${roleHint}
        </p>
      </div>
      ${upgradeBtn}
    </div>
  `;

  const btn = accountEl.querySelector('#switch-to-business-btn');
  if (btn) {
    btn.addEventListener('click', () => handleSwitchToBusiness(user, accountEl));
  }
}

/**
 * Upgrade a signed-in consumer account to a business account.
 *
 * Re-opens the onboarding modal forced onto the business step so we
 * can collect the same info a brand-new business would provide, then
 * calls `completeOnboarding(..., 'business', info)` which in turn
 * triggers `syncRoleSpecificNav()` to reveal the "My Venues" link.
 */
async function handleSwitchToBusiness(user, accountEl) {
  const choice = await showOnboardingModal({ startOnBusinessStep: true });
  // User cancelled via the Back button — no-op.
  if (!choice || choice.role !== 'business') return;

  try {
    await window.api.completeOnboarding(user.uid, 'business', choice.businessInfo);

    // Refresh the in-memory user snapshot so isBusinessAccount() and the
    // rest of the UI see the new role immediately.
    if (window.api.clearCache) window.api.clearCache();
    const fresh = await window.api.getUserData(user.uid);
    window.currentUserData = fresh || null;

    // Show the business-only nav links ("My Venues", etc.).
    if (typeof window.syncRoleSpecificNav === 'function') {
      window.syncRoleSpecificNav();
    }

    // Re-render the Settings section so the button disappears and the
    // role label flips to "Business".
    renderAccountSettings(accountEl, user);

    window.utils.showToast(
      'success',
      'Account upgraded',
      'You now have a business account. Head to "My Venues" to add your first venue.'
    );
  } catch (err) {
    console.error('Switch to business failed:', err);
    window.utils.showToast(
      'error',
      'Switch failed',
      (err && err.message) ? err.message : 'Please try again.'
    );
  }
}

// ========== Analytics Page ==========
// Simple weekly rollup for the signed-in user: 3 stat tiles + one
// check-ins-per-day bar chart over the last 7 days.

/**
 * Render the Analytics page for the signed-in user.
 *
 * Consumers see their personal check-in history and a summary chart
 * over the last N days. Business owners see owner-centric stats via
 * the My Venues page instead — this function deliberately stays user-
 * scoped so it works for both roles.
 *
 * Surfaces missing-index errors with an actionable message because
 * (during development) composite indexes can take a few minutes to
 * build after a deploy.
 */
async function loadAnalytics() {
  clearSubscriptions();

  const user = window.auth && window.auth.currentUser;
  const statCheckins = document.getElementById('analytics-stat-checkins');
  const statVenues = document.getElementById('analytics-stat-venues');
  const statFavorite = document.getElementById('analytics-stat-favorite');
  const chartCanvas = document.getElementById('analytics-chart-canvas');
  const chartEmpty = document.getElementById('analytics-chart-empty');

  if (!user) {
    if (statCheckins) statCheckins.textContent = '–';
    if (statVenues) statVenues.textContent = '–';
    if (statFavorite) statFavorite.textContent = 'Sign in to view';
    renderAnalyticsHeatmap([]);
    return;
  }

  let rows = [];
  try {
    rows = await window.api.getUserActivity(user.uid, 500);
  } catch (err) {
    console.error('loadAnalytics: getUserActivity failed', err);
    if (statCheckins) statCheckins.textContent = '!';
    if (statVenues) statVenues.textContent = '!';
    if (statFavorite) statFavorite.textContent = 'Error';
    if (chartCanvas) chartCanvas.style.display = 'none';
    if (chartEmpty) {
      chartEmpty.style.display = '';
      chartEmpty.textContent = 'Could not load analytics. Check the browser console.';
    }
    renderAnalyticsHeatmap([]);

    // Firestore throws FAILED_PRECONDITION when a composite index is
    // missing. Surface a more actionable message in that case.
    const msg = (err && err.message) || '';
    const isIndexError =
      (err && err.code === 'failed-precondition') ||
      msg.toLowerCase().includes('requires an index');
    window.utils.showToast(
      'error',
      'Analytics failed',
      isIndexError
        ? 'A Firestore index is missing. See the browser console for the one-click creation link.'
        : 'Could not load your check-in history. Please try again.'
    );
    return;
  }

  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;

  const recent = rows.filter(r => {
    const ts = r.timestamp && typeof r.timestamp.toMillis === 'function'
      ? r.timestamp.toMillis()
      : (r.timestamp instanceof Date ? r.timestamp.getTime() : 0);
    return ts >= weekAgo;
  });

  const venueCounts = {};
  for (const r of recent) {
    if (r.venue_id) venueCounts[r.venue_id] = (venueCounts[r.venue_id] || 0) + 1;
  }
  const uniqueVenues = Object.keys(venueCounts).length;

  let topVenueName = '—';
  let topVenueCount = 0;
  for (const [vid, count] of Object.entries(venueCounts)) {
    if (count > topVenueCount) {
      topVenueCount = count;
      topVenueName = vid;
    }
  }
  if (topVenueName !== '—') {
    try {
      const v = await window.api.getVenue(topVenueName);
      if (v && v.name) topVenueName = v.name;
    } catch (_) { /* fall back to id */ }
  }

  if (statCheckins) statCheckins.textContent = String(recent.length);
  if (statVenues) statVenues.textContent = String(uniqueVenues);
  if (statFavorite) statFavorite.textContent = topVenueName;

  const dayLabels = [];
  const dayCounts = new Array(7).fill(0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    dayLabels.push(d.toLocaleDateString(undefined, { weekday: 'short' }));
  }
  for (const r of recent) {
    const ts = r.timestamp && typeof r.timestamp.toMillis === 'function'
      ? r.timestamp.toMillis()
      : (r.timestamp instanceof Date ? r.timestamp.getTime() : 0);
    if (!ts) continue;
    const daysAgo = Math.floor((today.getTime() - new Date(ts).setHours(0, 0, 0, 0)) / (24 * 60 * 60 * 1000));
    if (daysAgo >= 0 && daysAgo <= 6) {
      dayCounts[6 - daysAgo]++;
    }
  }

  if (analyticsChart) {
    try { analyticsChart.destroy(); } catch (_) {}
    analyticsChart = null;
  }

  const hasData = dayCounts.some(n => n > 0);
  if (chartEmpty) chartEmpty.style.display = hasData ? 'none' : '';
  if (chartCanvas) chartCanvas.style.display = hasData ? '' : 'none';

  if (hasData && chartCanvas && window.Chart) {
    analyticsChart = new window.Chart(chartCanvas.getContext('2d'), {
      type: 'bar',
      data: {
        labels: dayLabels,
        datasets: [{
          label: 'Check-ins',
          data: dayCounts,
          backgroundColor: 'rgba(37, 99, 235, 0.55)',
          borderColor: '#2563eb',
          borderWidth: 1,
          borderRadius: 6
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, ticks: { precision: 0 } }
        }
      }
    });
  }

  renderAnalyticsHeatmap(rows);
}

// Renders a simple 7 x 24 day-of-week x hour-of-day heatmap into
// #analytics-heatmap. Uses all of the user's check-ins (not just the
// last week) so a pattern has a chance to emerge. Cell shade is a blue
// opacity scale — darker = more visits at that day/hour.
function renderAnalyticsHeatmap(rows) {
  const host = document.getElementById('analytics-heatmap');
  const emptyEl = document.getElementById('analytics-heatmap-empty');
  if (!host) return;

  const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
  let max = 0;
  for (const r of rows || []) {
    const ts = r.timestamp && typeof r.timestamp.toMillis === 'function'
      ? r.timestamp.toMillis()
      : (r.timestamp instanceof Date ? r.timestamp.getTime() : 0);
    if (!ts) continue;
    const d = new Date(ts);
    // getDay(): 0=Sun..6=Sat. We want Mon..Sun order so Mon reads first.
    const jsDay = d.getDay();
    const row = (jsDay + 6) % 7;
    const hour = d.getHours();
    grid[row][hour]++;
    if (grid[row][hour] > max) max = grid[row][hour];
  }

  if (max === 0) {
    host.innerHTML = '';
    host.style.display = 'none';
    if (emptyEl) emptyEl.style.display = '';
    return;
  }
  host.style.display = '';
  if (emptyEl) emptyEl.style.display = 'none';

  const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const hourLabels = ['12a', '3a', '6a', '9a', '12p', '3p', '6p', '9p'];

  let html = '<div class="heatmap-header"><div class="heatmap-corner"></div>';
  for (let h = 0; h < 24; h++) {
    const label = (h % 3 === 0) ? hourLabels[h / 3] : '';
    html += `<div class="heatmap-hour">${label}</div>`;
  }
  html += '</div>';

  for (let r = 0; r < 7; r++) {
    html += `<div class="heatmap-row"><div class="heatmap-day">${dayLabels[r]}</div>`;
    for (let h = 0; h < 24; h++) {
      const count = grid[r][h];
      const intensity = count === 0 ? 0 : 0.15 + 0.85 * (count / max);
      const title = `${dayLabels[r]} ${h}:00 — ${count} check-in${count === 1 ? '' : 's'}`;
      html += `<div class="heatmap-cell" title="${title}" style="background: rgba(37, 99, 235, ${intensity.toFixed(2)});"></div>`;
    }
    html += '</div>';
  }

  host.innerHTML = html;
}

// Global functions for onclick handlers
window.checkInVenue = async function(venueId) {
  const user = window.auth?.currentUser;
  if (!user) {
    window.utils.showToast('warning', 'Authentication Required', 'Please sign in to check in.');
    return;
  }
  if (window.utils.isBusinessAccount()) {
    window.utils.showToast('warning', 'Not allowed', 'Business accounts can\'t check in to venues.');
    return;
  }
  try {
    window.utils.showLoading('Checking in...');
    await window.utils.handleAsyncOperation(
      () => window.api.checkIn(user.uid, venueId),
      'Check-in failed',
      2
    );
    window.utils.showToast('success', 'Checked In!', 'You\'ve checked in successfully.');
  } catch (error) {
    // Error already handled
  } finally {
    window.utils.hideLoading();
  }
};

window.checkOutVenue = async function(venueId) {
  const user = window.auth?.currentUser;
  if (!user) {
    window.utils.showToast('warning', 'Authentication Required', 'Please sign in to check out.');
    return;
  }
  if (window.utils.isBusinessAccount()) {
    window.utils.showToast('warning', 'Not allowed', 'Business accounts can\'t check out of venues.');
    return;
  }
  try {
    window.utils.showLoading('Checking out...');
    await window.utils.handleAsyncOperation(
      () => window.api.checkOut(user.uid, venueId),
      'Check-out failed',
      2
    );
    window.utils.showToast('success', 'Checked Out!', 'Thanks for visiting!');
  } catch (error) {
    // Error already handled
  } finally {
    window.utils.hideLoading();
  }
};

window.shareVenue = async function(venueId, venueName) {
  if (navigator.share) {
    try {
      await navigator.share({
        title: venueName,
        text: `Check out ${venueName} on HotSpot`,
        url: `${window.location.origin}/venue/${venueId}`
      });
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.error('Error sharing:', error);
      }
    }
  }
};

// ========== Onboarding Modal ==========
/**
 * Shows the onboarding modal and resolves with the user's role choice.
 *
 * @returns {Promise<{role: 'consumer'|'business', businessInfo?: {
 *   business_name: string, contact_email: string, website?: string
 * }}>}
 */
/**
 * Show the onboarding modal.
 *
 * @param {{ startOnBusinessStep?: boolean }} [opts]
 *   startOnBusinessStep: skip the role-picker and jump straight to the
 *   business info form. Used by the Settings "Switch to business" flow.
 *   When true, the Back button cancels the modal (resolves with null)
 *   instead of returning to the role-picker.
 * @returns {Promise<{role:'consumer'}|{role:'business',businessInfo:object}|null>}
 *   Resolves to null when the user cancels from the business-only flow.
 */
/**
 * Show the consumer/business role picker modal and, optionally, collect
 * business details on a second step.
 *
 * Returns a Promise that resolves to
 *   `{ role: 'consumer' }` or
 *   `{ role: 'business', businessInfo: {...} }`
 * so the caller can persist the choice via
 * `window.api.completeOnboarding`.
 *
 * @param {{startOnBusinessStep?: boolean, forceBusiness?: boolean}} [opts]
 *   Passing `startOnBusinessStep: true` skips straight to the business
 *   form — used by Settings when a consumer decides to upgrade.
 */
function showOnboardingModal(opts) {
  const startOnBusinessStep = !!(opts && opts.startOnBusinessStep);
  const modal = document.getElementById('onboarding-modal');
  const stepRole = document.getElementById('onboarding-step-role');
  const stepBusiness = document.getElementById('onboarding-step-business');

  if (!modal || !stepRole || !stepBusiness) {
    // Fall back gracefully: if the HTML isn't present for some reason, assume
    // consumer so the user isn't stuck on a blank screen.
    return Promise.resolve({ role: 'consumer' });
  }

  stepBusiness.reset && stepBusiness.reset();

  if (startOnBusinessStep) {
    // Pre-fill contact_email with the signed-in user's email.
    const user = window.auth && window.auth.currentUser;
    const emailInput = stepBusiness.querySelector('input[name="contact_email"]');
    if (user && user.email && emailInput && !emailInput.value) {
      emailInput.value = user.email;
    }
    stepRole.style.display = 'none';
    stepBusiness.style.display = '';
  } else {
    stepRole.style.display = '';
    stepBusiness.style.display = 'none';
  }
  modal.style.display = 'flex';
  if (startOnBusinessStep) {
    const firstInput = stepBusiness.querySelector('input');
    if (firstInput) firstInput.focus();
  }

  return new Promise((resolve) => {
    const roleButtons = stepRole.querySelectorAll('.role-tile');

    function cleanup() {
      roleButtons.forEach(btn => btn.removeEventListener('click', onRoleClick));
      stepBusiness.removeEventListener('submit', onBusinessSubmit);
      const backBtn = stepBusiness.querySelector('[data-onboarding-back]');
      if (backBtn) backBtn.removeEventListener('click', onBack);
      modal.style.display = 'none';
    }

    function onRoleClick(evt) {
      const role = evt.currentTarget.dataset.role;
      if (role === 'consumer') {
        cleanup();
        resolve({ role: 'consumer' });
        return;
      }
      if (role === 'business') {
        const user = window.auth && window.auth.currentUser;
        const emailInput = stepBusiness.querySelector('input[name="contact_email"]');
        if (user && user.email && emailInput && !emailInput.value) {
          emailInput.value = user.email;
        }
        stepRole.style.display = 'none';
        stepBusiness.style.display = '';
        const firstInput = stepBusiness.querySelector('input');
        if (firstInput) firstInput.focus();
      }
    }

    function onBack() {
      // When started on the business step (Settings upgrade flow) there's
      // no role-picker to go back to, so Back = cancel.
      if (startOnBusinessStep) {
        cleanup();
        resolve(null);
        return;
      }
      stepBusiness.style.display = 'none';
      stepRole.style.display = '';
    }

    function onBusinessSubmit(evt) {
      evt.preventDefault();
      const fd = new FormData(stepBusiness);
      const businessInfo = {
        business_name: (fd.get('business_name') || '').toString().trim(),
        contact_email: (fd.get('contact_email') || '').toString().trim(),
        website: (fd.get('website') || '').toString().trim()
      };
      if (!businessInfo.business_name || !businessInfo.contact_email) return;
      cleanup();
      resolve({ role: 'business', businessInfo });
    }

    roleButtons.forEach(btn => btn.addEventListener('click', onRoleClick));
    stepBusiness.addEventListener('submit', onBusinessSubmit);
    const backBtn = stepBusiness.querySelector('[data-onboarding-back]');
    if (backBtn) backBtn.addEventListener('click', onBack);
  });
}

// ========== My Venues (Phase 3: business owner dashboard) ==========

// Track the current subscription so we can tear it down on page leave.
let myVenuesUnsub = null;

/**
 * Render the "My Venues" page for the signed-in business owner. Subscribes
 * to Firestore for real-time updates, renders cards, wires up the
 * create/edit/delete buttons, and loads today's check-in counts per venue.
 */
/**
 * Render the "My Venues" page for business owners.
 *
 * Subscribes to `subscribeToOwnerVenues(uid)` so any change made in
 * another tab (new venue created, name edited) shows up here without
 * a reload. Each row exposes View / Edit / Delete controls plus a
 * "View on map" shortcut that centres the Dashboard map on the venue.
 */
async function loadMyVenues() {
  // Tear down any previous subscription before re-mounting.
  if (typeof myVenuesUnsub === 'function') {
    myVenuesUnsub();
    myVenuesUnsub = null;
  }

  const grid = document.getElementById('my-venues-grid');
  const empty = document.getElementById('my-venues-empty');
  const addBtn = document.getElementById('my-venues-add-btn');
  const emptyAddBtn = document.getElementById('my-venues-empty-add-btn');
  if (!grid || !empty) return;

  // Hook the Add buttons (idempotent; we remove+re-add so repeat visits work).
  const onAdd = () => showVenueFormModal({ mode: 'create' });
  if (addBtn) {
    addBtn.onclick = onAdd;
  }
  if (emptyAddBtn) {
    emptyAddBtn.onclick = onAdd;
  }

  const user = window.auth && window.auth.currentUser;
  if (!user) {
    grid.innerHTML = '';
    empty.style.display = 'block';
    return;
  }

  // Hard gate: consumers shouldn't see this page. script.js also blocks the
  // route; this is belt-and-braces in case someone bookmarks the URL.
  if (!window.utils.isBusinessAccount()) {
    grid.innerHTML = `
      <div class="my-venues-empty" style="display:block;">
        <div class="my-venues-empty-icon">🔒</div>
        <h3>Business accounts only</h3>
        <p>Switch your account to business mode in Settings to manage venues.</p>
      </div>
    `;
    empty.style.display = 'none';
    return;
  }

  // Initial skeleton while the subscription spins up.
  grid.innerHTML = Array(2).fill(0).map(() => `
    <div class="venue-owner-card">
      <div class="skeleton skeleton-title"></div>
      <div class="skeleton skeleton-text" style="margin-top: 12px;"></div>
      <div class="skeleton skeleton-text short"></div>
    </div>
  `).join('');
  empty.style.display = 'none';

  myVenuesUnsub = window.api.subscribeToOwnerVenues(user.uid, async (venues) => {
    if (!venues || venues.length === 0) {
      grid.innerHTML = '';
      empty.style.display = 'block';
      return;
    }
    empty.style.display = 'none';
    renderOwnerVenues(venues, grid);
    // Kick off per-venue "today" counts in parallel; cards update in place.
    venues.forEach(v => populateTodayCount(v.id));
  });
}

function renderOwnerVenues(venues, grid) {
  const escape = window.utils.escapeHtml;
  const colorForOccupancy = (o) => {
    if (o >= 90) return 'var(--danger, #ef4444)';
    if (o >= 70) return 'var(--warning, #f59e0b)';
    if (o >= 40) return '#eab308';
    return 'var(--success, #10b981)';
  };

  grid.innerHTML = venues.map(v => {
    const occupancy = Math.max(0, Math.min(100, Number(v.occupancy) || 0));
    const color = colorForOccupancy(occupancy);
    const typeLabel = escape(v.type || 'Venue');
    const address = v.address ? `<div class="venue-owner-meta"><span>📍 ${escape(v.address)}</span></div>` : '';

    return `
      <div class="venue-owner-card" data-venue-id="${v.id}">
        <h3>${escape(v.name || 'Untitled venue')}</h3>
        <div class="venue-owner-meta">
          <span class="chip">${typeLabel}</span>
          <span>Capacity ${v.capacity || 0}</span>
        </div>
        ${address}
        <div class="venue-owner-bar" aria-label="Current occupancy ${occupancy}%">
          <span style="width: ${occupancy}%; background: ${color};"></span>
        </div>
        <div class="venue-owner-stats">
          <div class="venue-owner-stat">
            <div class="value">${occupancy}%</div>
            <div class="label">Occupancy</div>
          </div>
          <div class="venue-owner-stat">
            <div class="value">${v.current_checkins || 0}</div>
            <div class="label">Here now</div>
          </div>
          <div class="venue-owner-stat">
            <div class="value" data-today-count="${v.id}">—</div>
            <div class="label">Today</div>
          </div>
        </div>
        <div class="venue-owner-actions">
          <button class="secondary" data-action="view" data-venue-id="${v.id}">View</button>
          <button class="secondary" data-action="map" data-venue-id="${v.id}">On map</button>
          <button class="primary" data-action="edit" data-venue-id="${v.id}">Edit</button>
          <button class="danger" data-action="delete" data-venue-id="${v.id}">Delete</button>
        </div>
      </div>
    `;
  }).join('');

  // Delegate action handlers at the grid level so we don't re-bind per card.
  grid.onclick = (evt) => {
    const btn = evt.target.closest('button[data-action]');
    if (!btn) return;
    const venueId = btn.dataset.venueId;
    const venue = venues.find(v => v.id === venueId);
    if (!venueId || !venue) return;
    const action = btn.dataset.action;
    if (action === 'view') {
      if (window.router) window.router.navigate(`/venue/${venueId}`);
    } else if (action === 'map') {
      showVenueOnMap(venueId);
    } else if (action === 'edit') {
      showVenueFormModal({ mode: 'edit', venue });
    } else if (action === 'delete') {
      confirmAndDeleteVenue(venue);
    }
  };
}

/**
 * Navigate to the map and focus on a specific venue. Because the map / its
 * marker for this venue may not be ready the instant we arrive on the
 * dashboard route (map init is async; subscribeToVenues may still be
 * hydrating allVenues), we poll briefly until both are in place before
 * calling focusVenueOnMap (which pans, zooms, and opens the info window).
 */
/**
 * Navigate to /dashboard and centre the map on `venueId`.
 *
 * The Dashboard map may not exist yet when this fires (first-ever
 * navigation to /dashboard), so we poll the `mapModule` briefly until
 * `focusVenueOnMap` is available, then call it.
 */
function showVenueOnMap(venueId) {
  if (!venueId || !window.router || !window.mapModule) return;
  window.router.navigate('/dashboard');

  const startedAt = Date.now();
  const TIMEOUT_MS = 3000;
  const POLL_MS = 80;

  const tryFocus = () => {
    const mapReady = typeof window.mapModule.getMap === 'function' && window.mapModule.getMap();
    const venueReady = window.mapModule.getVenueData && window.mapModule.getVenueData(venueId);
    if (mapReady && venueReady) {
      window.mapModule.focusVenueOnMap(venueId);
      return;
    }
    if (Date.now() - startedAt > TIMEOUT_MS) {
      window.utils.showToast(
        'warning',
        'Map not ready',
        'Could not open the venue on the map. Please try again.'
      );
      return;
    }
    setTimeout(tryFocus, POLL_MS);
  };
  setTimeout(tryFocus, POLL_MS);
}

async function populateTodayCount(venueId) {
  try {
    const count = await window.api.getVenueCheckinsSince(venueId);
    const el = document.querySelector(`[data-today-count="${venueId}"]`);
    if (el) el.textContent = String(count);
  } catch (err) {
    console.warn('populateTodayCount failed:', err);
  }
}

/**
 * Show the Create/Edit venue modal.
 *
 * @param {{ mode: 'create'|'edit', venue?: any }} opts
 */

/**
 * Shared create/edit venue modal.
 *
 * When `opts.venue` is provided the modal renders in "edit" mode and
 * calls `updateVenue`; otherwise it's "create" mode and calls
 * `createVenue`. Google Places Autocomplete is used for the address
 * field so owners don't have to hand-enter latitude / longitude.
 */
function showVenueFormModal(opts) {
  const modal = document.getElementById('venue-form-modal');
  const form = document.getElementById('venue-form');
  const title = document.getElementById('venue-form-title');
  const locate = document.getElementById('venue-form-locate');
  if (!modal || !form || !title) return;

  const mode = opts && opts.mode === 'edit' ? 'edit' : 'create';
  const venue = opts && opts.venue ? opts.venue : null;

  title.textContent = mode === 'edit' ? 'Edit venue' : 'Add venue';
  form.reset();
  // Prefill in edit mode.
  if (mode === 'edit' && venue) {
    form.elements['name'].value = venue.name || '';
    form.elements['type'].value = venue.type || 'Cafe';
    form.elements['address'].value = venue.address || '';
    form.elements['lat'].value = venue.location && venue.location.lat != null ? venue.location.lat : '';
    form.elements['lng'].value = venue.location && venue.location.lng != null ? venue.location.lng : '';
    form.elements['capacity'].value = venue.capacity || '';
  } else {
    // Sensible defaults for create.
    form.elements['type'].value = 'Cafe';
    form.elements['capacity'].value = 50;
  }

  modal.style.display = 'flex';
  setTimeout(() => {
    const firstField = form.querySelector('input[name="name"]');
    if (firstField) firstField.focus();
  }, 30);

  // Mount the Places Autocomplete web component lazily so we only pay the
  // cost (extra network + library load) when the venue form actually opens.
  mountVenuePlacesAutocomplete(form);

  const cancelBtn = form.querySelector('[data-venue-form-cancel]');
  const submitBtn = form.querySelector('[data-venue-form-submit]');

  function close() {
    modal.style.display = 'none';
    form.onsubmit = null;
    if (cancelBtn) cancelBtn.onclick = null;
    if (locate) locate.onclick = null;
  }

  if (cancelBtn) cancelBtn.onclick = close;

  if (locate) {
    locate.onclick = () => {
      if (!navigator.geolocation) {
        window.utils.showToast('error', 'Geolocation', 'Your browser does not support geolocation.');
        return;
      }
      locate.disabled = true;
      const original = locate.textContent;
      locate.textContent = 'Locating...';
      navigator.geolocation.getCurrentPosition((pos) => {
        form.elements['lat'].value = pos.coords.latitude.toFixed(5);
        form.elements['lng'].value = pos.coords.longitude.toFixed(5);
        locate.disabled = false;
        locate.textContent = original;
      }, (err) => {
        console.warn('geolocation failed:', err);
        window.utils.showToast('error', 'Geolocation', 'Could not determine your location.');
        locate.disabled = false;
        locate.textContent = original;
      }, { timeout: 10000, maximumAge: 60000 });
    };
  }

  form.onsubmit = async (evt) => {
    evt.preventDefault();
    const name = form.elements['name'].value.trim();
    const type = form.elements['type'].value;
    const address = form.elements['address'].value.trim();
    const lat = parseFloat(form.elements['lat'].value);
    const lng = parseFloat(form.elements['lng'].value);
    const capacity = parseInt(form.elements['capacity'].value, 10);

    if (!name) {
      window.utils.showToast('warning', 'Name required', 'Please enter a venue name.');
      return;
    }
    if (!isFinite(lat) || !isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      window.utils.showToast('warning', 'Location', 'Please enter a valid latitude and longitude.');
      return;
    }
    if (!Number.isInteger(capacity) || capacity < 1) {
      window.utils.showToast('warning', 'Capacity', 'Capacity must be a whole number of 1 or more.');
      return;
    }
    try {
      submitBtn.disabled = true;
      if (mode === 'edit' && venue) {
        await window.api.updateVenue(venue.id, {
          name, type, address,
          location: { lat, lng },
          capacity
        });
        window.utils.showToast('success', 'Venue updated', `${name} has been saved.`);
      } else {
        const user = window.auth && window.auth.currentUser;
        if (!user) throw new Error('Not signed in');
        await window.api.createVenue(user.uid, {
          name, type, address,
          location: { lat, lng },
          capacity
        });
        window.utils.showToast('success', 'Venue created', `${name} is now live on the map.`);
      }
      close();
    } catch (err) {
      console.error('Venue save failed:', err);
      window.utils.showToast('error', 'Save failed', err && err.message ? err.message : 'Please try again.');
    } finally {
      submitBtn.disabled = false;
    }
  };
}

// ========== Places Autocomplete (Phase 5) ==========

let placesAutocompletePromise = null;

/**
 * Lazily import the Google Maps "places" library and return its
 * PlaceAutocompleteElement constructor. We cache the promise so repeat
 * opens of the venue form don't re-import.
 */
function loadPlaceAutocompleteElement() {
  if (placesAutocompletePromise) return placesAutocompletePromise;
  placesAutocompletePromise = (async () => {
    if (!window.google || !window.google.maps || typeof window.google.maps.importLibrary !== 'function') {
      throw new Error('Google Maps is not ready yet');
    }
    const placesLib = await window.google.maps.importLibrary('places');
    if (!placesLib || !placesLib.PlaceAutocompleteElement) {
      throw new Error('PlaceAutocompleteElement unavailable');
    }
    return placesLib.PlaceAutocompleteElement;
  })();
  return placesAutocompletePromise;
}

/**
 * Insert a <gmp-place-autocomplete> element into the venue form's
 * "Search by address or place" slot. When the user picks a suggestion we
 * auto-fill the name, address, lat, and lng fields.
 *
 * Fails silently (just leaves the slot empty + hides it) if the Maps
 * library or places library is unavailable, so the form still works
 * with the manual lat/lng inputs and the "Use my current location"
 * button from Phase 3.
 */
async function mountVenuePlacesAutocomplete(form) {
  const slot = document.getElementById('venue-form-places');
  if (!slot || !form) return;

  // Clean up anything we mounted on a previous open.
  slot.innerHTML = '';

  let PlaceAutocompleteElement;
  try {
    PlaceAutocompleteElement = await loadPlaceAutocompleteElement();
  } catch (err) {
    console.warn('Places autocomplete unavailable:', err);
    // Hide the wrapping label entirely so users don't see an empty slot.
    const label = slot.closest('label.onboarding-field');
    if (label) label.style.display = 'none';
    return;
  }

  const ac = new PlaceAutocompleteElement();
  // Restrict to venues with a physical location (keeps irrelevant
  // predictions like bus stops out of the suggestions).
  try {
    ac.includedPrimaryTypes = ['establishment', 'geocode'];
  } catch (_) { /* ignore — field is optional */ }
  slot.appendChild(ac);

  ac.addEventListener('gmp-select', async (evt) => {
    try {
      const prediction = evt.placePrediction;
      if (!prediction) return;
      const place = prediction.toPlace();
      await place.fetchFields({
        fields: ['displayName', 'formattedAddress', 'location']
      });
      if (place.displayName && form.elements['name'] && !form.elements['name'].value) {
        form.elements['name'].value = place.displayName;
      }
      if (place.formattedAddress && form.elements['address']) {
        form.elements['address'].value = place.formattedAddress;
      }
      if (place.location) {
        const lat = typeof place.location.lat === 'function' ? place.location.lat() : place.location.lat;
        const lng = typeof place.location.lng === 'function' ? place.location.lng() : place.location.lng;
        if (isFinite(lat)) form.elements['lat'].value = Number(lat).toFixed(5);
        if (isFinite(lng)) form.elements['lng'].value = Number(lng).toFixed(5);
      }
    } catch (err) {
      console.warn('Place select handler failed:', err);
    }
  });
}

/**
 * Show a confirmation dialog and — if confirmed — delete the venue.
 * Owners only; the security rules enforce the same check server-side.
 */
function confirmAndDeleteVenue(venue, onSuccess) {
  const modal = document.getElementById('venue-delete-modal');
  const body = document.getElementById('venue-delete-body');
  if (!modal) return;
  if (body) {
    body.textContent = `"${venue.name || 'This venue'}" will be removed from the map. Past check-ins are kept as history.`;
  }
  modal.style.display = 'flex';

  const cancelBtn = modal.querySelector('[data-venue-delete-cancel]');
  const confirmBtn = modal.querySelector('[data-venue-delete-confirm]');

  function close() {
    modal.style.display = 'none';
    if (cancelBtn) cancelBtn.onclick = null;
    if (confirmBtn) confirmBtn.onclick = null;
  }

  if (cancelBtn) cancelBtn.onclick = close;
  if (confirmBtn) {
    confirmBtn.onclick = async () => {
      try {
        confirmBtn.disabled = true;
        await window.api.deleteVenue(venue.id);
        window.utils.showToast('success', 'Venue deleted', `${venue.name || 'Venue'} removed.`);
        close();
        if (typeof onSuccess === 'function') onSuccess();
      } catch (err) {
        console.error('deleteVenue failed:', err);
        window.utils.showToast('error', 'Delete failed', err && err.message ? err.message : 'Please try again.');
        confirmBtn.disabled = false;
      }
    };
  }
}

// ========== Claim venue (Phase 4) ==========

/**
 * Claim an unowned (legacy / seeded) venue for the signed-in business.
 *
 * Guards against all three "not allowed" cases up front so the user
 * gets a clear toast instead of a Firestore "permission denied" error.
 * The matching security rule permits the owner_uid write only when the
 * venue is currently unowned and only that field is changing.
 */
async function handleClaimVenue(venueData, clickedBtn) {
  const user = window.auth && window.auth.currentUser;
  if (!user) {
    window.utils.showToast('warning', 'Sign in required', 'Please sign in to claim a venue.');
    return;
  }
  if (!window.utils.isBusinessAccount()) {
    window.utils.showToast('warning', 'Business only', 'Only business accounts can claim venues.');
    return;
  }
  if (venueData.owner_uid) {
    window.utils.showToast('warning', 'Already claimed', 'This venue already has an owner.');
    return;
  }

  try {
    if (clickedBtn) clickedBtn.disabled = true;
    await window.api.claimVenue(venueData.id, user.uid);
    window.utils.showToast('success', 'Claimed!', 'You now own this venue.');
    // The subscription will re-render the page with owner controls.
  } catch (err) {
    console.error('claimVenue failed:', err);
    window.utils.showToast('error', 'Claim failed', err && err.message ? err.message : 'Please try again.');
    if (clickedBtn) clickedBtn.disabled = false;
  }
}

// ========== Per-venue trend chart (Phase 4/5) ==========

let venueTrendChart = null;
let venueTrendRefreshTimer = null;
const VENUE_TREND_REFRESH_DEBOUNCE_MS = 500;

// Re-colour any charts that are currently on screen whenever the user
// flips the theme. Installed once per page load.
if (typeof document !== 'undefined' && !window._pagesThemeHookInstalled) {
  document.addEventListener('themechange', () => {
    applyThemeToChart(venueTrendChart);
  });
  window._pagesThemeHookInstalled = true;
}

/**
 * Debounced request to rebuild the venue trend chart. Safe to call on
 * every check-in subscription event — consecutive calls within
 * VENUE_TREND_REFRESH_DEBOUNCE_MS collapse to one refresh. No-op if the
 * trend card isn't currently visible (i.e. the viewer isn't the owner).
 */
function requestVenueTrendRefresh(venueId) {
  const card = document.getElementById('venue-trend-card');
  if (!card || card.style.display === 'none') return;
  if (card.dataset.trendVenueId && card.dataset.trendVenueId !== venueId) return;

  if (venueTrendRefreshTimer) clearTimeout(venueTrendRefreshTimer);
  venueTrendRefreshTimer = setTimeout(() => {
    venueTrendRefreshTimer = null;
    renderVenueTrendChart(venueId);
  }, VENUE_TREND_REFRESH_DEBOUNCE_MS);
}

/**
 * Show/hide the trend card and re-render it. Called on every venue-data
 * update so the chart (and visibility) stay in sync if ownership changes.
 */
function updateVenueTrendCard(venueData, isOwner) {
  const card = document.getElementById('venue-trend-card');
  if (!card) return;

  if (!isOwner) {
    card.style.display = 'none';
    if (venueTrendChart) {
      try { venueTrendChart.destroy(); } catch (_) {}
      venueTrendChart = null;
    }
    return;
  }

  card.style.display = '';
  // Debounce rapid re-renders caused by the venue subscription: we only
  // need to rebuild the chart the first time we see an owner render, or
  // when the venueId changes. Store the last-rendered id on the card.
  if (card.dataset.trendVenueId === venueData.id && venueTrendChart) {
    return;
  }
  card.dataset.trendVenueId = venueData.id;
  renderVenueTrendChart(venueData.id);
}

/**
 * For each hour in the window, count how many check-in sessions were
 * currently active at the midpoint of that hour. This is a "snapshot
 * occupancy" trend — much more useful than "new check-ins per hour".
 *
 * We include check-ins that STARTED before the window but are still
 * active (or ended within the window); callers should pass a
 * buffered-back fetch window to pick those up.
 */
function buildOccupancyBuckets(checkins, { startMs, hours, nowMs }) {
  const bucketMs = 60 * 60 * 1000;
  const buckets = new Array(hours).fill(0);
  const labels = new Array(hours);
  for (let i = 0; i < hours; i++) {
    const d = new Date(startMs + i * bucketMs);
    labels[i] = d.getHours().toString().padStart(2, '0') + ':00';
  }

  // Pre-compute each check-in's [startMs, endMs] interval.
  const intervals = [];
  for (const c of (checkins || [])) {
    const t = c && c.timestamp;
    const ts = t && typeof t.toMillis === 'function' ? t.toMillis()
             : t instanceof Date ? t.getTime() : null;
    if (ts == null) continue;
    const co = c.checkout_time;
    const end = co && typeof co.toMillis === 'function'
      ? co.toMillis()
      : (c.checked_out ? ts : nowMs);
    intervals.push([ts, end]);
  }

  // Sample at the midpoint of each bucket.
  for (let i = 0; i < hours; i++) {
    const sampleMs = startMs + i * bucketMs + bucketMs / 2;
    let count = 0;
    for (let j = 0; j < intervals.length; j++) {
      const [s, e] = intervals[j];
      if (s <= sampleMs && e >= sampleMs) count += 1;
    }
    buckets[i] = count;
  }

  return { labels, buckets };
}

/**
 * Read theme-aware chart colors from the live CSS custom properties so
 * charts look native in both light and dark mode without us duplicating
 * the palette in JS.
 */
function getChartTheme() {
  const root = getComputedStyle(document.documentElement);
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  return {
    text: (root.getPropertyValue('--text') || '').trim() || '#0f172a',
    textLight: (root.getPropertyValue('--text-light') || '').trim() || '#64748b',
    grid: isDark ? 'rgba(226,232,240,0.08)' : 'rgba(15,23,42,0.08)',
    tooltipBg: isDark ? '#0f172a' : '#1e293b',
    primary: '#2563eb',
    primaryFill: isDark ? 'rgba(59, 130, 246, 0.28)' : 'rgba(37, 99, 235, 0.12)'
  };
}

/**
 * Mutate the given Chart.js instance's colors in place, then call
 * chart.update('none') to redraw without animating. Used when the user
 * flips the theme while a chart is already on screen.
 */
function applyThemeToChart(chart) {
  if (!chart) return;
  const t = getChartTheme();
  (chart.data.datasets || []).forEach(ds => {
    ds.borderColor = t.primary;
    ds.backgroundColor = t.primaryFill;
  });
  chart.options = chart.options || {};
  chart.options.color = t.text;
  ['x', 'y'].forEach(axis => {
    const sc = chart.options.scales && chart.options.scales[axis];
    if (!sc) return;
    sc.ticks = { ...(sc.ticks || {}), color: t.textLight };
    sc.grid = { ...(sc.grid || {}), color: t.grid };
  });
  try { chart.update('none'); } catch (_) { /* chart may have been destroyed */ }
}

/**
 * Shared config for our occupancy line charts so the venue-detail and
 * business-analytics charts look consistent and follow the theme.
 */
function occupancyChartConfig(labels, buckets, label = 'People here') {
  const t = getChartTheme();
  return {
    type: 'line',
    data: {
      labels,
      datasets: [{
        label,
        data: buckets,
        borderColor: t.primary,
        backgroundColor: t.primaryFill,
        borderWidth: 2,
        tension: 0.3,
        fill: true,
        pointRadius: 2,
        pointHoverRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      color: t.text,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: t.tooltipBg,
          titleColor: '#f8fafc',
          bodyColor: '#e2e8f0'
        }
      },
      scales: {
        y: {
          beginAtZero: true,
          ticks: { precision: 0, color: t.textLight },
          grid: { color: t.grid }
        },
        x: {
          ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 8, color: t.textLight },
          grid: { color: t.grid }
        }
      }
    }
  };
}

async function renderVenueTrendChart(venueId) {
  const container = document.getElementById('venue-trend-content');
  if (!container) return;

  // Only show the skeleton on the FIRST render for a given venue. On
  // realtime updates we rebuild the chart in place without clearing the
  // container (avoids a flash).
  const isFirstRender = !container.querySelector('canvas');
  if (isFirstRender) {
    container.innerHTML = '<div class="skeleton skeleton-chart"></div>';
  }

  const nowMs = Date.now();
  const hours = 24;
  const startMs = nowMs - hours * 60 * 60 * 1000;
  // Buffer back so we catch sessions that started before the 24h window
  // and are still open (or ended within it).
  const bufferHours = 24;
  const fetchStartMs = startMs - bufferHours * 60 * 60 * 1000;

  let checkins;
  try {
    checkins = await window.api.listVenueCheckinsSince(venueId, fetchStartMs);
  } catch (err) {
    console.warn('trend fetch failed:', err);
    container.innerHTML = '<p style="color: var(--text-light); padding: 12px;">Unable to load trend.</p>';
    return;
  }

  const { labels, buckets } = buildOccupancyBuckets(checkins, { startMs, hours, nowMs });

  if (!window.Chart) {
    container.innerHTML = `
      <p>Peak occupancy in the last 24 hours: ${Math.max(0, ...buckets)} people.</p>
      <p style="font-size: 12px; color: var(--text-lighter);">Chart library not loaded.</p>
    `;
    return;
  }

  let canvas = container.querySelector('canvas');
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.style.height = '220px';
    container.innerHTML = '';
    container.appendChild(canvas);
  }

  if (venueTrendChart) {
    try { venueTrendChart.destroy(); } catch (_) {}
  }
  venueTrendChart = new window.Chart(canvas.getContext('2d'),
    occupancyChartConfig(labels, buckets, 'People here'));
}


// Export
if (typeof window !== 'undefined') {
  window.pages = {
    loadVenueDetail,
    loadProfile,
    loadSettings,
    loadAnalytics,
    clearSubscriptions,
    showOnboardingModal,
    loadMyVenues,
    showVenueFormModal,
    confirmAndDeleteVenue
  };
}

