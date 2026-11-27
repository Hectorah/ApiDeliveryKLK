import 'dotenv/config';

export const CONFIG = {
  port: Number(process.env.PORT || 3010),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  jwtSecret:
    process.env.DELIVERY_JWT_SECRET ||
    'klk-delivery-jwt-secret-cambiar-en-produccion',
  internalSecret:
    process.env.TRACKING_INTERNAL_SECRET ||
    'klk-tracking-internal-secret',
  gpsSampleSeconds: Math.max(15, Number(process.env.GPS_DB_SAMPLE_SECONDS || 45)),
  enableDbSampling: process.env.ENABLE_DB_SAMPLING === 'true',
  routing: {
    provider: (process.env.ROUTING_PROVIDER || 'osrm').toLowerCase(),
    osrmBaseUrl: (process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').replace(/\/+$/, ''),
    deviationMeters: Math.max(40, Number(process.env.ROUTE_DEVIATION_METERS || 90)),
    recalcCooldownMs: Math.max(10, Number(process.env.ROUTE_RECALC_COOLDOWN_SECONDS || 20)) * 1000,
    timeoutMs: Math.max(2000, Number(process.env.ROUTING_TIMEOUT_MS || 10000)),
  },
  db: {
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 1433),
    user: process.env.DATABASE_USERNAME || '',
    password: process.env.DATABASE_PASSWORD || '',
    database: process.env.DATABASE_NAME || '',
    encrypt: process.env.DATABASE_ENCRYPT === 'true',
  },
};
