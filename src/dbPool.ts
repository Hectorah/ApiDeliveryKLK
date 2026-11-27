import sql from 'mssql';
import { CONFIG } from './config.js';

let poolPromise: Promise<sql.ConnectionPool> | null = null;

/**
 * Pool compartido de SQL Server para muestreo GPS y persistencia de chat.
 */
export async function getSqlPool(): Promise<sql.ConnectionPool | null> {
  if (!CONFIG.db.user || !CONFIG.db.database) {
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
        console.warn('[dbPool] No se pudo conectar a SQL Server:', err.message);
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

export { sql };
