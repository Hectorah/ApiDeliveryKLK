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
  db: {
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT || 1433),
    user: process.env.DATABASE_USERNAME || '',
    password: process.env.DATABASE_PASSWORD || '',
    database: process.env.DATABASE_NAME || '',
    encrypt: process.env.DATABASE_ENCRYPT === 'true',
  },
};
