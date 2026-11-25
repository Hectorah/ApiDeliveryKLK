import http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { CONFIG } from './config.js';
import { findTenantByCode } from './tenants.js';
import { clearEntregaSampleState, maybePersistSample } from './dbSampler.js';

interface AuthClaims {
  rol: 'REPARTIDOR' | 'CLIENTE' | 'ADMIN';
  codigo_tienda: string;
  sucursal_id: string;
  repartidor_id?: number;
  usuario_id?: number | string;
  pedido_id?: number;
  entrega_id?: number;
  token_version?: number;
}

interface LastLocationRecord {
  entrega_id: number;
  pedido_id: number;
  repartidor_id: number;
  sucursal_id: string;
  codigo_tienda: string;
  latitud: number;
  longitud: number;
  rumbo: number | null;
  velocidad: number | null;
  timestamp: string;
}

const app = express();
app.use(cors({ origin: CONFIG.corsOrigin }));
app.use(express.json());

// Caché en memoria (reemplazable por Redis Adapter al escalar horizontalmente)
const lastLocationByOrderRoom = new Map<string, LastLocationRecord>();
const activeDriversByPanelRoom = new Map<string, Map<number, LastLocationRecord>>();

function orderRoom(codigoTienda: string, sucursalId: string, pedidoId: number | string): string {
  return `tienda_${codigoTienda}_suc_${sucursalId}_pedido_${pedidoId}`;
}

function panelRoom(codigoTienda: string, sucursalId: string): string {
  return `tienda_${codigoTienda}_suc_${sucursalId}_panel`;
}

function driverPrivateRoom(codigoTienda: string, repartidorId: number | string): string {
  return `tienda_${codigoTienda}_repartidor_${repartidorId}`;
}

function verifyInternalSecret(req: Request, res: Response, next: NextFunction): void {
  const secret = (req.headers['x-internal-secret'] || '').toString();
  if (!secret || secret !== CONFIG.internalSecret) {
    res.status(401).json({ success: false, message: 'No autorizado (internal secret inválido).' });
    return;
  }
  next();
}

/* ============================================================================
   1. TENANT DISCOVERY (MULTI-CLIENTE PARA APP DELIVERY UNIVERSAL)
   ============================================================================ */
app.get('/api/tenants/:codigo', (req: Request, res: Response) => {
  const tenant = findTenantByCode(String(req.params.codigo || ''));
  if (!tenant) {
    res.status(404).json({
      success: false,
      message: 'Código de tienda no encontrado o inactivo.',
    });
    return;
  }
  res.json({ success: true, data: tenant });
});

/* ============================================================================
   2. HEALTH & OBSERVABILIDAD
   ============================================================================ */
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: CONFIG.corsOrigin,
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
  pingInterval: 20000,
  pingTimeout: 20000,
});

app.get('/health', (_req: Request, res: Response) => {
  const mem = process.memoryUsage();
  res.json({
    status: 'ok',
    uptime_seconds: Math.round(process.uptime()),
    connected_sockets: io.engine.clientsCount,
    cached_orders: lastLocationByOrderRoom.size,
    memory_rss_mb: Math.round(mem.rss / 1024 / 1024),
    db_sampling_enabled: CONFIG.enableDbSampling,
    timestamp: new Date().toISOString(),
  });
});

/* ============================================================================
   3. WEBHOOKS INTERNOS (APIEcommerceAB -> tracking_service)
   ============================================================================ */

/**
 * Cambio de estado de entrega -> retransmite a sala de pedido + panel admin.
 * Si el estado es final (entregado/cancelado/fallido), limpia caché de la sala.
 */
app.post('/internal/events/estado-entrega', verifyInternalSecret, (req: Request, res: Response) => {
  const { codigo_tienda, sucursal_id, entrega_id, pedido_id, repartidor_id, estado, timestamp } = req.body;
  if (!codigo_tienda || !sucursal_id || !pedido_id || !estado) {
    res.status(422).json({ success: false, message: 'Payload incompleto.' });
    return;
  }

  const payload = {
    entrega_id: Number(entrega_id),
    pedido_id: Number(pedido_id),
    repartidor_id: repartidor_id ? Number(repartidor_id) : null,
    estado: String(estado),
    timestamp: timestamp || new Date().toISOString(),
  };

  const oRoom = orderRoom(codigo_tienda, sucursal_id, pedido_id);
  const pRoom = panelRoom(codigo_tienda, sucursal_id);

  io.to(oRoom).emit('estado_entrega_actualizado', payload);
  io.to(pRoom).emit('estado_entrega_actualizado', payload);

  if (['entregado', 'cancelado', 'fallido'].includes(String(estado))) {
    lastLocationByOrderRoom.delete(oRoom);
    if (entrega_id) clearEntregaSampleState(Number(entrega_id));
    if (repartidor_id) {
      activeDriversByPanelRoom.get(pRoom)?.delete(Number(repartidor_id));
    }
  }

  res.json({ success: true });
});

/**
 * Corte en vivo: expulsa inmediatamente al repartidor desactivado de todos sus sockets.
 */
app.post('/internal/events/revocar-repartidor', verifyInternalSecret, async (req: Request, res: Response) => {
  const { codigo_tienda, repartidor_id, motivo, mensaje } = req.body;
  if (!codigo_tienda || !repartidor_id) {
    res.status(422).json({ success: false, message: 'codigo_tienda y repartidor_id requeridos.' });
    return;
  }

  const dRoom = driverPrivateRoom(codigo_tienda, repartidor_id);
  io.to(dRoom).emit('sesion_revocada', {
    motivo: motivo || 'CUENTA_DESACTIVADA',
    mensaje: mensaje || 'Tu cuenta ha sido desactivada por el administrador.',
    timestamp: new Date().toISOString(),
  });

  // Desconectar forzosamente todos los sockets del repartidor tras emitir el aviso
  const sockets = await io.in(dRoom).fetchSockets();
  setTimeout(() => {
    for (const s of sockets) {
      s.disconnect(true);
    }
  }, 250);

  res.json({ success: true, disconnected_sockets: sockets.length });
});

/* ============================================================================
   4. HANDSHAKE JWT Y EVENTOS SOCKET.IO
   ============================================================================ */
io.use((socket: Socket, next) => {
  try {
    const token =
      (socket.handshake.auth?.token as string | undefined) ||
      (socket.handshake.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

    if (!token) {
      return next(new Error('UNAUTHORIZED_NO_TOKEN'));
    }

    const decoded = jwt.verify(token, CONFIG.jwtSecret) as AuthClaims;
    if (!decoded.rol || !decoded.codigo_tienda || !decoded.sucursal_id) {
      return next(new Error('UNAUTHORIZED_INVALID_CLAIMS'));
    }

    socket.data.auth = decoded;
    return next();
  } catch (_err) {
    return next(new Error('UNAUTHORIZED_TOKEN_INVALID'));
  }
});

io.on('connection', (socket: Socket) => {
  const auth = socket.data.auth as AuthClaims;

  // Todo repartidor se suscribe automáticamente a su canal privado de corte en vivo
  if (auth.rol === 'REPARTIDOR' && auth.repartidor_id) {
    socket.join(driverPrivateRoom(auth.codigo_tienda, auth.repartidor_id));
  }

  socket.on('unirse_sala_pedido', (payload: { pedido_id?: number | string }, ack?: (resp: unknown) => void) => {
    const pedidoId = payload?.pedido_id;
    if (!pedidoId) {
      ack?.({ ok: false, error: 'pedido_id requerido' });
      return;
    }

    // Aislamiento estricto: un CLIENTE solo puede unirse a su propio pedido autorizado en el JWT
    if (auth.rol === 'CLIENTE' && String(auth.pedido_id) !== String(pedidoId)) {
      ack?.({ ok: false, error: 'FORBIDDEN_ORDER_MISMATCH' });
      return;
    }

    const room = orderRoom(auth.codigo_tienda, auth.sucursal_id, pedidoId);
    socket.join(room);

    const last = lastLocationByOrderRoom.get(room) || null;
    if (last) {
      socket.emit('ubicacion_actualizada', last);
    }
    ack?.({ ok: true, room, ultima_ubicacion: last });
  });

  socket.on('unirse_sala_panel', (_payload: unknown, ack?: (resp: unknown) => void) => {
    if (auth.rol !== 'ADMIN') {
      ack?.({ ok: false, error: 'FORBIDDEN_ADMIN_ONLY' });
      return;
    }
    const pRoom = panelRoom(auth.codigo_tienda, auth.sucursal_id);
    socket.join(pRoom);

    const snapshot = Array.from(activeDriversByPanelRoom.get(pRoom)?.values() || []);
    ack?.({ ok: true, room: pRoom, repartidores: snapshot });
  });

  socket.on(
    'enviar_ubicacion',
    (payload: {
      entrega_id?: number | string;
      pedido_id?: number | string;
      latitud?: number;
      longitud?: number;
      rumbo?: number;
      velocidad?: number;
      precision?: number;
    }) => {
      if (auth.rol !== 'REPARTIDOR' || !auth.repartidor_id) return;

      const entregaId = Number(payload?.entrega_id);
      const pedidoId = Number(payload?.pedido_id || 0);
      const lat = Number(payload?.latitud);
      const lng = Number(payload?.longitud);

      if (!entregaId || Number.isNaN(lat) || Number.isNaN(lng)) return;

      const record: LastLocationRecord = {
        entrega_id: entregaId,
        pedido_id: pedidoId,
        repartidor_id: Number(auth.repartidor_id),
        sucursal_id: auth.sucursal_id,
        codigo_tienda: auth.codigo_tienda,
        latitud: lat,
        longitud: lng,
        rumbo: payload.rumbo !== undefined ? Number(payload.rumbo) : null,
        velocidad: payload.velocidad !== undefined ? Number(payload.velocidad) : null,
        timestamp: new Date().toISOString(),
      };

      const pRoom = panelRoom(auth.codigo_tienda, auth.sucursal_id);
      if (!activeDriversByPanelRoom.has(pRoom)) {
        activeDriversByPanelRoom.set(pRoom, new Map());
      }
      activeDriversByPanelRoom.get(pRoom)!.set(record.repartidor_id, record);
      io.to(pRoom).emit('ubicacion_actualizada', record);

      if (pedidoId > 0) {
        const oRoom = orderRoom(auth.codigo_tienda, auth.sucursal_id, pedidoId);
        lastLocationByOrderRoom.set(oRoom, record);
        io.to(oRoom).emit('ubicacion_actualizada', record);
      }

      // Persistencia muestreada en SQL Server cada 30-60s (no bloquea el event loop)
      void maybePersistSample({
        entregaId,
        repartidorId: record.repartidor_id,
        latitud: lat,
        longitud: lng,
        rumbo: record.rumbo,
        velocidad: record.velocidad,
        precision: payload.precision !== undefined ? Number(payload.precision) : null,
      });
    }
  );
});

server.listen(CONFIG.port, '0.0.0.0', () => {
  console.log(`[KLK Tracking Service] Activo en http://0.0.0.0:${CONFIG.port}`);
});
