/**
 * Map Management and Venue Markers
 * ================================
 *
 * Owns everything that lives inside the dashboard map: the Google Maps
 * instance, the `AdvancedMarkerElement` pins, the custom heatmap
 * overlay, info windows, and the filter / search bar that sits above
 * the map.
 *
 * Data flow
 * ---------
 * 1. `window.api.subscribeToVenues()` streams venue documents from
 *    Firestore. Each change is converted into an add/update/remove
 *    action on the corresponding marker.
 * 2. Filter changes (search, status, type, distance) re-evaluate a
 *    `visibleVenueIds` set that both the markers and the heatmap read
 *    from, so the two views never drift apart.
 * 3. "Near Me" uses the browser Geolocation API + the Haversine
 *    distance helper in `geo-util.js`.
 *
 * Notable design decisions
 * ------------------------
 * * The heatmap is a hand-rolled circle overlay instead of
 *   `google.maps.visualization.HeatmapLayer`, which Google deprecated
 *   in May 2025. Overlapping translucent circles produce an almost
 *   identical visual without pulling in a soon-to-be-removed library.
 * * Markers are `AdvancedMarkerElement` with `PinElement`, which
 *   requires a Map ID (see `config.js`).
 * * A single `openInfoWindow` ref lets us close the previous popup
 *   when a new one opens — Maps won't do that for us.
 */

let map, heatmap;
window.markers = {};
let heatmapRebuildTimer = null;
let allVenues = {};
// Tracks the currently-open InfoWindow so we can (a) auto-close the
// previous one when a new marker is opened, and (b) close it when the
// user taps empty map tiles. Google Maps doesn't do either by default.
let openInfoWindow = null;
/**
 * Theme helpers for the map.
 *
 * Google's modern Maps API exposes a built-in `colorScheme` property when
 * the map is instantiated with a Map ID — it handles light/dark tiling
 * server-side, so we no longer need a hand-tuned MAP_STYLES array. This
 * also unblocks AdvancedMarkerElement (which requires a Map ID).
 */
function currentThemeEffective() {
  return (window.themeManager && window.themeManager.effective) ||
    (document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
}

function googleColorScheme() {
  if (!window.google || !window.google.maps || !google.maps.ColorScheme) return undefined;
  return currentThemeEffective() === 'dark' ? google.maps.ColorScheme.DARK : google.maps.ColorScheme.LIGHT;
}

function applyMapTheme() {
  if (!map) return;
  const scheme = googleColorScheme();
  if (scheme !== undefined) {
    map.setOptions({ colorScheme: scheme });
  }
}

let currentFilters = {
  searchQuery: '',
  status: null,
  type: 'All'
};

// Cache of which venue IDs currently pass the filters. Used by both the
// marker visibility step and the heatmap rebuild so everything stays in sync.
let visibleVenueIds = new Set();

/**
 * Self-hosted heatmap replacement.
 *
 * Google's google.maps.visualization.HeatmapLayer was deprecated in May 2025
 * and will be removed around May 2026. This factory returns an object with
 * the same setMap / getMap / setData API, but renders each data point as a
 * semi-transparent google.maps.Circle whose color and radius reflect its
 * weight. Overlapping circles blend visually to produce a heatmap-like look
 * without depending on the deprecated visualization library.
 */
function createHeatOverlay(mapInstance) {
  const circles = [];
  let attached = true;

  function clear() {
    circles.forEach(c => c.setMap(null));
    circles.length = 0;
  }

  function colorForWeight(weight) {
    // weight is expected in [0..10] (see rebuildHeatmap).
    // Map 0 -> green (hue 120), 5 -> yellow (hue 60), 10 -> red (hue 0).
    const w = Math.max(0, Math.min(10, weight || 0));
    const hue = 120 - (w / 10) * 120;
    return `hsl(${hue}, 80%, 50%)`;
  }

  return {
    setData(points) {
      clear();
      if (!Array.isArray(points)) return;
      points.forEach(point => {
        if (!point || !point.location) return;
        const color = colorForWeight(point.weight);
        const radius = 140 + (point.weight || 0) * 32; // metres: 140m (cool) .. 460m (hot)
        const circle = new google.maps.Circle({
          center: point.location,
          radius,
          fillColor: color,
          fillOpacity: 0.35,
          strokeColor: color,
          strokeOpacity: 0.6,
          strokeWeight: 1,
          clickable: false,
          map: attached ? mapInstance : null
        });
        circles.push(circle);
      });
    },
    setMap(m) {
      attached = m !== null;
      circles.forEach(c => c.setMap(m));
    },
    getMap() {
      return attached ? mapInstance : null;
    }
  };
}

// Initialize map
/**
 * Bootstrap the Google Maps instance and wire up every runtime hook.
 *
 * Called by `window.initMap` (the callback Google expects after the
 * Maps script loads) and on every /dashboard navigation. A
 * `window._mapThemeHookInstalled` flag prevents listeners from being
 * registered twice.
 */
function initMapInstance() {
  if (!window.google || !window.google.maps) {
    console.error('Google Maps not loaded');
    return;
  }
  
  const mapContainer = document.getElementById('map');
  if (!mapContainer) return;
  
  const cfgMaps = (typeof window.CONFIG !== 'undefined' && window.CONFIG.maps) ? window.CONFIG.maps : null;
  const mapId = (cfgMaps && cfgMaps.mapId) || 'DEMO_MAP_ID';
  const mapOpts = {
    center: cfgMaps ? cfgMaps.defaultCenter : { lat: 53.3498, lng: -6.2603 },
    zoom: cfgMaps ? cfgMaps.defaultZoom : 13,
    mapTypeId: 'roadmap',
    mapId
  };
  const scheme = googleColorScheme();
  if (scheme !== undefined) mapOpts.colorScheme = scheme;
  map = new google.maps.Map(mapContainer, mapOpts);

  // Follow theme changes so the map doesn't look out of place when the
  // user flips to dark mode. Installed once per page load.
  if (!window._mapThemeHookInstalled) {
    document.addEventListener('themechange', applyMapTheme);
    window._mapThemeHookInstalled = true;
  }
  
  // Custom Circle-based heat overlay (replaces the deprecated HeatmapLayer).
  // The returned object implements the same setData / setMap / getMap API
  // that the rest of this file already uses, so nothing else needs to change.
  heatmap = createHeatOverlay(map);

  window.map = map;
  window.heatmap = heatmap;

  // Clicking empty map tiles closes any open info window. This replaces
  // the default close (×) button, which we hide via CSS to keep the
  // popup design clean.
  map.addListener('click', () => {
    if (openInfoWindow) {
      openInfoWindow.close();
      openInfoWindow = null;
    }
  });

  // Subscribe to venues
  setupVenueListeners();
  setupFeedAndLeaderboard();

  // Wire up the toolbar (search, status filters, clear, heatmap toggle).
  // Both functions are idempotent so calling them here is safe even if
  // the router also calls them on /dashboard navigation.
  setupFilters();
  setupHeatmapToggle();

  // React to favorite-set changes: update marker halos, open info window,
  // and the active search-results dropdown so stars stay in sync.
  if (window.favorites && !window._favoriteHaloHookInstalled) {
    window.favorites.onChange(() => {
      refreshFavoriteMarkerHalos();
      if (currentFilters.searchQuery) {
        const matches = Object.values(allVenues).filter(venueMatchesFilters);
        renderResultsList(matches);
      }
    });
    window._favoriteHaloHookInstalled = true;
  }

  window.utils.showToast('success', 'Map Loaded', 'Real-time venue data is now active.');
}

/**
 * Build a PinElement reflecting a venue's current occupancy + favorited
 * state. This is the modern replacement for the deprecated
 * SymbolPath-based icon object; it returns a fresh DOM element each call
 * so callers can just swap `marker.content = buildVenuePin(...)`.
 */
function buildVenuePin(data, opts) {
  const occupancy = data.occupancy || 0;
  let color = '#10b981';
  if (occupancy > 90) color = '#ef4444';
  else if (occupancy > 70) color = '#f59e0b';
  else if (occupancy > 40) color = '#eab308';

  const favorited = !!(opts && opts.favorited);
  const PinEl = google.maps.marker && google.maps.marker.PinElement;
  if (!PinEl) {
    // Extremely defensive: the 'marker' library should always be loaded,
    // but if it's not, fall back to a plain div so markers still render.
    const el = document.createElement('div');
    el.className = 'venue-marker-fallback';
    el.style.background = color;
    return el;
  }

  const pin = new PinEl({
    background: color,
    borderColor: favorited ? '#f59e0b' : '#ffffff',
    glyphColor: '#ffffff',
    scale: favorited ? 1.25 : 1.0
  });
  return pin.element;
}

function buildInfoWindowContent(id) {
  const data = allVenues[id] || {};
  const occupancy = data.occupancy || 0;
  const status = data.status || (occupancy < 40 ? 'Quiet' : occupancy < 70 ? 'Moderate' : occupancy < 90 ? 'Busy' : 'Full');
  const statusColors = {
    'Quiet': '#10b981',
    'Moderate': '#eab308',
    'Busy': '#f59e0b',
    'Full': '#ef4444'
  };

  // Consumers see check-in buttons; businesses don't (per Phase 2 they
  // cannot check into venues). Businesses still get the View Details
  // action and a tiny explanatory note.
  const canCheckIn = !window.utils.isBusinessAccount();
  const actionsHtml = canCheckIn
    ? `<button class="success" onclick="checkIn('${id}')">Check In</button>
       <button class="secondary" onclick="checkOut('${id}')">Check Out</button>
       <button class="secondary" onclick="if(typeof router !== 'undefined') { router.navigate('/venue/${id}'); }">View Details</button>`
    : `<button class="secondary" onclick="if(typeof router !== 'undefined') { router.navigate('/venue/${id}'); }">View Details</button>`;
  const businessNote = canCheckIn
    ? ''
    : `<div class="info-window-note">Business accounts can't check in.</div>`;

  const isAuthed = !!(window.auth && window.auth.currentUser);
  const favorited = !!(window.favorites && window.favorites.isFavorited(id));
  const starBtn = isAuthed
    ? `<button class="info-window-star ${favorited ? 'is-favorited' : ''}"
               aria-pressed="${favorited}"
               aria-label="${favorited ? 'Remove from favorites' : 'Add to favorites'}"
               onclick="window.mapModule.toggleFavoriteFromInfoWindow('${id}');">
         ${favorited ? '★ Favorited' : '☆ Favorite'}
       </button>`
    : '';

  return `
    <div class="info-window-content">
      <div class="info-window-header">
        <div class="info-window-title">${window.utils.escapeHtml(data.name || 'Venue')}</div>
        ${starBtn}
      </div>
      <div class="info-window-detail"><strong>Type:</strong> ${window.utils.escapeHtml(data.type || 'Venue')}</div>
      <div class="info-window-detail"><strong>Status:</strong> <span style="color: ${statusColors[status]}; font-weight: 600;">${status}</span></div>
      <div class="info-window-detail"><strong>Occupancy:</strong> ${occupancy}%</div>
      <div class="info-window-detail"><strong>People here:</strong> ${data.current_checkins || 0} / ${data.capacity || 100}</div>
      ${businessNote}
      <div class="info-window-actions">
        ${actionsHtml}
      </div>
    </div>
  `;
}

/**
 * Subscribe to the `venues` collection and translate each change event
 * (added / modified / removed) into a marker operation. Also refreshes
 * the info window of the currently-open marker so the popup reflects
 * live occupancy without the user having to reopen it.
 */
function setupVenueListeners() {
  if (!window.api) {
    console.error('API not initialized');
    return;
  }

  window.api.subscribeToVenues((changes, snapshot) => {
    changes.forEach(change => {
      const id = change.id;
      const data = change.data;

      allVenues[id] = { ...data, id };

      const pos = (data.location && data.location.lat && data.location.lng)
        ? { lat: data.location.lat, lng: data.location.lng }
        : null;

      const favorited = !!(window.favorites && window.favorites.isFavorited(id));
      const pinEl = buildVenuePin(data, { favorited });
      const title = `${data.name || 'Venue'} - ${data.occupancy || 0}%`;

      if (change.type === 'added' || change.type === 'modified') {
        if (window.markers[id]) {
          if (pos) window.markers[id].position = pos;
          window.markers[id].content = pinEl;
          window.markers[id].title = title;
        } else if (pos) {
          const AdvancedMarker = google.maps.marker && google.maps.marker.AdvancedMarkerElement;
          if (!AdvancedMarker) {
            console.warn('AdvancedMarkerElement unavailable; venue marker skipped for', id);
            return;
          }
          const marker = new AdvancedMarker({
            position: pos,
            map,
            content: pinEl,
            title
          });

          const info = new google.maps.InfoWindow();
          // The new marker dispatches 'gmp-click'; we forward the id to the
          // same openVenueInfoWindow helper so downstream logic is unchanged.
          marker.addListener('gmp-click', () => openVenueInfoWindow(id, marker, info));
          marker._infoWindow = info;

          window.markers[id] = marker;
        }
      }

      if (change.type === 'removed' && window.markers[id]) {
        window.markers[id].map = null;
        delete window.markers[id];
        delete allVenues[id];
      }
    });

    applyFilters();
    rebuildHeatmap();

    // Whenever venue data updates, re-render the favorites sidebar so
    // live status/occupancy stay in sync with the map.
    if (window.favorites && window.favorites.renderSidebar) {
      window.favorites.renderSidebar();
    }
  }, (error) => {
    console.error('Error listening to venues:', error);
    window.utils.showToast('error', 'Connection Error', 'Failed to load venues. Please refresh the page.');
  });
}

function openVenueInfoWindow(id, marker, info) {
  info.setContent(buildInfoWindowContent(id));
  if (openInfoWindow && openInfoWindow !== info) {
    openInfoWindow.close();
  }
  // New InfoWindow.open signature takes { anchor, map } — required when
  // the anchor is an AdvancedMarkerElement.
  info.open({ anchor: marker, map });
  openInfoWindow = info;
}

/** Refresh marker stroke/halo for all currently-favorited venues. */
function refreshFavoriteMarkerHalos() {
  Object.entries(window.markers).forEach(([id, marker]) => {
    const data = allVenues[id];
    if (!data) return;
    const favorited = !!(window.favorites && window.favorites.isFavorited(id));
    marker.content = buildVenuePin(data, { favorited });
  });
  // If an info window is open, update its content too (so the star label flips).
  if (openInfoWindow && openInfoWindow.getMap && openInfoWindow.getMap()) {
    // Find which venue's info window is currently open.
    const openEntry = Object.entries(window.markers)
      .find(([, m]) => m._infoWindow === openInfoWindow);
    if (openEntry) {
      openInfoWindow.setContent(buildInfoWindowContent(openEntry[0]));
    }
  }
}

/**
 * Recompute the heatmap data points from `allVenues` and apply them to
 * the custom circle overlay. Debounced via `heatmapRebuildTimer` so a
 * burst of Firestore changes only triggers one redraw.
 */
function rebuildHeatmap() {
  if (heatmapRebuildTimer) {
    clearTimeout(heatmapRebuildTimer);
  }

  heatmapRebuildTimer = setTimeout(() => {
    try {
      const arr = [];
      let skippedNoLocation = 0;
      let skippedNoOccupancy = 0;
      let skippedFiltered = 0;

      // If filters are active, only heat the venues that pass them; otherwise
      // heat every cached venue. This keeps the heatmap in sync with the
      // visible markers so a filtered search is visually obvious.
      const filtersActive = hasActiveFilters();

      Object.values(allVenues).forEach(venue => {
        if (filtersActive && !visibleVenueIds.has(venue.id)) {
          skippedFiltered++;
          return;
        }
        const hasCoords = venue.location
          && typeof venue.location.lat === 'number'
          && typeof venue.location.lng === 'number';
        if (!hasCoords) {
          skippedNoLocation++;
          return;
        }
        if (venue.occupancy === undefined || venue.occupancy === null) {
          skippedNoOccupancy++;
          return;
        }
        const capacity = venue.capacity || 100;
        const weight = Math.min(venue.occupancy / capacity, 1) * 10;
        arr.push({
          location: new google.maps.LatLng(venue.location.lat, venue.location.lng),
          weight
        });
      });

      if (heatmap) {
        heatmap.setData(arr);
      }

      if (window.CONFIG && window.CONFIG.app && window.CONFIG.app.debug) {
        console.debug(
          `[heatmap] rebuilt with ${arr.length} point(s) ` +
          `(skipped ${skippedNoLocation} no-location, ${skippedNoOccupancy} no-occupancy, ` +
          `${skippedFiltered} filtered-out, total venues cached: ${Object.keys(allVenues).length})`
        );
      }
    } catch (error) {
      console.error('Error rebuilding heatmap:', error);
    }
  }, 500);
}

function hasActiveFilters() {
  return Boolean(
    currentFilters.searchQuery ||
    currentFilters.status ||
    (currentFilters.type && currentFilters.type !== 'All')
  );
}

/**
 * True if `venue` should be visible given the current search / status /
 * type filters. Centralised here so the marker visibility loop, the
 * results dropdown and the heatmap all agree on "what's visible".
 */
function venueMatchesFilters(venue) {
  if (!venue) return false;

  if (currentFilters.searchQuery) {
    const q = currentFilters.searchQuery.toLowerCase();
    const fields = [venue.name, venue.type, venue.address].filter(Boolean);
    const hit = fields.some(f => String(f).toLowerCase().includes(q));
    if (!hit) return false;
  }

  if (currentFilters.status && venue.status !== currentFilters.status) {
    return false;
  }

  if (currentFilters.type && currentFilters.type !== 'All' && venue.type !== currentFilters.type) {
    return false;
  }

  return true;
}

/**
 * Re-evaluate every venue against the current filter set and push the
 * result through to the markers, the dropdown list and the heatmap.
 * Cheap enough to call on every keystroke because `venueMatchesFilters`
 * is O(1) per venue.
 */
function applyFilters() {
  visibleVenueIds = new Set();
  const matches = [];

  Object.values(allVenues).forEach(venue => {
    const ok = venueMatchesFilters(venue);
    if (ok) {
      visibleVenueIds.add(venue.id);
      matches.push(venue);
    }
    const marker = window.markers[venue.id];
    // AdvancedMarkerElement has no setVisible(); toggle by setting .map.
    if (marker) marker.map = ok ? map : null;
  });

  // Hide any stray markers whose venue data vanished from the cache.
  Object.entries(window.markers).forEach(([id, marker]) => {
    if (!allVenues[id]) marker.map = null;
  });

  updateFilterUI(matches);

  // Keep the heatmap in sync with the filtered markers.
  rebuildHeatmap();
}

function updateFilterUI(matches) {
  const total = Object.keys(allVenues).length;
  const shown = matches.length;
  const active = hasActiveFilters();

  const countEl = document.getElementById('filter-result-count');
  if (countEl) {
    if (active) {
      countEl.textContent = `Showing ${shown} of ${total} venue${total === 1 ? '' : 's'}`;
      countEl.classList.toggle('filter-result-count--zero', shown === 0);
    } else {
      countEl.textContent = total ? `${total} venue${total === 1 ? '' : 's'}` : '';
      countEl.classList.remove('filter-result-count--zero');
    }
  }

  const clearBtn = document.getElementById('clear-filters');
  if (clearBtn) clearBtn.style.display = active ? 'inline-block' : 'none';

  const searchClearBtn = document.getElementById('venue-search-clear');
  if (searchClearBtn) {
    searchClearBtn.style.display = currentFilters.searchQuery ? 'inline-flex' : 'none';
  }

  renderResultsList(matches);
}

function renderResultsList(matches) {
  const listEl = document.getElementById('filter-results-list');
  if (!listEl) return;

  // Only show the dropdown while the user is actively searching by text.
  // Type / status chips alone just filter the map without opening a dropdown.
  if (!currentFilters.searchQuery) {
    listEl.hidden = true;
    listEl.innerHTML = '';
    return;
  }

  if (matches.length === 0) {
    listEl.hidden = false;
    listEl.innerHTML = `
      <div class="filter-results-empty">
        No venues match "<strong>${window.utils.escapeHtml(currentFilters.searchQuery)}</strong>"
      </div>`;
    return;
  }

  const statusColors = {
    Quiet: '#10b981', Moderate: '#eab308', Busy: '#f59e0b', Full: '#ef4444'
  };

  const items = matches.slice(0, 12).map(v => {
    const color = statusColors[v.status] || '#64748b';
    const name = window.utils.escapeHtml(v.name || 'Venue');
    const meta = window.utils.escapeHtml(
      [v.type, v.address].filter(Boolean).join(' • ') || ''
    );
    const statusLabel = window.utils.escapeHtml(v.status || '—');
    const favorited = !!(window.favorites && window.favorites.isFavorited(v.id));
    const starBtn = (window.auth && window.auth.currentUser)
      ? `<button type="button"
                 class="filter-result-item__star ${favorited ? 'is-favorited' : ''}"
                 data-fav-id="${window.utils.escapeHtml(v.id)}"
                 aria-label="${favorited ? 'Remove from favorites' : 'Add to favorites'}"
                 aria-pressed="${favorited}">${favorited ? '★' : '☆'}</button>`
      : '';
    return `
      <div class="filter-result-item-wrapper">
        <button type="button" class="filter-result-item" data-venue-id="${window.utils.escapeHtml(v.id)}">
          <span class="filter-result-item__dot" style="background:${color}"></span>
          <span class="filter-result-item__body">
            <span class="filter-result-item__name">${name}</span>
            <span class="filter-result-item__meta">${meta}</span>
          </span>
          <span class="filter-result-item__status" style="background:${color}22;color:${color};">${statusLabel}</span>
        </button>
        ${starBtn}
      </div>`;
  }).join('');

  const more = matches.length > 12
    ? `<div class="filter-results-empty">+${matches.length - 12} more match${matches.length - 12 === 1 ? '' : 'es'}</div>`
    : '';

  listEl.hidden = false;
  listEl.innerHTML = items + more;
}

function focusVenueOnMap(venueId) {
  const venue = allVenues[venueId];
  if (!venue || !venue.location || !map) return;

  map.panTo({ lat: venue.location.lat, lng: venue.location.lng });
  map.setZoom(Math.max(map.getZoom() || 15, 16));

  const marker = window.markers[venueId];
  if (marker) {
    // AdvancedMarkerElement dispatches 'gmp-click' instead of 'click'.
    google.maps.event.trigger(marker, 'gmp-click');
  }
}

function setupFilters() {
  // Idempotency guard: navigating back to /dashboard re-runs this setup.
  // Without this we'd attach duplicate click handlers to each button so a
  // single click would toggle filters on AND off, making them look dead.
  const venueSearchInput = document.getElementById('venue-search');
  const clearFiltersBtn = document.getElementById('clear-filters');
  const searchClearBtn = document.getElementById('venue-search-clear');
  const nearMeBtn = document.getElementById('near-me-btn');
  const resultsList = document.getElementById('filter-results-list');

  if (venueSearchInput && !venueSearchInput.dataset.filtersBound) {
    const debouncedSearch = window.utils.debounce((e) => {
      currentFilters.searchQuery = e.target.value.trim();
      applyFilters();
    }, 200);

    venueSearchInput.addEventListener('input', debouncedSearch);

    venueSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        venueSearchInput.value = '';
        currentFilters.searchQuery = '';
        applyFilters();
        venueSearchInput.blur();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        // Pan/zoom to fit the matching venues.
        const matches = Object.values(allVenues).filter(venueMatchesFilters);
        fitMapToVenues(matches);
        if (resultsList) resultsList.hidden = true;
      } else if (e.key === 'ArrowDown' && resultsList && !resultsList.hidden) {
        const firstItem = resultsList.querySelector('.filter-result-item');
        if (firstItem) {
          e.preventDefault();
          firstItem.focus();
        }
      }
    });

    venueSearchInput.addEventListener('focus', () => {
      if (currentFilters.searchQuery && resultsList && resultsList.innerHTML.trim()) {
        resultsList.hidden = false;
      }
    });

    venueSearchInput.dataset.filtersBound = '1';
  }

  if (searchClearBtn && !searchClearBtn.dataset.filtersBound) {
    searchClearBtn.addEventListener('click', () => {
      if (venueSearchInput) venueSearchInput.value = '';
      currentFilters.searchQuery = '';
      applyFilters();
      if (venueSearchInput) venueSearchInput.focus();
    });
    searchClearBtn.dataset.filtersBound = '1';
  }

  // Type chips (All / Pub / Cafe / Restaurant) — single-select radio style.
  document.querySelectorAll('.filter-btn--type').forEach(btn => {
    if (btn.dataset.filtersBound) return;
    btn.addEventListener('click', () => {
      const type = btn.getAttribute('data-type') || 'All';
      currentFilters.type = type;
      document.querySelectorAll('.filter-btn--type').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      applyFilters();
    });
    btn.dataset.filtersBound = '1';
  });

  // Status chips — single-select toggle, click the same one again to clear.
  document.querySelectorAll('.filter-btn--status').forEach(btn => {
    if (btn.dataset.filtersBound) return;
    btn.addEventListener('click', () => {
      const status = btn.getAttribute('data-status');
      if (currentFilters.status === status) {
        currentFilters.status = null;
        btn.classList.remove('success');
      } else {
        document.querySelectorAll('.filter-btn--status').forEach(b => b.classList.remove('success'));
        currentFilters.status = status;
        btn.classList.add('success');
      }
      applyFilters();
    });
    btn.dataset.filtersBound = '1';
  });

  if (clearFiltersBtn && !clearFiltersBtn.dataset.filtersBound) {
    clearFiltersBtn.addEventListener('click', () => {
      currentFilters.searchQuery = '';
      currentFilters.status = null;
      currentFilters.type = 'All';

      if (venueSearchInput) venueSearchInput.value = '';

      document.querySelectorAll('.filter-btn--status').forEach(btn => btn.classList.remove('success'));
      document.querySelectorAll('.filter-btn--type').forEach(btn => {
        btn.classList.toggle('active', btn.getAttribute('data-type') === 'All');
      });

      clearFiltersBtn.style.display = 'none';
      applyFilters();
    });
    clearFiltersBtn.dataset.filtersBound = '1';
  }

  if (nearMeBtn && !nearMeBtn.dataset.filtersBound) {
    nearMeBtn.addEventListener('click', handleNearMe);
    nearMeBtn.dataset.filtersBound = '1';
  }

  // Delegated click handler on the results dropdown so re-rendering the
  // list (which replaces .innerHTML) doesn't blow away our listeners.
  if (resultsList && !resultsList.dataset.filtersBound) {
    resultsList.addEventListener('click', (e) => {
      const starBtn = e.target.closest('.filter-result-item__star');
      if (starBtn) {
        e.stopPropagation();
        const id = starBtn.getAttribute('data-fav-id');
        if (id && window.favorites) {
          window.favorites.toggle(id, allVenues[id]);
        }
        return;
      }
      const item = e.target.closest('.filter-result-item');
      if (!item) return;
      const venueId = item.getAttribute('data-venue-id');
      if (venueId) {
        focusVenueOnMap(venueId);
        resultsList.hidden = true;
      }
    });
    resultsList.addEventListener('keydown', (e) => {
      const item = e.target.closest('.filter-result-item');
      if (!item) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        item.click();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const items = Array.from(resultsList.querySelectorAll('.filter-result-item'));
        const idx = items.indexOf(item);
        const nextIdx = e.key === 'ArrowDown'
          ? Math.min(items.length - 1, idx + 1)
          : Math.max(0, idx - 1);
        items[nextIdx]?.focus();
      } else if (e.key === 'Escape') {
        resultsList.hidden = true;
        venueSearchInput?.focus();
      }
    });
    resultsList.dataset.filtersBound = '1';
  }

  // Click outside the search area to dismiss the dropdown.
  if (!document.body.dataset.filterOutsideBound) {
    document.addEventListener('click', (e) => {
      const wrapper = document.querySelector('.search-wrapper');
      const list = document.getElementById('filter-results-list');
      if (!wrapper || !list || list.hidden) return;
      if (!wrapper.contains(e.target)) list.hidden = true;
    });
    document.body.dataset.filterOutsideBound = '1';
  }

  // Run once on setup so the count element is populated even with no filters.
  applyFilters();
}

/** Pan/zoom the map so every venue in `matches` is visible. */
function fitMapToVenues(matches) {
  if (!map || !google || !google.maps) return;
  const withCoords = matches.filter(v =>
    v.location && typeof v.location.lat === 'number' && typeof v.location.lng === 'number'
  );

  if (withCoords.length === 0) {
    window.utils.showToast('info', 'No matches', 'No venues match your search.');
    return;
  }

  if (withCoords.length === 1) {
    focusVenueOnMap(withCoords[0].id);
    return;
  }

  const bounds = new google.maps.LatLngBounds();
  withCoords.forEach(v => bounds.extend({ lat: v.location.lat, lng: v.location.lng }));
  map.fitBounds(bounds, 80);
}

/** Geolocate the user, drop a "You are here" dot, recenter the map. */
let nearMeMarker = null;
/**
 * "Near Me" button handler: request the user's location via the
 * browser's Geolocation API, centre the map on it, and highlight the
 * closest venues using the Haversine helper in `geo-util.js`.
 */
function handleNearMe() {
  if (!('geolocation' in navigator)) {
    window.utils.showToast('error', 'Not supported', 'Geolocation is not available in this browser.');
    return;
  }

  const btn = document.getElementById('near-me-btn');
  const originalHtml = btn ? btn.innerHTML : null;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span aria-hidden="true">📡</span> Locating…';
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (btn) {
        btn.disabled = false;
        if (originalHtml) btn.innerHTML = originalHtml;
      }
      const here = { lat: pos.coords.latitude, lng: pos.coords.longitude };

      if (map) {
        map.panTo(here);
        map.setZoom(Math.max(map.getZoom() || 14, 15));
      }

      if (nearMeMarker) nearMeMarker.map = null;

      const AdvancedMarker = google.maps.marker && google.maps.marker.AdvancedMarkerElement;
      const PinEl = google.maps.marker && google.maps.marker.PinElement;
      if (AdvancedMarker && PinEl) {
        const pin = new PinEl({
          background: '#2563eb',
          borderColor: '#ffffff',
          glyphColor: '#ffffff',
          scale: 1.1
        });
        nearMeMarker = new AdvancedMarker({
          position: here,
          map,
          title: 'You are here',
          content: pin.element,
          zIndex: 9999
        });
      }

      // Compute nearest visible venues for a helpful toast.
      const candidates = Object.values(allVenues).filter(venueMatchesFilters);
      if (candidates.length) {
        const withDist = candidates
          .filter(v => v.location && typeof v.location.lat === 'number')
          .map(v => ({ v, d: haversineKm(here, v.location) }))
          .sort((a, b) => a.d - b.d);
        if (withDist.length) {
          const nearest = withDist[0];
          const km = nearest.d.toFixed(2);
          window.utils.showToast(
            'success',
            'Located',
            `Nearest venue: ${nearest.v.name} (${km} km away).`
          );
          return;
        }
      }
      window.utils.showToast('success', 'Located', 'Map recentered on your location.');
    },
    (err) => {
      if (btn) {
        btn.disabled = false;
        if (originalHtml) btn.innerHTML = originalHtml;
      }
      const msg = err.code === err.PERMISSION_DENIED
        ? 'Location permission denied.'
        : err.code === err.POSITION_UNAVAILABLE
        ? 'Location information is unavailable.'
        : err.code === err.TIMEOUT
        ? 'Location request timed out.'
        : 'Could not get your location.';
      window.utils.showToast('error', 'Near Me', msg);
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
  );
}

// Pulled out to frontend/geo-util.js so it can be unit-tested in Node.
// Kept as a thin wrapper so existing callers don't need updating.
function haversineKm(a, b) {
  const impl = (typeof window !== 'undefined' && window.geoUtil && window.geoUtil.haversineKm);
  if (typeof impl !== 'function') {
    throw new Error('geo-util.js not loaded before map.js');
  }
  return impl(a, b);
}

/**
 * Subscribe to the two sidebar widgets — global activity feed and top-5
 * leaderboard — and render them into the dashboard layout. Both
 * listeners return unsubscribe functions which we attach to the
 * `#page-dashboard` element so they can be torn down when the user
 * navigates away from the map.
 */
function setupFeedAndLeaderboard() {
  if (!window.api) return;
  
  // Activity feed
  window.api.subscribeToActivityFeed(async (activities) => {
    const feedList = document.getElementById('feedList');
    if (!feedList) return;
    
    feedList.innerHTML = '';
    
    if (activities.length === 0) {
      feedList.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">📭</div>
          <div class="empty-state-message">No activity yet</div>
        </div>
      `;
      return;
    }
    
    const userPromises = {};
    activities.forEach(activity => {
      if (!userPromises[activity.user_id]) {
        userPromises[activity.user_id] = window.api.getUserData(activity.user_id);
      }
    });
    
    await Promise.all(Object.values(userPromises));
    
    for (const activity of activities) {
      const userData = await userPromises[activity.user_id];
      const venue = await window.api.getVenue(activity.venue_id);
      const venueName = venue ? venue.name : activity.venue_id;
      const when = activity.timestamp && activity.timestamp.toDate ? window.utils.timeSince(activity.timestamp.toDate()) : 'just now';
      const action = activity.checked_out ? 'checked out of' : 'checked into';
      const actionEmoji = activity.checked_out ? '👋' : '📍';
      
      const li = document.createElement('li');
      li.className = 'activity-item';
      const activityName = userData.display_name || userData.email || 'User';
      const activityFallback = window.utils.defaultAvatar(32, activityName);
      const activitySrc = userData.avatar_url || activityFallback;
      li.innerHTML = `
        <img src="${activitySrc}"
             alt="${window.utils.escapeHtml(activityName)}"
             class="activity-avatar"
             data-fallback="${activityFallback}"
             onerror="this.onerror=null;this.src=this.dataset.fallback;">
        <div class="activity-content">
          <div>
            <span class="activity-user">${window.utils.escapeHtml(userData.display_name || userData.email || 'Unknown User')}</span>
            <span class="activity-action"> ${actionEmoji} ${action}</span>
            <span class="activity-venue"> ${window.utils.escapeHtml(venueName)}</span>
          </div>
          <div class="activity-time">${when}</div>
        </div>
      `;
      feedList.appendChild(li);
    }
  }, 20);
  
  // Leaderboard
  window.api.subscribeToLeaderboard((leaders) => {
    const leaderboardList = document.getElementById('leaderboardList');
    if (!leaderboardList) return;
    
    leaderboardList.innerHTML = '';
    
    if (leaders.length === 0) {
      leaderboardList.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🏆</div>
          <div class="empty-state-message">No leaderboard data yet</div>
        </div>
      `;
      return;
    }
    
    leaders.forEach((leader, index) => {
      const li = document.createElement('li');
      li.className = 'leaderboard-item';
      const leaderName = leader.display_name || leader.email || leader.id || 'User';
      const leaderFallback = window.utils.defaultAvatar(40, leaderName);
      const leaderSrc = leader.avatar_url || leaderFallback;
      li.innerHTML = `
        <img src="${leaderSrc}"
             alt="${window.utils.escapeHtml(leaderName)}"
             class="leaderboard-avatar"
             data-fallback="${leaderFallback}"
             onerror="this.onerror=null;this.src=this.dataset.fallback;">
        <div class="leaderboard-info">
          <div class="leaderboard-name">${window.utils.escapeHtml(leader.display_name || leader.email || leader.id)}</div>
          <div class="leaderboard-count">${leader.total_checkins || 0} check-ins</div>
        </div>
        <div class="leaderboard-badge">#${index + 1}</div>
      `;
      leaderboardList.appendChild(li);
    });
  }, 5);
}

// Heatmap toggle
function setupHeatmapToggle() {
  const toggleHeatmapBtn = document.getElementById('toggle-heatmap');
  if (!toggleHeatmapBtn || toggleHeatmapBtn.dataset.heatmapBound) return;

  toggleHeatmapBtn.addEventListener('click', () => {
    if (!heatmap) {
      window.utils.showToast('warning', 'Heatmap Not Ready', 'Please wait for the map to finish loading.');
      return;
    }

    const isVisible = heatmap.getMap() !== null;
    heatmap.setMap(isVisible ? null : map);
    toggleHeatmapBtn.textContent = isVisible ? 'Show Heatmap' : 'Hide Heatmap';
    toggleHeatmapBtn.setAttribute('aria-pressed', String(!isVisible));
    window.utils.showToast('info', 'Heatmap', isVisible ? 'Heatmap hidden' : 'Heatmap visible');
  });
  toggleHeatmapBtn.dataset.heatmapBound = '1';
}

// Expose globally
window.mapModule = {
  init: initMapInstance,
  setupFilters,
  setupHeatmapToggle,
  getMap: () => map,
  getHeatmap: () => heatmap,
  getVenueData: (id) => allVenues[id] || null,
  focusVenueOnMap,
  toggleFavoriteFromInfoWindow: async (id) => {
    if (!window.favorites) return;
    await window.favorites.toggle(id, allVenues[id]);
    // Refresh the open info window so the label and star state update
    // immediately (the halo refresh runs via the favorites onChange hook).
    const marker = window.markers[id];
    if (marker && marker._infoWindow && marker._infoWindow === openInfoWindow) {
      marker._infoWindow.setContent(buildInfoWindowContent(id));
    }
  }
};

// Global check-in/check-out functions
window.checkIn = async function(venueId) {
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
    window.utils.showLoading('Processing check-in...');
    await window.utils.handleAsyncOperation(
      () => window.api.checkIn(user.uid, venueId),
      'Check-in failed',
      2
    );
    window.utils.showToast('success', 'Checked In!', 'You\'ve checked in successfully.');
    
    if (window.router && window.router.getCurrentRoute() === `/venue/${venueId}`) {
      // Refresh venue detail page
      if (window.pages && window.pages.loadVenueDetail) {
        window.pages.loadVenueDetail(venueId);
      }
    }
  } catch (error) {
    // Error already handled
  } finally {
    window.utils.hideLoading();
  }
};

window.checkOut = async function(venueId) {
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
    window.utils.showLoading('Processing check-out...');
    await window.utils.handleAsyncOperation(
      () => window.api.checkOut(user.uid, venueId),
      'Check-out failed',
      2
    );
    window.utils.showToast('success', 'Checked Out!', 'Thanks for visiting!');
    
    if (window.router && window.router.getCurrentRoute() === `/venue/${venueId}`) {
      // Refresh venue detail page
      if (window.pages && window.pages.loadVenueDetail) {
        window.pages.loadVenueDetail(venueId);
      }
    }
  } catch (error) {
    // Error already handled
  } finally {
    window.utils.hideLoading();
  }
};

