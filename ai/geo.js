const EARTH_RADIUS_KM = 6371;

const toRad = (degrees) => degrees * Math.PI / 180;

const isValidGps = (gps) => !!gps
    && Number.isFinite(gps.lat) && Number.isFinite(gps.long)
    && gps.lat >= -90 && gps.lat <= 90 && gps.long >= -180 && gps.long <= 180
    && !(gps.lat === 0 && gps.long === 0);   // 0,0 is the default of an unset location

const haversineKm = (a, b) => {
    const dLat = toRad(b.lat - a.lat);
    const dLong = toRad(b.long - a.long);
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLong / 2) ** 2;
    return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
};

// What leaves the backend: about 1 km precision with 2 decimals. The stored GPS stays exact.
const roundGps = (gps, decimals = 2) => {
    const factor = 10 ** decimals;
    return {
        lat: Math.round(gps.lat * factor) / factor,
        long: Math.round(gps.long * factor) / factor,
    };
};

// GeoJSON point for the 2dsphere index of aiSchedules
const toGeoPoint = (gps) => ({type: 'Point', coordinates: [gps.long, gps.lat]});

module.exports = {haversineKm, roundGps, isValidGps, toGeoPoint};
