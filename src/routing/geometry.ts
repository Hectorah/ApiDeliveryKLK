export interface LatLngPoint {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6371000;

/**
 * Distancia Haversine entre dos coordenadas en metros.
 */
export function haversineMeters(a: LatLngPoint, b: LatLngPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Decodifica una polilínea codificada (algoritmo Google Polyline5 / OSRM).
 */
export function decodePolyline(encoded: string): LatLngPoint[] {
  const points: LatLngPoint[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let shift = 0;
    let result = 0;
    let byte = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    const dLng = (result & 1) !== 0 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

/**
 * Codifica una lista de puntos a formato Google Polyline5.
 */
export function encodePolyline(points: LatLngPoint[]): string {
  let lastLat = 0;
  let lastLng = 0;
  let output = '';

  const encodeValue = (v: number) => {
    let num = v < 0 ? ~(v << 1) : v << 1;
    let chunk = '';
    while (num >= 0x20) {
      chunk += String.fromCharCode((0x20 | (num & 0x1f)) + 63);
      num >>= 5;
    }
    chunk += String.fromCharCode(num + 63);
    return chunk;
  };

  for (const pt of points) {
    const lat = Math.round(pt.lat * 1e5);
    const lng = Math.round(pt.lng * 1e5);
    output += encodeValue(lat - lastLat);
    output += encodeValue(lng - lastLng);
    lastLat = lat;
    lastLng = lng;
  }
  return output;
}

/**
 * Calcula la distancia mínima (en metros) desde un punto GPS a una polilínea
 * usando proyección ortogonal local sobre cada segmento.
 */
export function distanceToPolylineMeters(
  point: LatLngPoint,
  polyline: LatLngPoint[]
): { minDistanceMeters: number; nearestSegmentIndex: number } {
  if (polyline.length === 0) {
    return { minDistanceMeters: Infinity, nearestSegmentIndex: 0 };
  }
  if (polyline.length === 1) {
    return { minDistanceMeters: haversineMeters(point, polyline[0]), nearestSegmentIndex: 0 };
  }

  const cosLat = Math.cos((point.lat * Math.PI) / 180);
  const toXY = (p: LatLngPoint) => ({
    x: p.lng * 111320 * cosLat,
    y: p.lat * 110540,
  });

  const p = toXY(point);
  let minDist = Infinity;
  let bestIdx = 0;

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = toXY(polyline[i]);
    const b = toXY(polyline[i + 1]);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;

    let t = 0;
    if (lenSq > 0) {
      t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
    }

    const projX = a.x + t * dx;
    const projY = a.y + t * dy;
    const dist = Math.hypot(p.x - projX, p.y - projY);

    if (dist < minDist) {
      minDist = dist;
      bestIdx = i;
    }
  }

  return { minDistanceMeters: minDist, nearestSegmentIndex: bestIdx };
}

/**
 * Estima la distancia restante real siguiendo los segmentos faltantes de la polilínea.
 */
export function estimateRemainingMeters(
  point: LatLngPoint,
  polyline: LatLngPoint[],
  nearestSegmentIndex: number
): number {
  if (polyline.length < 2) return 0;
  const nextIdx = Math.min(nearestSegmentIndex + 1, polyline.length - 1);
  let remaining = haversineMeters(point, polyline[nextIdx]);
  for (let i = nextIdx; i < polyline.length - 1; i++) {
    remaining += haversineMeters(polyline[i], polyline[i + 1]);
  }
  return Math.round(remaining);
}
