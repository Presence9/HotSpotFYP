/**
 * Shared geo helpers. Kept in its own file so we can unit-test the
 * formula in Node without pulling in Google Maps.
 *
 * UMD-style wrapper: attaches to `window.geoUtil` in the browser and
 * to `module.exports` in Node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.geoUtil = api;
  }
}(typeof self !== 'undefined' ? self : this, function () {

  /**
   * Great-circle distance between two `{lat, lng}` points in kilometres.
   *
   * Implements the standard haversine formula with R = 6371 km (mean
   * Earth radius). A simple Euclidean distance on raw lat/lng would be
   * badly wrong away from the equator, so we need the spherical
   * version even for "Near Me" queries within a single city.
   *
   * @returns {number} Distance in km, or `NaN` for non-numeric input.
   */
  function haversineKm(a, b) {
    if (!a || !b ||
        typeof a.lat !== 'number' || typeof a.lng !== 'number' ||
        typeof b.lat !== 'number' || typeof b.lng !== 'number') {
      return NaN;
    }
    const toRad = (d) => (d * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const s1 = Math.sin(dLat / 2);
    const s2 = Math.sin(dLng / 2);
    const x = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
  }

  return { haversineKm };
}));
