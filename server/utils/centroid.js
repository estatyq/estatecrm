/**
 * server/utils/centroid.js
 *
 * Обчислення центроїду області для теплової карти клієнтів.
 * Використовується у `client-capture` (Req 3.2).
 *
 * Пріоритет джерел:
 *   1. polygonFeature (GeoJSON Feature / FeatureCollection / Geometry)
 *      — намальована на мапі область
 *   2. selectedLocation — координати з Mapest LocationStats
 *      (coords як [lat, lng] — Leaflet style)
 *   3. null — клієнт не зʼявиться на тепловій карті
 *
 * ВАЖЛИВО про координати:
 *   - GeoJSON стандарт: [lng, lat]
 *   - Leaflet / Mapest LocationStats.coords: [lat, lng]
 *   Обидва формати трапляються — функції чітко розрізняють де що.
 */

const inLatRange = (v) => Number.isFinite(v) && v >= -90 && v <= 90;
const inLngRange = (v) => Number.isFinite(v) && v >= -180 && v <= 180;

/**
 * Витягнути всі координатні пари з GeoJSON Geometry.
 *
 * Підтримує Polygon / MultiPolygon / LineString / MultiLineString /
 * Point / MultiPoint. Координати у GeoJSON завжди `[lng, lat]`.
 * Повертає масив `{lat, lng}` (наш внутрішній формат).
 */
const collectCoordinates = (geometry) => {
    if (!geometry || typeof geometry !== 'object') return [];
    const type = String(geometry.type || '');
    const coords = geometry.coordinates;
    if (!coords) return [];

    const points = [];

    const pushIfValid = (pair) => {
        if (!Array.isArray(pair) || pair.length < 2) return;
        // GeoJSON: [lng, lat]
        const lng = Number(pair[0]);
        const lat = Number(pair[1]);
        if (inLatRange(lat) && inLngRange(lng)) {
            points.push({ lat, lng });
        }
    };

    if (type === 'Point') {
        pushIfValid(coords);
    } else if (type === 'LineString' || type === 'MultiPoint') {
        coords.forEach((c) => pushIfValid(c));
    } else if (type === 'Polygon' || type === 'MultiLineString') {
        coords.forEach((ring) => {
            if (Array.isArray(ring)) ring.forEach((c) => pushIfValid(c));
        });
    } else if (type === 'MultiPolygon') {
        coords.forEach((polygon) => {
            if (Array.isArray(polygon)) {
                polygon.forEach((ring) => {
                    if (Array.isArray(ring)) ring.forEach((c) => pushIfValid(c));
                });
            }
        });
    }

    return points;
};

/**
 * Обчислити центроїд як середнє арифметичне всіх координат.
 *
 * Підтримує три формати на вході:
 *   - GeoJSON Feature        (`{type:'Feature', geometry:{...}}`)
 *   - GeoJSON FeatureCollection (`{type:'FeatureCollection', features:[{geometry:{...}}, ...]}`)
 *   - GeoJSON Geometry напряму (`{type:'Polygon', coordinates:[[...]]}`)
 *
 * Повертає `{lat, lng}` у валідному діапазоні або `null`.
 */
export const computeCentroidFromPolygon = (polygonFeature) => {
    if (!polygonFeature || typeof polygonFeature !== 'object') return null;

    // Розгорнути всі підтримувані обгортки до набору геометрій
    const geometries = [];
    if (polygonFeature.type === 'FeatureCollection' && Array.isArray(polygonFeature.features)) {
        for (const feat of polygonFeature.features) {
            if (feat?.geometry) geometries.push(feat.geometry);
            else if (feat?.type && feat?.coordinates) geometries.push(feat);
        }
    } else if (polygonFeature.type === 'Feature' && polygonFeature.geometry) {
        geometries.push(polygonFeature.geometry);
    } else if (polygonFeature.type && polygonFeature.coordinates) {
        // raw Geometry
        geometries.push(polygonFeature);
    }

    if (geometries.length === 0) return null;

    const allPoints = [];
    for (const g of geometries) {
        const pts = collectCoordinates(g);
        for (const p of pts) allPoints.push(p);
    }

    if (allPoints.length === 0) return null;

    let sumLat = 0;
    let sumLng = 0;
    for (const p of allPoints) {
        sumLat += p.lat;
        sumLng += p.lng;
    }
    const lat = sumLat / allPoints.length;
    const lng = sumLng / allPoints.length;

    if (!inLatRange(lat) || !inLngRange(lng)) return null;

    return { lat, lng };
};

/**
 * Висмикнути lat/lng з selectedLocation.
 *
 * Mapest LocationStats формат: `{coords: [lat, lng]}` (Leaflet-style).
 * Альтернативи (defensive):
 *   - {lat, lng} напряму
 *   - {coordinates: {lat, lng}}
 */
const extractLatLngFromLocation = (selectedLocation) => {
    if (!selectedLocation || typeof selectedLocation !== 'object') return null;

    // 1. Mapest LocationStats.coords = [lat, lng]
    if (Array.isArray(selectedLocation.coords) && selectedLocation.coords.length >= 2) {
        const lat = Number(selectedLocation.coords[0]);
        const lng = Number(selectedLocation.coords[1]);
        if (inLatRange(lat) && inLngRange(lng)) {
            return { lat, lng };
        }
    }

    // 2. Direct {lat, lng}
    const directLat = Number(selectedLocation.lat);
    const directLng = Number(selectedLocation.lng);
    if (inLatRange(directLat) && inLngRange(directLng)) {
        return { lat: directLat, lng: directLng };
    }

    // 3. Nested coordinates object
    if (selectedLocation.coordinates && typeof selectedLocation.coordinates === 'object') {
        const lat = Number(selectedLocation.coordinates.lat);
        const lng = Number(selectedLocation.coordinates.lng);
        if (inLatRange(lat) && inLngRange(lng)) {
            return { lat, lng };
        }
    }

    return null;
};

/**
 * Головна функція — обчислює центроїд запиту згідно пріоритету з Req 3.2.
 *
 * @returns {{lat: number, lng: number} | null}
 */
export const computeRequestCentroid = ({ filters, selectedLocation, polygonFeature } = {}) => {
    // Priority 1: polygon (з малювання на мапі)
    const fromPolygon = computeCentroidFromPolygon(polygonFeature);
    if (fromPolygon) return fromPolygon;

    // Priority 2: explicit location coords (з вибору міста/району)
    const fromLocation = extractLatLngFromLocation(selectedLocation);
    if (fromLocation) return fromLocation;

    // Priority 3: district/city via filters — на майбутнє, через окремий
    // lookup сервіс. Поки не реалізовано — повертаємо null.
    return null;
};
