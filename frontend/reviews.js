/**
 * Venue reviews UI module.
 *
 * Responsibilities:
 *   - Subscribe to /venues/{id}/reviews in real time.
 *   - Render the summary (avg stars + count), the review list, and the
 *     "write your review" form.
 *   - Own the form state (rating picker, text area, submit / delete).
 *   - Tear down cleanly when the user navigates away so we don't leak
 *     Firestore listeners between venues.
 *
 * Consumed by pages.js; see the bottom of loadVenueDetail.
 */

(function () {
  const MAX_TEXT = 500;
  let state = null; // { venueId, venueData, rootEl, reviews, unsubscribe, draftRating, isSubmitting }

  /**
   * Coerce a Firestore Timestamp / Date / millis value to a Date.
   * Returns null if we can't figure it out.
   */
  function toDate(v) {
    if (!v) return null;
    if (v instanceof Date) return v;
    if (typeof v.toDate === 'function') return v.toDate();
    if (typeof v.toMillis === 'function') return new Date(v.toMillis());
    if (typeof v === 'number') return new Date(v);
    return null;
  }

  function currentUser() {
    return (window.auth && window.auth.currentUser) || null;
  }

  function isOwnerOfVenue() {
    if (!state || !state.venueData) return false;
    const u = currentUser();
    if (!u) return false;
    return state.venueData.owner_uid && state.venueData.owner_uid === u.uid;
  }

  function myReview() {
    if (!state) return null;
    const u = currentUser();
    if (!u) return null;
    return (state.reviews || []).find(r => r.user_id === u.uid) || null;
  }

  function averageRating() {
    if (!state || !state.reviews || state.reviews.length === 0) return 0;
    const sum = state.reviews.reduce((acc, r) => acc + (Number(r.rating) || 0), 0);
    return sum / state.reviews.length;
  }

  /**
   * Render N stars for a given rating. Used in both the summary block
   * and each individual review card.
   *
   * @param {number} rating  0..5, may be fractional (averages use this)
   * @param {object} opts    { size: 'sm' | 'md' | 'lg' }
   */
  function starsHtml(rating, opts) {
    const size = (opts && opts.size) || 'md';
    const rounded = Math.round((Number(rating) || 0) * 2) / 2; // to nearest 0.5
    const full = Math.floor(rounded);
    const half = rounded - full === 0.5;
    const empty = 5 - full - (half ? 1 : 0);
    const parts = [];
    for (let i = 0; i < full; i++) parts.push('<span class="star star--full">★</span>');
    if (half) parts.push('<span class="star star--half">★</span>');
    for (let i = 0; i < empty; i++) parts.push('<span class="star star--empty">☆</span>');
    return `<span class="stars stars--${size}" aria-label="${rounded} out of 5 stars">${parts.join('')}</span>`;
  }

  /**
   * Interactive star picker for the write-a-review form. Clicking a
   * star sets state.draftRating and re-renders. Keyboard: left/right
   * arrow keys adjust, Enter submits.
   */
  function starPickerHtml(selected) {
    const value = Number(selected) || 0;
    let html = '<div class="star-picker" role="radiogroup" aria-label="Your rating">';
    for (let i = 1; i <= 5; i++) {
      const on = i <= value;
      html += `
        <button type="button" class="star-picker__btn ${on ? 'is-on' : ''}"
                role="radio" aria-checked="${on}" aria-label="${i} star${i > 1 ? 's' : ''}"
                data-rating="${i}">${on ? '★' : '☆'}</button>
      `;
    }
    html += '</div>';
    return html;
  }

  /** HTML for the summary block: average stars, N reviews total. */
  function renderSummary() {
    const avg = averageRating();
    const count = (state.reviews || []).length;
    if (count === 0) {
      return `
        <div class="reviews-summary reviews-summary--empty">
          <div class="reviews-summary__avg">—</div>
          <div class="reviews-summary__meta">No reviews yet. Be the first!</div>
        </div>
      `;
    }
    return `
      <div class="reviews-summary">
        <div class="reviews-summary__avg">${avg.toFixed(1)}</div>
        <div class="reviews-summary__details">
          ${starsHtml(avg, { size: 'lg' })}
          <div class="reviews-summary__meta">
            Based on ${count} review${count !== 1 ? 's' : ''}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * HTML for the "write / edit your review" form.
   * Hidden when the user isn't signed in, or when they own the venue
   * (so a business can't artificially star their own place).
   */
  function renderForm() {
    const user = currentUser();
    if (!user) {
      return `
        <div class="reviews-form-gate">
          <p>Sign in to leave a review.</p>
        </div>
      `;
    }
    if (isOwnerOfVenue()) {
      return `
        <div class="reviews-form-gate">
          <p>You own this venue — reviews come from your visitors.</p>
        </div>
      `;
    }
    const mine = myReview();
    const draftRating = state.draftRating != null ? state.draftRating : (mine ? mine.rating : 0);
    const draftText = state.draftText != null ? state.draftText : (mine ? mine.text || '' : '');
    const remaining = MAX_TEXT - (draftText || '').length;

    return `
      <form class="reviews-form" data-reviews-form>
        <label class="reviews-form__label">${mine ? 'Update your review' : 'Write a review'}</label>
        ${starPickerHtml(draftRating)}
        <textarea class="reviews-form__text" maxlength="${MAX_TEXT}"
                  placeholder="What was it like? (optional)"
                  aria-label="Review text">${window.utils.escapeHtml(draftText)}</textarea>
        <div class="reviews-form__actions">
          <span class="reviews-form__counter" aria-live="polite">${remaining} left</span>
          <div class="reviews-form__buttons">
            ${mine ? '<button type="button" class="secondary" data-reviews-delete>Delete</button>' : ''}
            <button type="submit" class="primary" ${state.isSubmitting ? 'disabled' : ''}>
              ${state.isSubmitting ? 'Saving…' : (mine ? 'Update review' : 'Post review')}
            </button>
          </div>
        </div>
      </form>
    `;
  }

  function renderReviewItem(r) {
    const me = currentUser();
    const isMine = !!(me && r.user_id === me.uid);
    const when = toDate(r.updated_at || r.created_at);
    const whenText = when ? window.utils.timeSince(when) : '';
    const avatar = r.user_avatar
      ? `<img class="review-card__avatar" src="${window.utils.escapeHtml(r.user_avatar)}" alt="" />`
      : `<div class="review-card__avatar review-card__avatar--placeholder">${(r.user_name || '?').charAt(0).toUpperCase()}</div>`;

    return `
      <li class="review-card ${isMine ? 'review-card--mine' : ''}" data-review-id="${window.utils.escapeHtml(r.id)}">
        <div class="review-card__header">
          ${avatar}
          <div class="review-card__who">
            <div class="review-card__name">
              ${window.utils.escapeHtml(r.user_name || 'Anonymous')}
              ${isMine ? '<span class="review-card__mine-badge">You</span>' : ''}
            </div>
            <div class="review-card__meta">
              ${starsHtml(r.rating, { size: 'sm' })}
              <span class="review-card__when">${whenText}</span>
            </div>
          </div>
        </div>
        ${r.text ? `<p class="review-card__text">${window.utils.escapeHtml(r.text)}</p>` : ''}
      </li>
    `;
  }

  function renderList() {
    const reviews = state.reviews || [];
    if (reviews.length === 0) {
      return '<p class="reviews-list__empty">No reviews yet.</p>';
    }
    // Put the signed-in user's review first so they can easily edit it.
    const me = currentUser();
    const sorted = [...reviews].sort((a, b) => {
      if (me) {
        if (a.user_id === me.uid) return -1;
        if (b.user_id === me.uid) return 1;
      }
      const aT = toDate(a.created_at)?.getTime() || 0;
      const bT = toDate(b.created_at)?.getTime() || 0;
      return bT - aT;
    });
    return `<ul class="reviews-list">${sorted.map(renderReviewItem).join('')}</ul>`;
  }

  function render() {
    if (!state || !state.rootEl) return;
    state.rootEl.innerHTML = `
      ${renderSummary()}
      ${renderForm()}
      <div class="reviews-list-wrapper">${renderList()}</div>
    `;
    wireFormHandlers();
  }

  function wireFormHandlers() {
    const root = state.rootEl;
    const form = root.querySelector('[data-reviews-form]');
    if (!form) return;

    // Star picker — click and keyboard.
    const picker = form.querySelector('.star-picker');
    if (picker) {
      picker.addEventListener('click', (e) => {
        const btn = e.target.closest('.star-picker__btn');
        if (!btn) return;
        const r = Number(btn.dataset.rating);
        if (r >= 1 && r <= 5) {
          state.draftRating = r;
          // Also persist current textarea value into draftText so we
          // don't wipe what the user typed on re-render.
          const ta = form.querySelector('.reviews-form__text');
          if (ta) state.draftText = ta.value;
          render();
        }
      });
    }

    const textarea = form.querySelector('.reviews-form__text');
    const counter = form.querySelector('.reviews-form__counter');
    if (textarea) {
      textarea.addEventListener('input', () => {
        state.draftText = textarea.value;
        if (counter) counter.textContent = `${MAX_TEXT - textarea.value.length} left`;
      });
    }

    form.addEventListener('submit', (e) => {
      e.preventDefault();
      handleSubmit();
    });

    const delBtn = form.querySelector('[data-reviews-delete]');
    if (delBtn) {
      delBtn.addEventListener('click', handleDelete);
    }
  }

  /**
   * Submit the draft review. Runs through `submitReview` on the API
   * layer, which upserts by user id so a repeat submission just edits
   * the previous one. Surfaces failure via a toast so the user knows
   * their input wasn't lost.
   */
  async function handleSubmit() {
    const user = currentUser();
    if (!user) {
      window.utils.showToast('error', 'Sign in required', 'Please sign in to leave a review.');
      return;
    }
    const rating = state.draftRating != null
      ? state.draftRating
      : (myReview() ? myReview().rating : 0);
    if (!rating || rating < 1 || rating > 5) {
      window.utils.showToast('warning', 'Pick a rating', 'Tap the stars above to choose 1–5.');
      return;
    }
    const text = (state.draftText != null
      ? state.draftText
      : (myReview() ? myReview().text || '' : '')).slice(0, MAX_TEXT);

    state.isSubmitting = true;
    render();
    try {
      await window.api.submitReview(user.uid, state.venueId, { rating, text });
      state.draftRating = null;
      state.draftText = null;
      window.utils.showToast('success', 'Review posted', 'Thanks for sharing.');
    } catch (err) {
      console.error('submitReview failed:', err);
      const msg = (err && err.message) || 'Could not save your review.';
      window.utils.showToast('error', 'Could not save review', msg);
    } finally {
      state.isSubmitting = false;
      // The onSnapshot listener will fire with the new review; render()
      // here so the button text flips back to Saving→Update immediately.
      render();
    }
  }

  async function handleDelete() {
    const user = currentUser();
    if (!user) return;
    if (!confirm('Delete your review?')) return;
    try {
      await window.api.deleteReview(user.uid, state.venueId);
      state.draftRating = null;
      state.draftText = null;
      window.utils.showToast('success', 'Review deleted', '');
    } catch (err) {
      console.error('deleteReview failed:', err);
      window.utils.showToast('error', 'Could not delete review', err.message || '');
    }
  }

  /**
   * Attach the reviews section to a container element for a specific
   * venue. Subsequent calls with the SAME venueId only refresh the
   * venueData reference (useful when the venue subscription fires).
   */
  function mount(venueId, venueData, rootEl) {
    if (!rootEl || !venueId) return;

    // Same venue as already mounted — refresh the venueData reference
    // silently. We only re-render if something that affects the UI
    // (specifically, the owner gate) actually changed; otherwise we'd
    // wipe a half-typed review every time occupancy ticks.
    if (state && state.venueId === venueId && state.rootEl === rootEl) {
      const prevOwner = state.venueData && state.venueData.owner_uid;
      const nextOwner = venueData && venueData.owner_uid;
      state.venueData = venueData || {};
      if (prevOwner !== nextOwner) render();
      return;
    }

    unmount();
    state = {
      venueId,
      venueData: venueData || {},
      rootEl,
      reviews: [],
      unsubscribe: null,
      draftRating: null,
      draftText: null,
      isSubmitting: false
    };

    rootEl.innerHTML = '<p class="reviews-list__empty">Loading reviews…</p>';

    state.unsubscribe = window.api.subscribeToVenueReviews(venueId, (reviews) => {
      if (!state || state.venueId !== venueId) return;
      state.reviews = reviews || [];
      render();
    });
  }

  /**
   * Detach the Firestore listener and wipe module state. Called by
   * `clearSubscriptions()` in pages.js whenever the user navigates away
   * from a venue detail page.
   */
  function unmount() {
    if (!state) return;
    try { state.unsubscribe && state.unsubscribe(); } catch (_) {}
    state = null;
  }

  window.reviews = { mount, unmount };
})();
