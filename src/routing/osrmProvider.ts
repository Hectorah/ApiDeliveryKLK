import { CONFIG } from '../config.js';
import {
  decodePolyline,
  encodePolyline,
  haversineMeters,
  LatLngPoint,
} from './geometry.js';
import { RouteResult, RouteStep, RoutingProvider } from './routingProvider.js';

interface OsrmStep {
  name?: string;
  distance?: number;
  maneuver?: {
    type?: string;
    modifier?: string;
    location?: [number, number];
  };
}

interface OsrmApiResponse {
  code?: string;
  routes?: Array<{
    geometry: string;
    distance: number;
    duration: number;
    legs?: Array<{
      steps?: OsrmStep[];
    }>;
  }>;
}

function buildSpanishInstruction(type: string, modifier: string, street: string): string {
  const onStreet = street ? ` en ${street}` : '';
  if (type === 'depart') return street ? `Sal hacia ${street}` : 'Inicia el recorrido';
  if (type === 'arrive') return 'Has llegado al destino';
  if (type === 'roundabout' || type === 'rotary') {
    return street ? `Toma la rotonda hacia ${street}` : 'Entra en la rotonda';
  }
  switch (modifier) {
    case 'right':
      return `Gira a la derecha${onStreet}`;
    case 'sharp right':
      return `Gira cerrado a la derecha${onStreet}`;
    case 'slight right':
      return `Mantente a la derecha${onStreet}`;
    case 'left':
      return `Gira a la izquierda${onStreet}`;
    case 'sharp left':
      return `Gira cerrado a la izquierda${onStreet}`;
    case 'slight left':
      return `Mantente a la izquierda${onStreet}`;
    case 'uturn':
      return `Da vuelta en U${onStreet}`;
    default:
      return street ? `Continúa por ${street}` : 'Continúa recto';
  }
}

/**
 * Implementación gratuita usando OSRM (con steps=true para navegación giro-a-giro en la app).
 */
export class OsrmRoutingProvider implements RoutingProvider {
  readonly name = 'osrm';

  async calculateRoute(
    origin: LatLngPoint,
    destination: LatLngPoint
  ): Promise<RouteResult> {
    const url =
      `${CONFIG.routing.osrmBaseUrl}/route/v1/driving/` +
      `${origin.lng},${origin.lat};${destination.lng},${destination.lat}` +
      `?overview=full&geometries=polyline&steps=true`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.routing.timeoutMs);

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'KLK-Delivery-Tracking/1.0' },
      });

      if (!res.ok) {
        throw new Error(`OSRM HTTP ${res.status}`);
      }

      const json = (await res.json()) as OsrmApiResponse;
      const route = json.routes?.[0];
      if (json.code !== 'Ok' || !route || !route.geometry) {
        throw new Error(`OSRM sin ruta válida (${json.code || 'unknown'})`);
      }

      const points = decodePolyline(route.geometry);
      const rawSteps = route.legs?.[0]?.steps || [];
      const steps: RouteStep[] = rawSteps
        .filter((s) => Array.isArray(s.maneuver?.location) && s.maneuver!.location!.length === 2)
        .map((s) => {
          const mType = s.maneuver?.type || 'continue';
          const mMod = s.maneuver?.modifier || 'straight';
          const street = (s.name || '').trim();
          const [lng, lat] = s.maneuver!.location!;
          return {
            instruction: buildSpanishInstruction(mType, mMod, street),
            street_name: street,
            distance_meters: Math.round(s.distance || 0),
            maneuver_type: mType,
            maneuver_modifier: mMod,
            lat,
            lng,
          };
        });

      return {
        encoded_polyline: route.geometry,
        points,
        distance_meters: Math.round(route.distance),
        duration_seconds: Math.max(60, Math.round(route.duration)),
        steps,
        provider: this.name,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[OsrmRoutingProvider] Fallback a ruta directa: ${msg}`);
      return this.buildFallbackRoute(origin, destination);
    } finally {
      clearTimeout(timer);
    }
  }

  private buildFallbackRoute(
    origin: LatLngPoint,
    destination: LatLngPoint
  ): RouteResult {
    const pts = [origin, destination];
    const dist = Math.round(haversineMeters(origin, destination));
    const dur = Math.max(60, Math.round(dist / 6.94));
    return {
      encoded_polyline: encodePolyline(pts),
      points: pts,
      distance_meters: dist,
      duration_seconds: dur,
      steps: [
        {
          instruction: 'Dirígete hacia el punto de entrega',
          street_name: '',
          distance_meters: dist,
          maneuver_type: 'depart',
          maneuver_modifier: 'straight',
          lat: destination.lat,
          lng: destination.lng,
        },
      ],
      provider: 'fallback_direct',
    };
  }
}

export function createRoutingProvider(): RoutingProvider {
  return new OsrmRoutingProvider();
}
