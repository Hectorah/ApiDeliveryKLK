import sql from 'mssql';
import { CONFIG } from './config.js';

let poolPromise: Promise<sql.ConnectionPool> | null = null;
const lastPersistedByEntrega = new Map<number, number>();

async function getPool(): Promise<sql.ConnectionPool | null> {
  if (!CONFIG.enableDbSampling || !CONFIG.db.user || !CONFIG.db.database) {
    return null;
  }
  if (!poolPromise) {
    const [server, instanceName] = CONFIG.db.host.includes('\\')
      ? CONFIG.db.host.split('\\')
      : [CONFIG.db.host, undefined];

    const options: sql.IOptions = {
      encrypt: CONFIG.db.encrypt,
      trustServerCertificate: true,
    };
    if (instanceName) options.instanceName = instanceName;

    poolPromise = new sql.ConnectionPool({
      server,
      port: CONFIG.db.port,
      user: CONFIG.db.user,
      password: CONFIG.db.password,
      database: CONFIG.db.database,
      options,
      pool: { max: 8, min: 1, idleTimeoutMillis: 30000 },
    })
      .connect()
      .catch((err) => {
        console.warn('[dbSampler] No se pudo conectar a SQL Server:', err.message);
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

export interface GpsSampleInput {
  entregaId: number;
  repartidorId: number;
  latitud: number;
  longitud: number;
  rumbo?: number | null;
  velocidad?: number | null;
  precision?: number | null;
}

/**
 * Persiste una muestra de ubicación en dbo.ubicaciones_entrega solo cada
 * CONFIG.gpsSampleSeconds segundos (30-60s), evitando saturar SQL Server con
 * el streaming en tiempo real de cada 4 segundos.
 */
export async function maybePersistSample(sample: GpsSampleInput): Promise<void> {
  if (!CONFIG.enableDbSampling) return;

  const now = Date.now();
  const last = lastPersistedByEntrega.get(sample.entregaId) || 0;
  if (now - last < CONFIG.gpsSampleSeconds * 1000) {
    return;
  }
  lastPersistedByEntrega.set(sample.entregaId, now);

  try {
    const pool = await getPool();
    if (!pool) return;

    await pool
      .request()
      .input('entrega_id', sql.BigInt, sample.entregaId)
      .input('repartidor_id', sql.BigInt, sample.repartidorId)
      .input('lat', sql.Decimal(13, 10), sample.latitud)
      .input('lng', sql.Decimal(13, 10), sample.longitud)
      .input('rumbo', sql.Decimal(5, 2), sample.rumbo ?? null)
      .input('vel', sql.Decimal(6, 2), sample.velocidad ?? null)
      .input('prec', sql.Decimal(7, 2), sample.precision ?? null)
      .query(`
        INSERT INTO dbo.ubicaciones_entrega (
          entrega_id, repartidor_id, latitud, longitud, rumbo, velocidad_kmh, precision_metros
        )
        VALUES (@entrega_id, @repartidor_id, @lat, @lng, @rumbo, @vel, @prec);

        UPDATE dbo.repartidores
        SET ultima_latitud = @lat,
            ultima_longitud = @lng,
            ultimo_rumbo = @rumbo,
            ultima_ubicacion_en = SYSDATETIMEOFFSET(),
            actualizado_en = SYSDATETIMEOFFSET()
        WHERE id = @repartidor_id;
      `);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn('[dbSampler] Error guardando muestra GPS:', msg);
  }
}

export function clearEntregaSampleState(entregaId: number): void {
  lastPersistedByEntrega.delete(entregaId);
}
