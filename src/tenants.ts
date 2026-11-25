import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export interface TenantEntry {
  codigo_tienda: string;
  nombre_comercial: string;
  logo_url: string | null;
  color_primario: string;
  api_base_url: string;
  socket_url: string;
  activo: boolean;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TENANTS_PATH = path.resolve(__dirname, '..', 'tenants.json');

/**
 * Lee el directorio central de clientes (tenants.json) con recarga dinámica
 * para permitir agregar nuevos clientes KLK sin reiniciar el servicio.
 */
export function loadTenants(): TenantEntry[] {
  try {
    const raw = fs.readFileSync(TENANTS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[TenantDirectory] Error leyendo tenants.json:', err);
    return [];
  }
}

export function findTenantByCode(code: string): TenantEntry | null {
  const norm = code.trim().toLowerCase();
  if (!norm) return null;
  const tenants = loadTenants();
  return (
    tenants.find(
      (t) => t.codigo_tienda.trim().toLowerCase() === norm && t.activo
    ) || null
  );
}
