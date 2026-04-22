/**
 * Keyboard Shortcuts and Navigation
 * =================================
 *
 * Adds a small set of power-user shortcuts:
 *   `/`           focus the venue search box
 *   `Ctrl/Cmd+K`  same
 *   `Ctrl/Cmd+1`  go to /dashboard
 *   `Ctrl/Cmd+2`  go to /analytics
 *   `Ctrl/Cmd+3`  go to /profile
 *   `Arrow keys`  pan the dashboard map
 *   `Escape`      close the mobile menu
 *   `Shift+?`     open the shortcuts cheat-sheet modal
 *
 * Gotcha worth explaining: `?` requires Shift on US / UK layouts, so
 * matching `e.key === '?' && e.shiftKey` is the only combination that
 * reliably fires; a plain `?` handler would never trigger.
 */

/** Register the global `keydown` listener. */
function initKeyboardShortcuts() {
  // Search shortcut (Ctrl/Cmd + K or /)
  let searchInput = null;
  
  document.addEventListener('keydown', (e) => {
    // Don't trigger if typing in input/textarea
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
      // Allow '/' to focus search when typing elsewhere
      if (e.key === '/' && e.target.id !== 'venue-search') {
        e.preventDefault();
        focusSearch();
      }
      return;
    }
    
    // Slash (/) to focus search
    if (e.key === '/') {
      e.preventDefault();
      focusSearch();
      return;
    }
    
    // Escape to close mobile menu
    if (e.key === 'Escape') {
      closeMobileMenu();
      return;
    }

    // Ctrl/Cmd + K for search
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      focusSearch();
      return;
    }

    // Shift + ? opens the keyboard shortcuts modal.
    // (On most layouts `?` is the shifted character of `/`, so we check
    // shiftKey explicitly to avoid clashing with the `/` search shortcut.)
    if (e.key === '?' && e.shiftKey) {
      e.preventDefault();
      showKeyboardShortcuts();
      return;
    }

    // Number keys for navigation (when not typing)
    if (e.ctrlKey || e.metaKey) {
      switch(e.key) {
        case '1':
          e.preventDefault();
          if (window.router) window.router.navigate('/dashboard');
          break;
        case '2':
          e.preventDefault();
          if (window.router) window.router.navigate('/analytics');
          break;
        case '3':
          e.preventDefault();
          if (window.router) window.router.navigate('/profile');
          break;
      }
    }
    
    // Arrow keys for map navigation (when map is focused)
    if (document.getElementById('page-dashboard')?.style.display !== 'none') {
      if (e.key.startsWith('Arrow') && window.map) {
        const panDistance = 50;
        const center = window.map.getCenter();
        
        switch(e.key) {
          case 'ArrowUp':
            e.preventDefault();
            window.map.panBy(0, -panDistance);
            break;
          case 'ArrowDown':
            e.preventDefault();
            window.map.panBy(0, panDistance);
            break;
          case 'ArrowLeft':
            e.preventDefault();
            window.map.panBy(-panDistance, 0);
            break;
          case 'ArrowRight':
            e.preventDefault();
            window.map.panBy(panDistance, 0);
            break;
        }
      }
    }
  });
  
  function focusSearch() {
    const searchInput = document.getElementById('venue-search');
    if (searchInput && document.getElementById('page-dashboard')?.style.display !== 'none') {
      searchInput.focus();
      searchInput.select();
    }
  }
  
  function closeMobileMenu() {
    const mobileNav = document.getElementById('mobile-nav');
    if (mobileNav && mobileNav.style.display !== 'none') {
      mobileNav.style.display = 'none';
    }
  }
}

/**
 * Build and show the "Keyboard Shortcuts" modal.
 * Kept in plain DOM (no template engine) so it works even if the
 * Google Maps script hasn't loaded yet.
 */
function showKeyboardShortcuts() {
  const shortcuts = [
    { key: '/', description: 'Focus search' },
    { key: 'Ctrl/Cmd + K', description: 'Focus search' },
    { key: 'Shift + ?', description: 'Show this shortcuts list' },
    { key: 'Escape', description: 'Close mobile menu' },
    { key: 'Ctrl/Cmd + 1', description: 'Go to dashboard' },
    { key: 'Ctrl/Cmd + 2', description: 'Go to analytics' },
    { key: 'Ctrl/Cmd + 3', description: 'Go to profile' },
    { key: 'Arrow Keys', description: 'Pan map (on dashboard)' }
  ];
  
  const modal = document.createElement('div');
  modal.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10000;
  `;
  
  modal.innerHTML = `
    <div class="card" style="max-width: 500px; max-height: 80vh; overflow-y: auto;">
      <h3 style="margin-top: 0;">Keyboard Shortcuts</h3>
      <div style="display: flex; flex-direction: column; gap: 12px;">
        ${shortcuts.map(s => `
          <div style="display: flex; justify-content: space-between; padding: 8px; border-bottom: 1px solid var(--border);">
            <span>${s.description}</span>
            <kbd style="background: var(--light-secondary); padding: 4px 8px; border-radius: 4px; font-family: monospace; font-size: 12px;">${s.key}</kbd>
          </div>
        `).join('')}
      </div>
      <button onclick="this.closest('[style*=\"position: fixed\"]').remove()" style="margin-top: 20px; width: 100%;">
        Close
      </button>
    </div>
  `;
  
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      modal.remove();
    }
  });
  
  document.body.appendChild(modal);
}

// Initialize on load
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    initKeyboardShortcuts();
  });
}

