import { getSqlPool, sql } from './dbPool.js';

export type ChatSenderRole = 'CLIENTE' | 'REPARTIDOR' | 'SISTEMA';

export interface ChatMessageRecord {
  id: number;
  entrega_id: number;
  pedido_id: number;
  emisor_tipo: ChatSenderRole;
  emisor_id: string;
  emisor_nombre: string;
  mensaje: string;
  timestamp: string;
}

export interface OrderChatContext {
  entrega_id: number;
  pedido_id: number;
  estado: string;
  repartidor_id: number | null;
  usuario_id: number | null;
  repartidor_nombre: string;
  cliente_nombre: string;
}

export const CHAT_ACTIVE_STATES = new Set(['en_tienda', 'en_camino']);

export async function getOrderChatContext(pedidoId: number): Promise<OrderChatContext | null> {
  const pool = await getSqlPool();
  if (!pool) return null;

  const res = await pool
    .request()
    .input('pid', sql.Int, pedidoId)
    .query(`
      SELECT TOP 1
             e.id AS entrega_id,
             e.pedido_id,
             e.estado,
             e.repartidor_id,
             ph.id_usuario AS usuario_id,
             COALESCE(r.nombre_completo, N'Repartidor') AS repartidor_nombre,
             LTRIM(RTRIM(CONCAT(COALESCE(u.nombre, N''), N' ', COALESCE(u.apellido, N'')))) AS cliente_nombre
      FROM dbo.entregas e
      JOIN dbo.Pedidos_hdr ph ON ph.id = e.pedido_id
      LEFT JOIN dbo.repartidores r ON r.id = e.repartidor_id
      LEFT JOIN dbo.Usuarios u ON u.id = ph.id_usuario
      WHERE e.pedido_id = @pid
    `);

  if (res.recordset.length === 0) return null;
  const row = res.recordset[0];
  return {
    entrega_id: Number(row.entrega_id),
    pedido_id: Number(row.pedido_id),
    estado: String(row.estado || ''),
    repartidor_id: row.repartidor_id !== null ? Number(row.repartidor_id) : null,
    usuario_id: row.usuario_id !== null ? Number(row.usuario_id) : null,
    repartidor_nombre: String(row.repartidor_nombre || 'Repartidor').trim() || 'Repartidor',
    cliente_nombre: String(row.cliente_nombre || 'Cliente').trim() || 'Cliente',
  };
}

export async function fetchOrderChatMessages(pedidoId: number): Promise<ChatMessageRecord[]> {
  const pool = await getSqlPool();
  if (!pool) return [];

  const res = await pool
    .request()
    .input('pid', sql.Int, pedidoId)
    .query(`
      SELECT TOP 100
             id, entrega_id, pedido_id, emisor_tipo, emisor_id, emisor_nombre, mensaje, enviado_en
      FROM dbo.mensajes_entrega
      WHERE pedido_id = @pid
      ORDER BY enviado_en ASC, id ASC
    `);

  return res.recordset.map((r) => ({
    id: Number(r.id),
    entrega_id: Number(r.entrega_id),
    pedido_id: Number(r.pedido_id),
    emisor_tipo:
      r.emisor_tipo === 'REPARTIDOR'
        ? 'REPARTIDOR'
        : r.emisor_tipo === 'SISTEMA'
          ? 'SISTEMA'
          : 'CLIENTE',
    emisor_id: String(r.emisor_id),
    emisor_nombre: String(r.emisor_nombre),
    mensaje: String(r.mensaje),
    timestamp: r.enviado_en ? new Date(r.enviado_en).toISOString() : new Date().toISOString(),
  }));
}

export async function insertOrderChatMessage(params: {
  entregaId: number;
  pedidoId: number;
  emisorTipo: ChatSenderRole;
  emisorId: string;
  emisorNombre: string;
  mensaje: string;
}): Promise<ChatMessageRecord> {
  const pool = await getSqlPool();
  if (!pool) {
    return {
      id: Date.now(),
      entrega_id: params.entregaId,
      pedido_id: params.pedidoId,
      emisor_tipo: params.emisorTipo,
      emisor_id: params.emisorId,
      emisor_nombre: params.emisorNombre,
      mensaje: params.mensaje,
      timestamp: new Date().toISOString(),
    };
  }

  const res = await pool
    .request()
    .input('entrega_id', sql.BigInt, params.entregaId)
    .input('pedido_id', sql.Int, params.pedidoId)
    .input('emisor_tipo', sql.NVarChar(20), params.emisorTipo)
    .input('emisor_id', sql.NVarChar(100), params.emisorId)
    .input('emisor_nombre', sql.NVarChar(200), params.emisorNombre.slice(0, 200))
    .input('mensaje', sql.NVarChar(500), params.mensaje.slice(0, 500))
    .query(`
      INSERT INTO dbo.mensajes_entrega (
        entrega_id, pedido_id, emisor_tipo, emisor_id, emisor_nombre, mensaje
      )
      OUTPUT INSERTED.id, INSERTED.enviado_en
      VALUES (
        @entrega_id, @pedido_id, @emisor_tipo, @emisor_id, @emisor_nombre, @mensaje
      )
    `);

  const inserted = res.recordset[0];
  return {
    id: Number(inserted.id),
    entrega_id: params.entregaId,
    pedido_id: params.pedidoId,
    emisor_tipo: params.emisorTipo,
    emisor_id: params.emisorId,
    emisor_nombre: params.emisorNombre,
    mensaje: params.mensaje,
    timestamp: inserted.enviado_en
      ? new Date(inserted.enviado_en).toISOString()
      : new Date().toISOString(),
  };
}
