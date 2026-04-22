/**
 * Favorites — per-user, stored in localStorage.
 * ===============================================
 *
 * Why localStorage instead of Firestore?
 *   Favorites are a UX affordance, not business data — we don't need
 *   them to survive across devices for the FYP demo, and keeping them
 *   client-side means no extra Firestore reads every time the map
 *   renders a marker or the sidebar loads.
 *
 * Storage shape
 *   Key:   `hotspot:favorites:<uid>`
 *   Value: `JSON.stringify([{id, name, type}, ...])`
 *
 * Public surface (exposed as `window.favorites`):
 *   * init(uid)        — start using the given user's favorites.
 *   * destroy()        — clear in-memory state (used on sign-out).
 *   * isFavorited(id)  — cheap predicate for rendering stars.
 *   * toggle(id, meta) — add or remove; shows a confirmation toast.
 *   * onChange(cb)     — subscribe to changes (map.js redraws pin
 *                        halos, search re-renders star state).
 *   * renderSidebar()  — paint the Dashboard's Favorites card.
 */
(function () {
  const state = {
    uid: null,
    ids: new Set(),
    meta: {},
    listeners: new Set()
  };

  function storageKey(uid) {
    return `hotspot:favorites:${uid}`;
  }

  function loadFromStorage(uid) {
    try {
      const raw = localStorage.getItem(storageKey(uid));
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function persist() {
    if (!state.uid) return;
    try {
      const rows = Array.from(state.ids).map(id => ({
        id,
        ...(state.meta[id] || {})
      }));
      localStorage.setItem(storageKey(state.uid), JSON.stringify(rows));
    } catch (err) {
      console.warn('favorites.persist failed:', err);
    }
  }

  /**
   * Start tracking favorites for the given user id.
   * Idempotent: a repeat call with the same uid is a no-op, so it's
   * safe to call from the auth-state listener on every tick.
   */
  function init(uid) {
    if (state.uid === uid) return;
    destroy();
    state.uid = uid;
    if (!uid) return;
    const rows = loadFromStorage(uid);
    state.ids = new Set(rows.map(r => r.id).filter(Boolean));
    state.meta = {};
    for (const r of rows) {
      if (r.id) {
        state.meta[r.id] = {
          name: r.name || '',
          type: r.type || ''
        };
      }
    }
    renderSidebar();
    notify();
  }

  /** Tear down in-memory state. Does NOT delete anything from
   *  localStorage — the next `init(uid)` call will rehydrate it. */
  function destroy() {
    state.uid = null;
    state.ids = new Set();
    state.meta = {};
    renderSidebar();
    notify();
  }

  function isFavorited(venueId) {
    return state.ids.has(venueId);
  }

  /**
   * Flip the favorite state of `venueId` for the signed-in user.
   * `cached` lets callers pass in the venue's `{name, type}` so the
   * sidebar can render the favorite even if Firestore hasn't streamed
   * the full venue doc yet.
   *
   * @returns {boolean} The new state: `true` if we just favourited,
   *   `false` if we just unfavourited (or the op failed because the
   *   user is signed out).
   */
  function toggle(venueId, cached) {
    if (!state.uid) {
      if (window.utils) {
        window.utils.showToast('warning', 'Sign in', 'Please sign in to favorite venues.');
      }
      return false;
    }
    if (!venueId) return false;

    const willFavorite = !state.ids.has(venueId);
    if (willFavorite) {
      state.ids.add(venueId);
      state.meta[venueId] = {
        name: (cached && cached.name) || '',
        type: (cached && cached.type) || ''
      };
      if (window.utils) {
        window.utils.showToast('success', 'Added to Favorites', `${(cached && cached.name) || 'Venue'} saved.`);
      }
    } else {
      state.ids.delete(venueId);
      delete state.meta[venueId];
      if (window.utils) {
        window.utils.showToast('info', 'Removed', `${(cached && cached.name) || 'Venue'} removed from favorites.`);
      }
    }
    persist();
    renderSidebar();
    notify();
    return willFavorite;
  }

  /** Subscribe to favorite-set changes. Returns an unsubscribe function. */
  function onChange(cb) {
    state.listeners.add(cb);
    return () => state.listeners.delete(cb);
  }

  function notify() {
    state.listeners.forEach(cb => {
      try { cb(); } catch (err) { console.warn('favorites listener error:', err); }
    });
  }

  /**
   * Paint the "Favorites" card in the Dashboard sidebar.
   *
   * Looks up each favourite's live stats from the map module (if the
   * venue is on-screen) so the coloured status dot stays in sync with
   * the Firestore subscription, without making favorites.js depend on
   * Firestore directly.
   */
  function renderSidebar() {
    const listEl = document.getElementById('favoritesList');
    const emptyEl = document.getElementById('favoritesEmpty');
    const wrapperEl = document.getElementById('favorites-card');
    if (!listEl || !wrapperEl) return;

    wrapperEl.style.display = state.uid ? '' : 'none';
    if (!state.uid) return;

    const items = Array.from(state.ids).map(id => ({
      id,
      ...state.meta[id],
      live: (window.mapModule && window.mapModule.getVenueData)
        ? window.mapModule.getVenueData(id)
        : null
    }));

    if (items.length === 0) {
      listEl.innerHTML = '';
      if (emptyEl) emptyEl.style.display = '';
      return;
    }
    if (emptyEl) emptyEl.style.display = 'none';

    const statusColors = {
      Quiet: '#10b981', Moderate: '#eab308', Busy: '#f59e0b', Full: '#ef4444'
    };

    listEl.innerHTML = items.map(item => {
      const live = item.live || {};
      const name = window.utils.escapeHtml(live.name || item.name || 'Venue');
      const status = live.status || '—';
      const occupancy = typeof live.occupancy === 'number' ? `${live.occupancy}%` : '';
      const color = statusColors[status] || '#64748b';
      return `
        <li class="favorite-item" data-venue-id="${window.utils.escapeHtml(item.id)}">
          <button type="button" class="favorite-item__main" aria-label="Open ${name}">
            <span class="favorite-item__dot" style="background:${color}"></span>
            <span class="favorite-item__body">
              <span class="favorite-item__name">${name}</span>
              <span class="favorite-item__meta">
                <span class="favorite-item__status" style="color:${color};">${window.utils.escapeHtml(status)}</span>
                ${occupancy ? `<span class="favorite-item__occ">• ${occupancy}</span>` : ''}
              </span>
            </span>
          </button>
          <button type="button" class="favorite-item__remove" aria-label="Remove from favorites">★</button>
        </li>`;
    }).join('');

    listEl.onclick = (evt) => {
      const removeBtn = evt.target.closest('.favorite-item__remove');
      if (removeBtn) {
        const li = removeBtn.closest('.favorite-item');
        const id = li && li.getAttribute('data-venue-id');
        if (id) toggle(id, state.meta[id]);
        return;
      }
      const mainBtn = evt.target.closest('.favorite-item__main');
      if (mainBtn) {
        const li = mainBtn.closest('.favorite-item');
        const id = li && li.getAttribute('data-venue-id');
        if (!id) return;
        const route = window.router && window.router.getCurrentRoute
          ? window.router.getCurrentRoute() : null;
        if (route === '/dashboard' && window.mapModule && window.mapModule.focusVenueOnMap) {
          window.mapModule.focusVenueOnMap(id);
        } else if (window.router) {
          window.router.navigate(`/venue/${id}`);
        }
      }
    };
  }

  window.favorites = {
    init,
    destroy,
    isFavorited,
    toggle,
    onChange,
    renderSidebar
  };
})();
