import { LatLngPoint } from './geometry.js';

export interface RouteStep {
  instruction: string;
  street_name: string;
  distance_meters: number;
  maneuver_type: string;
  maneuver_modifier: string;
  lat: number;
  lng: number;
}

export interface RouteResult {
  encoded_polyline: string;
  points: LatLngPoint[];
  distance_meters: number;
  duration_seconds: number;
  steps: RouteStep[];
  provider: string;
}

/**
 * Contrato desacoplado (Patrón Strategy) para motores de ruteo.
 */
export interface RoutingProvider {
  readonly name: string;
  calculateRoute(origin: LatLngPoint, destination: LatLngPoint): Promise<RouteResult>;
}
