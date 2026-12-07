import http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import jwt from 'jsonwebtoken';
import { Server as SocketIOServer, Socket } from 'socket.io';
import { CONFIG } from './config.js';
import { findTenantByCode } from './tenants.js';
import { clearEntregaSampleState, maybePersistSample } from './dbSampler.js';
import {
  CHAT_ACTIVE_STATES,
  ChatMessageRecord,
  fetchOrderChatMessages,
  getOrderChatContext,
  insertOrderChatMessage,
} from './chatDb.js';
import {
  distanceToPolylineMeters,
  estimateRemainingMeters,
  LatLngPoint,
} from './routing/geometry.js';
import { createRoutingProvider } from './routing/osrmProvider.js';
import { RouteStep } from './routing/routingProvider.js';

interface AuthClaims {
  rol: 'REPARTIDOR' | 'CLIENTE' | 'ADMIN';
  codigo_tienda: string;
  sucursal_id: string;
  repartidor_id?: number;
  usuario_id?: number | string;
  nombre?: string;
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
  distancia_restante_metros?: number | null;
  eta_segundos?: number | null;
  timestamp: string;
}

interface ActiveRouteRecord {
  entrega_id: number;
  pedido_id: number;
  repartidor_id: number | null;
  sucursal_id: string;
  codigo_tienda: string;
  origen: LatLngPoint;
  destino: LatLngPoint;
  encoded_polyline: string;
  points: LatLngPoint[];
  steps: RouteStep[];
  distance_meters: number;
  duration_seconds: number;
  provider: string;
  from_driver_gps: boolean;
  calculated_at_ms: number;
  timestamp: string;
}

const app = express();
app.use(cors({ origin: CONFIG.corsOrigin }));
app.use(express.json());

const routingProvider = createRoutingProvider();

// Caché en memoria (reemplazable por Redis Adapter al escalar horizontalmente)
const lastLocationByOrderRoom = new Map<string, LastLocationRecord>();
const activeRouteByOrderRoom = new Map<string, ActiveRouteRecord>();
const activeDriversByPanelRoom = new Map<string, Map<number, LastLocationRecord>>();
const activeRoutesByPanelRoom = new Map<string, Map<number, ActiveRouteRecord>>();
const routeRecalcInFlight = new Set<string>();
const previewRouteCache = new Map<string, { expiresAt: number; payload: unknown }>();
const chatMessagesByOrderRoom = new Map<string, ChatMessageRecord[]>();

function orderRoom(codigoTienda: string, sucursalId: string, pedidoId: number | string): string {
  return `tienda_${codigoTienda}_suc_${sucursalId}_pedido_${pedidoId}`;
}

function panelRoom(codigoTienda: string, sucursalId: string): string {
  return `tienda_${codigoTienda}_suc_${sucursalId}_panel`;
}

function driverPrivateRoom(codigoTienda: string, repartidorId: number | string): string {
  return `tienda_${codigoTienda}_repartidor_${repartidorId}`;
}

function serializeRouteForClient(route: ActiveRouteRecord) {
  return {
    entrega_id: route.entrega_id,
    pedido_id: route.pedido_id,
    repartidor_id: route.repartidor_id,
    encoded_polyline: route.encoded_polyline,
    distancia_metros: route.distance_meters,
    eta_segundos: route.duration_seconds,
    steps: route.steps,
    provider: route.provider,
    origen: route.origen,
    destino: route.destino,
    timestamp: route.timestamp,
  };
}

function verifyInternalSecret(req: Request, res: Response, next: NextFunction): void {
  const secret = (req.headers['x-internal-secret'] || '').toString();
  if (!secret || secret !== CONFIG.internalSecret) {
    res.status(401).json({ success: false, message: 'No autorizado (internal secret inválido).' });
    return;
  }
  next();
}

/**
 * Calcula y cachea la ruta real por calles (OSRM / proveedor configurado)
 * y la transmite a la sala del pedido y al panel de la sucursal.
 */
async function computeAndBroadcastRoute(params: {
  codigo_tienda: string;
  sucursal_id: string;
  entrega_id: number;
  pedido_id: number;
  repartidor_id: number | null;
  origen: LatLngPoint;
  destino: LatLngPoint;
  from_driver_gps?: boolean;
}): Promise<ActiveRouteRecord | null> {
  const oRoom = orderRoom(params.codigo_tienda, params.sucursal_id, params.pedido_id);
  if (routeRecalcInFlight.has(oRoom)) {
    return activeRouteByOrderRoom.get(oRoom) || null;
  }
  routeRecalcInFlight.add(oRoom);

  try {
    const existing = activeRouteByOrderRoom.get(oRoom);
    const result = await routingProvider.calculateRoute(params.origen, params.destino);

    // Blindaje: nunca sobrescribir una ruta real (OSRM > 2 puntos) con un fallback de línea recta
    if (
      result.provider === 'fallback_direct' &&
      existing &&
      existing.provider !== 'fallback_direct' &&
      existing.points.length > 2
    ) {
      existing.calculated_at_ms = Date.now();
      return existing;
    }

    const nowIso = new Date().toISOString();
    const record: ActiveRouteRecord = {
      entrega_id: params.entrega_id,
      pedido_id: params.pedido_id,
      repartidor_id: params.repartidor_id,
      sucursal_id: params.sucursal_id,
      codigo_tienda: params.codigo_tienda,
      origen: params.origen,
      destino: params.destino,
      encoded_polyline: result.encoded_polyline,
      points: result.points,
      steps: result.steps,
      distance_meters: result.distance_meters,
      duration_seconds: result.duration_seconds,
      provider: result.provider,
      from_driver_gps: Boolean(params.from_driver_gps),
      calculated_at_ms: Date.now(),
      timestamp: nowIso,
    };

    activeRouteByOrderRoom.set(oRoom, record);
    const pRoom = panelRoom(params.codigo_tienda, params.sucursal_id);
    if (!activeRoutesByPanelRoom.has(pRoom)) {
      activeRoutesByPanelRoom.set(pRoom, new Map());
    }
    activeRoutesByPanelRoom.get(pRoom)!.set(params.pedido_id, record);

    const payload = serializeRouteForClient(record);
    io.to(oRoom).emit('ruta_actualizada', payload);
    io.to(pRoom).emit('ruta_actualizada', payload);
    return record;
  } finally {
    routeRecalcInFlight.delete(oRoom);
  }
}

/* ============================================================================
   1. TENANT DISCOVERY Y PREVISUALIZACIÓN DE RUTA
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

/**
 * GET /api/routes/preview?fromLat=10.47&fromLng=-64.16&toLat=10.48&toLng=-64.17
 * Permite a klk_delivery o al ecommerce obtener la polilínea real por calles
 * (con caché de 60s para evitar llamadas repetidas).
 */
app.get('/api/routes/preview', async (req: Request, res: Response) => {
  const fromLat = Number(req.query.fromLat);
  const fromLng = Number(req.query.fromLng);
  const toLat = Number(req.query.toLat);
  const toLng = Number(req.query.toLng);

  if ([fromLat, fromLng, toLat, toLng].some((v) => Number.isNaN(v) || v === 0)) {
    res.status(422).json({ success: false, message: 'Coordenadas fromLat/fromLng/toLat/toLng inválidas.' });
    return;
  }

  const cacheKey = `${fromLat.toFixed(4)},${fromLng.toFixed(4)}->${toLat.toFixed(4)},${toLng.toFixed(4)}`;
  const cached = previewRouteCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.json({ success: true, cached: true, data: cached.payload });
    return;
  }

  const route = await routingProvider.calculateRoute(
    { lat: fromLat, lng: fromLng },
    { lat: toLat, lng: toLng }
  );
  const payload = {
    encoded_polyline: route.encoded_polyline,
    distancia_metros: route.distance_meters,
    eta_segundos: route.duration_seconds,
    steps: route.steps,
    provider: route.provider,
  };

  if (route.provider !== 'fallback_direct') {
    previewRouteCache.set(cacheKey, { expiresAt: Date.now() + 60_000, payload });
  }
  if (previewRouteCache.size > 300) {
    const firstKey = previewRouteCache.keys().next().value;
    if (firstKey) previewRouteCache.delete(firstKey);
  }

  res.json({ success: true, cached: false, data: payload });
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
    cached_routes: activeRouteByOrderRoom.size,
    routing_provider: routingProvider.name,
    memory_rss_mb: Math.round(mem.rss / 1024 / 1024),
    db_sampling_enabled: CONFIG.enableDbSampling,
    timestamp: new Date().toISOString(),
  });
});

/* ============================================================================
   3. WEBHOOKS INTERNOS (APIEcommerceAB -> tracking_service)
   ============================================================================ */
app.post('/internal/events/estado-entrega', verifyInternalSecret, async (req: Request, res: Response) => {
  const {
    codigo_tienda,
    sucursal_id,
    entrega_id,
    pedido_id,
    repartidor_id,
    estado,
    origen,
    destino,
    timestamp,
  } = req.body;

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

  // Regla de oro: al pasar a 'en_camino', calcular la polilínea real 1 sola vez
  if (
    String(estado) === 'en_camino' &&
    origen?.latitud &&
    origen?.longitud &&
    destino?.latitud &&
    destino?.longitud
  ) {
    void computeAndBroadcastRoute({
      codigo_tienda: String(codigo_tienda),
      sucursal_id: String(sucursal_id),
      entrega_id: Number(entrega_id),
      pedido_id: Number(pedido_id),
      repartidor_id: repartidor_id ? Number(repartidor_id) : null,
      origen: { lat: Number(origen.latitud), lng: Number(origen.longitud) },
      destino: { lat: Number(destino.latitud), lng: Number(destino.longitud) },
      from_driver_gps: Boolean(origen?.from_driver_gps),
    });
  }

  if (['en_camino', 'cancelado', 'fallido'].includes(String(estado))) {
    const sysText =
      String(estado) === 'en_camino'
        ? 'El repartidor ha iniciado la ruta hacia tu ubicación.'
        : 'La entrega ha sido cancelada. Si necesitas ayuda, comunícate con soporte.';
    try {
      const sysMsg = await insertOrderChatMessage({
        entregaId: Number(entrega_id),
        pedidoId: Number(pedido_id),
        emisorTipo: 'SISTEMA',
        emisorId: 'SISTEMA',
        emisorNombre: 'Sistema',
        mensaje: sysText,
      });
      const list = chatMessagesByOrderRoom.get(oRoom) || [];
      list.push(sysMsg);
      if (list.length > 100) list.shift();
      chatMessagesByOrderRoom.set(oRoom, list);
      io.to(oRoom).emit('nuevo_mensaje_chat', sysMsg);
    } catch (err) {
      console.warn('[Chat] Error emitiendo notificación de sistema:', err);
    }
  }

  if (['entregado', 'cancelado', 'fallido'].includes(String(estado))) {
    lastLocationByOrderRoom.delete(oRoom);
    activeRouteByOrderRoom.delete(oRoom);
    chatMessagesByOrderRoom.delete(oRoom);
    activeRoutesByPanelRoom.get(pRoom)?.delete(Number(pedido_id));
    if (entrega_id) clearEntregaSampleState(Number(entrega_id));
    if (repartidor_id) {
      activeDriversByPanelRoom.get(pRoom)?.delete(Number(repartidor_id));
    }
  }

  res.json({ success: true });
});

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

  if (auth.rol === 'REPARTIDOR' && auth.repartidor_id) {
    socket.join(driverPrivateRoom(auth.codigo_tienda, auth.repartidor_id));
  }

  socket.on('unirse_sala_pedido', async (payload: { pedido_id?: number | string }, ack?: (resp: unknown) => void) => {
    const pedidoIdNum = Number(payload?.pedido_id || 0);
    if (!pedidoIdNum) {
      ack?.({ ok: false, error: 'pedido_id requerido' });
      return;
    }

    if (auth.rol === 'CLIENTE' && Number(auth.pedido_id) !== pedidoIdNum) {
      ack?.({ ok: false, error: 'FORBIDDEN_ORDER_MISMATCH' });
      return;
    }

    const room = orderRoom(auth.codigo_tienda, auth.sucursal_id, pedidoIdNum);
    socket.join(room);

    const last = lastLocationByOrderRoom.get(room) || null;
    const activeRoute = activeRouteByOrderRoom.get(room) || null;
    const serializedRoute = activeRoute ? serializeRouteForClient(activeRoute) : null;

    let mensajes = chatMessagesByOrderRoom.get(room);
    if (!mensajes) {
      try {
        mensajes = await fetchOrderChatMessages(pedidoIdNum);
        chatMessagesByOrderRoom.set(room, mensajes);
      } catch (err) {
        console.warn('[Chat] Error cargando historial SQL:', err);
        mensajes = [];
      }
    }

    if (serializedRoute) {
      socket.emit('ruta_actualizada', serializedRoute);
    }
    if (last) {
      socket.emit('ubicacion_actualizada', last);
    }
    socket.emit('historial_chat', { pedido_id: pedidoIdNum, mensajes });
    ack?.({ ok: true, room, ultima_ubicacion: last, ruta: serializedRoute, mensajes });
  });

  socket.on(
    'enviar_mensaje_chat',
    async (
      payload: { pedido_id?: number | string; entrega_id?: number | string; mensaje?: string },
      ack?: (resp: unknown) => void
    ) => {
      try {
        if (auth.rol !== 'CLIENTE' && auth.rol !== 'REPARTIDOR') {
          ack?.({ ok: false, error: 'FORBIDDEN_ROLE' });
          return;
        }

        const pedidoIdNum = Number(payload?.pedido_id || auth.pedido_id || 0);
        const rawText = String(payload?.mensaje || '').replace(/\s+/g, ' ').trim();
        if (!pedidoIdNum || !rawText) {
          ack?.({ ok: false, error: 'Mensaje y pedido_id requeridos.' });
          return;
        }
        if (rawText.length > 500) {
          ack?.({ ok: false, error: 'El mensaje no puede superar 500 caracteres.' });
          return;
        }
        if (auth.rol === 'CLIENTE' && Number(auth.pedido_id) !== pedidoIdNum) {
          ack?.({ ok: false, error: 'FORBIDDEN_ORDER_MISMATCH' });
          return;
        }

        const ctx = await getOrderChatContext(pedidoIdNum);
        if (!ctx) {
          ack?.({ ok: false, error: 'Entrega no encontrada.' });
          return;
        }
        if (auth.rol === 'REPARTIDOR' && Number(ctx.repartidor_id) !== Number(auth.repartidor_id)) {
          ack?.({ ok: false, error: 'No eres el repartidor asignado a este pedido.' });
          return;
        }
        if (auth.rol === 'CLIENTE' && Number(ctx.usuario_id) !== Number(auth.usuario_id)) {
          ack?.({ ok: false, error: 'No tienes permiso sobre este pedido.' });
          return;
        }
        if (!CHAT_ACTIVE_STATES.has(ctx.estado)) {
          ack?.({
            ok: false,
            error: `El chat solo está disponible desde "En tienda" hasta "En camino" (estado actual: ${ctx.estado}).`,
          });
          return;
        }

        const emisorNombre =
          auth.rol === 'REPARTIDOR'
            ? auth.nombre || ctx.repartidor_nombre
            : auth.nombre || ctx.cliente_nombre;
        const emisorId =
          auth.rol === 'REPARTIDOR'
            ? String(auth.repartidor_id || '')
            : String(auth.usuario_id || '');

        const saved = await insertOrderChatMessage({
          entregaId: ctx.entrega_id,
          pedidoId: ctx.pedido_id,
          emisorTipo: auth.rol,
          emisorId,
          emisorNombre,
          mensaje: rawText,
        });

        const room = orderRoom(auth.codigo_tienda, auth.sucursal_id, ctx.pedido_id);
        socket.join(room);
        const list = chatMessagesByOrderRoom.get(room) || [];
        list.push(saved);
        if (list.length > 100) list.shift();
        chatMessagesByOrderRoom.set(room, list);

        io.to(room).emit('nuevo_mensaje_chat', saved);
        ack?.({ ok: true, mensaje: saved });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Error enviando mensaje';
        console.error('[enviar_mensaje_chat] Error:', msg);
        ack?.({ ok: false, error: msg });
      }
    }
  );

  socket.on('unirse_sala_panel', (_payload: unknown, ack?: (resp: unknown) => void) => {
    if (auth.rol !== 'ADMIN') {
      ack?.({ ok: false, error: 'FORBIDDEN_ADMIN_ONLY' });
      return;
    }
    const pRoom = panelRoom(auth.codigo_tienda, auth.sucursal_id);
    socket.join(pRoom);

    const snapshot = Array.from(activeDriversByPanelRoom.get(pRoom)?.values() || []);
    const routesSnapshot = Array.from(activeRoutesByPanelRoom.get(pRoom)?.values() || []).map(
      serializeRouteForClient
    );
    ack?.({ ok: true, room: pRoom, repartidores: snapshot, rutas: routesSnapshot });
  });

  socket.on(
    'enviar_ubicacion',
    (payload: {
      entrega_id?: number | string;
      pedido_id?: number | string;
      latitud?: number;
      longitud?: number;
      destino_lat?: number;
      destino_lng?: number;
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

      const currentPoint: LatLngPoint = { lat, lng };
      let remainingMeters: number | null = null;
      let etaSeconds: number | null = null;

      if (pedidoId > 0) {
        const oRoom = orderRoom(auth.codigo_tienda, auth.sucursal_id, pedidoId);
        const existingRoute = activeRouteByOrderRoom.get(oRoom);
        const destPoint: LatLngPoint | null =
          existingRoute?.destino ||
          (payload.destino_lat && payload.destino_lng
            ? { lat: Number(payload.destino_lat), lng: Number(payload.destino_lng) }
            : null);

        if (!existingRoute && destPoint) {
          // Primera ubicación sin ruta previa -> calcular 1 sola vez desde GPS real
          void computeAndBroadcastRoute({
            codigo_tienda: auth.codigo_tienda,
            sucursal_id: auth.sucursal_id,
            entrega_id: entregaId,
            pedido_id: pedidoId,
            repartidor_id: Number(auth.repartidor_id),
            origen: currentPoint,
            destino: destPoint,
            from_driver_gps: true,
          });
        } else if (existingRoute) {
          const { minDistanceMeters, nearestSegmentIndex } = distanceToPolylineMeters(
            currentPoint,
            existingRoute.points
          );

          // Regla de Oro:
          // - Si la ruta inicial venía de la tienda y el GPS real está a >35m, recalcular de inmediato sin esperar cooldown.
          // - Si quedó en fallback_direct, reintentar OSRM cada 8s.
          // - Si ya es ruta desde GPS, recalcular SOLO ante desvío >90m y pasado el cooldown.
          const elapsed = Date.now() - existingRoute.calculated_at_ms;
          const isFallback = existingRoute.provider === 'fallback_direct';
          const needsInitialDriverSnap = !existingRoute.from_driver_gps && minDistanceMeters > 35;
          if (
            needsInitialDriverSnap ||
            (isFallback && elapsed >= 8000) ||
            (minDistanceMeters > CONFIG.routing.deviationMeters &&
              elapsed >= CONFIG.routing.recalcCooldownMs)
          ) {
            void computeAndBroadcastRoute({
              codigo_tienda: auth.codigo_tienda,
              sucursal_id: auth.sucursal_id,
              entrega_id: entregaId,
              pedido_id: pedidoId,
              repartidor_id: Number(auth.repartidor_id),
              origen: currentPoint,
              destino: existingRoute.destino,
              from_driver_gps: true,
            });
          }

          // Estimar distancia y ETA restantes localmente sin golpear OSRM
          remainingMeters = estimateRemainingMeters(
            currentPoint,
            existingRoute.points,
            nearestSegmentIndex
          );
          const avgSpeedMps =
            existingRoute.distance_meters > 0 && existingRoute.duration_seconds > 0
              ? existingRoute.distance_meters / existingRoute.duration_seconds
              : 6.94;
          etaSeconds = Math.max(60, Math.round(remainingMeters / Math.max(2.5, avgSpeedMps)));
        }
      }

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
        distancia_restante_metros: remainingMeters,
        eta_segundos: etaSeconds,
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
  console.log(`[KLK Tracking Service] Activo en http://0.0.0.0:${CONFIG.port} (ruteo: ${routingProvider.name})`);
});
