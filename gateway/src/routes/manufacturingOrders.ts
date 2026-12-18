import crypto from 'node:crypto';
import { Router } from 'express';
import { Pool } from 'pg';
import type { Request, Response } from 'express';
import {
  buildProviderAwardedEmailHtml,
  buildProviderOfferEmailHtml,
  sendTransactionalEmail,
} from '../services/emailService.js';

type PurchaseServiceMode = 'cut_and_edge' | 'fabricated' | 'fabricated_and_installed';
type OrderStatus =
  | 'pending_approval'
  | 'open'
  | 'assigned'
  | 'materials_dispatched'
  | 'in_production'
  | 'completed'
  | 'cancelled';

const VALID_SERVICE_MODES = new Set<PurchaseServiceMode>([
  'cut_and_edge',
  'fabricated',
  'fabricated_and_installed',
]);

const VALID_ORDER_STATUSES = new Set<OrderStatus>([
  'pending_approval',
  'open',
  'assigned',
  'materials_dispatched',
  'in_production',
  'completed',
  'cancelled',
]);

const SERVICE_MODE_LABELS: Record<PurchaseServiceMode, string> = {
  cut_and_edge: 'Materiales cortados y enchapados (Kit RTA)',
  fabricated: 'Muebles fabricados y armados',
  fabricated_and_installed: 'Muebles fabricados, armados e instalados',
};

let pool: Pool | null = null;
let tablesReadyPromise: Promise<void> | null = null;

function getPool(): Pool | null {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) return null;

  if (!pool) {
    const isInternalRailway =
      databaseUrl.includes('.railway.internal') ||
      databaseUrl.includes('localhost') ||
      databaseUrl.includes('127.0.0.1');
    const sslDisabled = process.env.PGSSLMODE === 'disable';

    pool = new Pool({
      connectionString: databaseUrl,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
      ssl: sslDisabled || isInternalRailway ? false : { rejectUnauthorized: false },
    });
  }

  return pool;
}

async function ensureManufacturingOrdersTables(db: Pool): Promise<void> {
  if (!tablesReadyPromise) {
    tablesReadyPromise = db
      .query(`
        CREATE TABLE IF NOT EXISTS manufacturing_providers (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          rut TEXT NOT NULL DEFAULT '',
          email TEXT NOT NULL,
          phone TEXT NOT NULL DEFAULT '',
          workshop_address TEXT NOT NULL DEFAULT '',
          regions JSONB NOT NULL DEFAULT '["Todas"]'::jsonb,
          communes JSONB NOT NULL DEFAULT '[]'::jsonb,
          service_modes JSONB NOT NULL DEFAULT '["cut_and_edge","fabricated"]'::jsonb,
          notes TEXT NOT NULL DEFAULT '',
          active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS manufacturing_orders (
          id TEXT PRIMARY KEY,
          order_code TEXT UNIQUE NOT NULL,
          project_name TEXT NOT NULL,
          service_mode TEXT NOT NULL DEFAULT 'cut_and_edge',
          customer_tier TEXT NOT NULL DEFAULT 'free',
          customer_name TEXT NOT NULL DEFAULT '',
          customer_email TEXT NOT NULL DEFAULT '',
          customer_phone TEXT NOT NULL DEFAULT '',
          region TEXT NOT NULL DEFAULT '',
          city TEXT NOT NULL DEFAULT '',
          commune TEXT NOT NULL DEFAULT '',
          address TEXT NOT NULL DEFAULT '',
          property_type TEXT NOT NULL DEFAULT 'house',
          building_access TEXT NOT NULL DEFAULT 'elevator',
          building_floor INTEGER,
          include_site_measurement BOOLEAN NOT NULL DEFAULT FALSE,
          cabinets_count INTEGER NOT NULL DEFAULT 0,
          net_panels_area_m2 DOUBLE PRECISION NOT NULL DEFAULT 0,
          board_count_estimated INTEGER NOT NULL DEFAULT 0,
          customer_total_clp INTEGER NOT NULL DEFAULT 0,
          provider_payout_clp INTEGER NOT NULL DEFAULT 0,
          notes TEXT NOT NULL DEFAULT '',
          technical_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
          status TEXT NOT NULL DEFAULT 'pending_approval',
          assigned_provider_id TEXT REFERENCES manufacturing_providers(id) ON DELETE SET NULL,
          assigned_provider_name TEXT,
          assigned_provider_email TEXT,
          assigned_provider_address TEXT,
          assigned_at TIMESTAMPTZ,
          broadcast_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_mfg_orders_created_at
          ON manufacturing_orders (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_mfg_orders_status
          ON manufacturing_orders (status);

        CREATE TABLE IF NOT EXISTS manufacturing_order_invites (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES manufacturing_orders(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL REFERENCES manufacturing_providers(id) ON DELETE CASCADE,
          provider_name TEXT NOT NULL,
          provider_email TEXT NOT NULL,
          claim_token TEXT UNIQUE NOT NULL,
          email_status TEXT NOT NULL DEFAULT 'preview',
          email_error TEXT,
          sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          claimed_at TIMESTAMPTZ
        );

        CREATE INDEX IF NOT EXISTS idx_mfg_invites_order_id
          ON manufacturing_order_invites (order_id);
        CREATE INDEX IF NOT EXISTS idx_mfg_invites_token
          ON manufacturing_order_invites (claim_token);
      `)
      .then(() => undefined)
      .catch((err) => {
        tablesReadyPromise = null;
        throw err;
      });
  }
  return tablesReadyPromise;
}

function cleanString(value: unknown, maxLen = 240): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

function cleanStringArray(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return fallback;
  return value
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean)
    .slice(0, 60);
}

function generateOrderCode(): string {
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `ARQ-${year}-${suffix}`;
}

function resolvePublicAppBaseUrl(req: Request, bodyAppUrl?: unknown): string {
  const fromBody = cleanString(bodyAppUrl, 300);
  if (fromBody && /^https?:\/\//i.test(fromBody)) {
    return fromBody.replace(/\/+$/, '');
  }
  const fromEnv = process.env.PUBLIC_APP_URL?.trim();
  if (fromEnv && /^https?:\/\//i.test(fromEnv)) {
    return fromEnv.replace(/\/+$/, '');
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && /^https?:\/\//i.test(origin)) {
    return origin.replace(/\/+$/, '');
  }
  const referer = req.headers.referer;
  if (typeof referer === 'string' && /^https?:\/\//i.test(referer)) {
    try {
      const parsed = new URL(referer);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // ignore invalid referer
    }
  }
  return 'https://arquify-cocina.vercel.app';
}

function mapProviderRow(row: any) {
  return {
    id: row.id,
    name: row.name,
    rut: row.rut || '',
    email: row.email,
    phone: row.phone || '',
    workshopAddress: row.workshop_address || '',
    regions: Array.isArray(row.regions) ? row.regions : ['Todas'],
    communes: Array.isArray(row.communes) ? row.communes : [],
    serviceModes: Array.isArray(row.service_modes) ? row.service_modes : ['cut_and_edge'],
    notes: row.notes || '',
    active: Boolean(row.active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapInviteRow(row: any, appBaseUrl: string) {
  return {
    id: row.id,
    orderId: row.order_id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerEmail: row.provider_email,
    claimToken: row.claim_token,
    claimUrl: `${appBaseUrl}/?orderClaim=${encodeURIComponent(row.claim_token)}`,
    emailStatus: row.email_status,
    emailError: row.email_error || undefined,
    sentAt: row.sent_at,
    claimedAt: row.claimed_at || undefined,
  };
}

function mapOrderRow(row: any, invites: any[] = []) {
  return {
    id: row.id,
    orderCode: row.order_code,
    projectName: row.project_name,
    serviceMode: row.service_mode as PurchaseServiceMode,
    serviceModeLabel:
      SERVICE_MODE_LABELS[row.service_mode as PurchaseServiceMode] || row.service_mode,
    customerTier: row.customer_tier === 'pro' ? 'pro' : 'free',
    customerName: row.customer_name || '',
    customerEmail: row.customer_email || '',
    customerPhone: row.customer_phone || '',
    region: row.region || '',
    city: row.city || '',
    commune: row.commune || '',
    address: row.address || '',
    propertyType: row.property_type === 'building' ? 'building' : 'house',
    buildingAccess: row.building_access === 'stairs' ? 'stairs' : 'elevator',
    buildingFloor: row.building_floor ?? undefined,
    includeSiteMeasurement: Boolean(row.include_site_measurement),
    cabinetsCount: Number(row.cabinets_count || 0),
    netPanelsAreaM2: Number(row.net_panels_area_m2 || 0),
    boardCountEstimated: Number(row.board_count_estimated || 0),
    customerTotalClp: Number(row.customer_total_clp || 0),
    providerPayoutClp: Number(row.provider_payout_clp || 0),
    notes: row.notes || '',
    technicalSummary: row.technical_summary || {},
    status: row.status as OrderStatus,
    assignedProviderId: row.assigned_provider_id || undefined,
    assignedProviderName: row.assigned_provider_name || undefined,
    assignedProviderEmail: row.assigned_provider_email || undefined,
    assignedProviderAddress: row.assigned_provider_address || undefined,
    assignedAt: row.assigned_at || undefined,
    broadcastAt: row.broadcast_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    invites,
  };
}

function getPropertyLabels(propertyType: string, buildingAccess: string, buildingFloor?: number | null) {
  const propertyTypeLabel = propertyType === 'building' ? 'Edificio' : 'Casa';
  const buildingAccessLabel =
    propertyType !== 'building'
      ? 'Acceso directo (Casa)'
      : buildingAccess === 'stairs'
      ? `Por escalera${buildingFloor ? ` (Piso ${buildingFloor})` : ''}`
      : `Por ascensor${buildingFloor ? ` (Piso ${buildingFloor})` : ''}`;
  return { propertyTypeLabel, buildingAccessLabel };
}

export function createManufacturingOrdersRouter(): Router {
  const router = Router();

  const requireDb = async (res: Response): Promise<Pool | null> => {
    const db = getPool();
    if (!db) {
      res.status(503).json({
        success: false,
        error: 'DATABASE_URL no configurado en el servidor',
      });
      return null;
    }
    await ensureManufacturingOrdersTables(db);
    return db;
  };

  // =========================================================================
  // 1. CRUD PROVEEDORES DE MANUFACTURA
  // =========================================================================
  router.get('/providers', async (_req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const { rows } = await db.query(
        `SELECT * FROM manufacturing_providers ORDER BY created_at DESC`
      );
      return res.json({
        success: true,
        emailConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
        providers: rows.map(mapProviderRow),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] GET /providers error:', err);
      return res.status(500).json({ success: false, error: 'Error consultando proveedores' });
    }
  });

  router.post('/providers', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const body = req.body ?? {};
      const name = cleanString(body.name, 140);
      const email = cleanString(body.email, 160).toLowerCase();
      if (!name || !email || !email.includes('@')) {
        return res.status(400).json({
          success: false,
          error: 'Se requiere nombre y correo válido del proveedor',
        });
      }

      const id = cleanString(body.id, 80) || `mfg-prov-${crypto.randomBytes(6).toString('hex')}`;
      const rut = cleanString(body.rut, 30);
      const phone = cleanString(body.phone, 40);
      const workshopAddress = cleanString(body.workshopAddress, 260);
      const regions = cleanStringArray(body.regions, ['Todas']);
      const communes = cleanStringArray(body.communes, []);
      const rawModes = cleanStringArray(body.serviceModes, ['cut_and_edge', 'fabricated']);
      const serviceModes = rawModes.filter((m) => VALID_SERVICE_MODES.has(m as PurchaseServiceMode));
      const notes = cleanString(body.notes, 600);
      const active = body.active !== false;

      const { rows } = await db.query(
        `INSERT INTO manufacturing_providers
          (id, name, rut, email, phone, workshop_address, regions, communes, service_modes, notes, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11)
         RETURNING *`,
        [
          id,
          name,
          rut,
          email,
          phone,
          workshopAddress,
          JSON.stringify(regions.length ? regions : ['Todas']),
          JSON.stringify(communes),
          JSON.stringify(serviceModes.length ? serviceModes : ['cut_and_edge']),
          notes,
          active,
        ]
      );

      return res.status(201).json({
        success: true,
        provider: mapProviderRow(rows[0]),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] POST /providers error:', err);
      return res.status(500).json({ success: false, error: 'Error creando proveedor de manufactura' });
    }
  });

  router.put('/providers/:id', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const id = cleanString(req.params.id, 80);
      const body = req.body ?? {};
      const name = cleanString(body.name, 140);
      const email = cleanString(body.email, 160).toLowerCase();
      if (!id || !name || !email || !email.includes('@')) {
        return res.status(400).json({
          success: false,
          error: 'Se requiere ID, nombre y correo válido',
        });
      }

      const rut = cleanString(body.rut, 30);
      const phone = cleanString(body.phone, 40);
      const workshopAddress = cleanString(body.workshopAddress, 260);
      const regions = cleanStringArray(body.regions, ['Todas']);
      const communes = cleanStringArray(body.communes, []);
      const rawModes = cleanStringArray(body.serviceModes, ['cut_and_edge']);
      const serviceModes = rawModes.filter((m) => VALID_SERVICE_MODES.has(m as PurchaseServiceMode));
      const notes = cleanString(body.notes, 600);
      const active = body.active !== false;

      const { rows } = await db.query(
        `UPDATE manufacturing_providers
         SET name = $2,
             rut = $3,
             email = $4,
             phone = $5,
             workshop_address = $6,
             regions = $7::jsonb,
             communes = $8::jsonb,
             service_modes = $9::jsonb,
             notes = $10,
             active = $11,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          name,
          rut,
          email,
          phone,
          workshopAddress,
          JSON.stringify(regions.length ? regions : ['Todas']),
          JSON.stringify(communes),
          JSON.stringify(serviceModes.length ? serviceModes : ['cut_and_edge']),
          notes,
          active,
        ]
      );

      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Proveedor no encontrado' });
      }

      return res.json({
        success: true,
        provider: mapProviderRow(rows[0]),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] PUT /providers/:id error:', err);
      return res.status(500).json({ success: false, error: 'Error actualizando proveedor' });
    }
  });

  router.delete('/providers/:id', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const id = cleanString(req.params.id, 80);
      const { rowCount } = await db.query(
        `DELETE FROM manufacturing_providers WHERE id = $1`,
        [id]
      );
      if (!rowCount) {
        return res.status(404).json({ success: false, error: 'Proveedor no encontrado' });
      }
      return res.json({ success: true });
    } catch (err) {
      console.error('[ManufacturingOrders] DELETE /providers/:id error:', err);
      return res.status(500).json({ success: false, error: 'Error eliminando proveedor' });
    }
  });

  // =========================================================================
  // 2. ÓRDENES DE MANUFACTURA (Opción A: entran en pending_approval)
  // =========================================================================
  router.get('/orders', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const appBaseUrl = resolvePublicAppBaseUrl(req);
      const { rows: orderRows } = await db.query(
        `SELECT * FROM manufacturing_orders ORDER BY created_at DESC LIMIT 200`
      );
      const { rows: inviteRows } = await db.query(
        `SELECT * FROM manufacturing_order_invites ORDER BY sent_at DESC`
      );

      const invitesByOrder = new Map<string, any[]>();
      for (const inv of inviteRows) {
        const list = invitesByOrder.get(inv.order_id) || [];
        list.push(mapInviteRow(inv, appBaseUrl));
        invitesByOrder.set(inv.order_id, list);
      }

      return res.json({
        success: true,
        emailConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
        orders: orderRows.map((row) => mapOrderRow(row, invitesByOrder.get(row.id) || [])),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] GET /orders error:', err);
      return res.status(500).json({ success: false, error: 'Error consultando órdenes' });
    }
  });

  router.post('/orders', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const body = req.body ?? {};
      const projectName = cleanString(body.projectName, 160) || 'Proyecto Cocina Integral';
      const serviceMode = VALID_SERVICE_MODES.has(body.serviceMode)
        ? (body.serviceMode as PurchaseServiceMode)
        : 'cut_and_edge';
      const customerTier = body.customerTier === 'pro' ? 'pro' : 'free';
      const customerName = cleanString(body.customerName, 140) || 'Cliente Arquify';
      const customerEmail = cleanString(body.customerEmail, 160);
      const customerPhone = cleanString(body.customerPhone, 40);
      const region = cleanString(body.region, 120);
      const city = cleanString(body.city, 120);
      const commune = cleanString(body.commune, 120);
      const address = cleanString(body.address, 240);
      const propertyType = body.propertyType === 'building' ? 'building' : 'house';
      const buildingAccess = body.buildingAccess === 'stairs' ? 'stairs' : 'elevator';
      const buildingFloor =
        body.buildingFloor !== undefined && body.buildingFloor !== null && body.buildingFloor !== ''
          ? Math.max(1, Math.min(99, Number(body.buildingFloor) || 1))
          : null;
      const includeSiteMeasurement = Boolean(body.includeSiteMeasurement);
      const cabinetsCount = Math.max(0, Math.round(Number(body.cabinetsCount) || 0));
      const netPanelsAreaM2 = Math.max(0, Number(body.netPanelsAreaM2) || 0);
      const boardCountEstimated = Math.max(0, Math.round(Number(body.boardCountEstimated) || 0));
      const customerTotalClp = Math.max(0, Math.round(Number(body.customerTotalClp) || 0));
      const providerPayoutClp = Math.max(0, Math.round(Number(body.providerPayoutClp) || 0));
      const notes = cleanString(body.notes, 800);
      const technicalSummary =
        body.technicalSummary && typeof body.technicalSummary === 'object' ? body.technicalSummary : {};

      const id = `mfg-ord-${crypto.randomBytes(6).toString('hex')}`;
      const orderCode = generateOrderCode();

      const { rows } = await db.query(
        `INSERT INTO manufacturing_orders (
          id, order_code, project_name, service_mode, customer_tier,
          customer_name, customer_email, customer_phone,
          region, city, commune, address,
          property_type, building_access, building_floor, include_site_measurement,
          cabinets_count, net_panels_area_m2, board_count_estimated,
          customer_total_clp, provider_payout_clp, notes, technical_summary, status
        ) VALUES (
          $1,$2,$3,$4,$5,
          $6,$7,$8,
          $9,$10,$11,$12,
          $13,$14,$15,$16,
          $17,$18,$19,
          $20,$21,$22,$23::jsonb,'pending_approval'
        ) RETURNING *`,
        [
          id,
          orderCode,
          projectName,
          serviceMode,
          customerTier,
          customerName,
          customerEmail,
          customerPhone,
          region,
          city,
          commune,
          address,
          propertyType,
          buildingAccess,
          buildingFloor,
          includeSiteMeasurement,
          cabinetsCount,
          netPanelsAreaM2,
          boardCountEstimated,
          customerTotalClp,
          providerPayoutClp,
          notes,
          JSON.stringify(technicalSummary),
        ]
      );

      return res.status(201).json({
        success: true,
        order: mapOrderRow(rows[0], []),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] POST /orders error:', err);
      return res.status(500).json({ success: false, error: 'Error creando orden de manufactura' });
    }
  });

  // =========================================================================
  // 3. APROBAR Y ENVIAR CORREOS A PROVEEDORES (Broadcast con botón "Tomo el proyecto")
  // =========================================================================
  router.post('/orders/:id/broadcast', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const orderId = cleanString(req.params.id, 80);
      const body = req.body ?? {};
      const selectedProviderIds = cleanStringArray(body.providerIds, []);
      const customPayoutClp =
        body.providerPayoutClp !== undefined && body.providerPayoutClp !== null
          ? Math.max(0, Math.round(Number(body.providerPayoutClp) || 0))
          : null;
      const appBaseUrl = resolvePublicAppBaseUrl(req, body.appBaseUrl);

      const { rows: orderRows } = await db.query(
        `SELECT * FROM manufacturing_orders WHERE id = $1`,
        [orderId]
      );
      if (orderRows.length === 0) {
        return res.status(404).json({ success: false, error: 'Orden no encontrada' });
      }
      const order = orderRows[0];
      if (order.status === 'assigned' || order.status === 'completed') {
        return res.status(409).json({
          success: false,
          error: 'Esta orden ya fue adjudicada o completada. Reábrela primero si deseas reenviarla.',
        });
      }

      const effectivePayoutClp = customPayoutClp !== null ? customPayoutClp : Number(order.provider_payout_clp || 0);

      // Seleccionar proveedores elegibles (activos)
      const { rows: allProviders } = await db.query(
        `SELECT * FROM manufacturing_providers WHERE active = TRUE ORDER BY name ASC`
      );

      const targetProviders = allProviders.filter((prov) => {
        if (selectedProviderIds.length > 0) {
          return selectedProviderIds.includes(prov.id);
        }
        const modes: string[] = Array.isArray(prov.service_modes) ? prov.service_modes : [];
        const matchesMode = modes.length === 0 || modes.includes(order.service_mode);
        if (!matchesMode) return false;

        const regions: string[] = Array.isArray(prov.regions) ? prov.regions : ['Todas'];
        if (!order.region || regions.includes('Todas') || regions.length === 0) return true;
        return regions.some((r) => r.toLowerCase() === String(order.region).toLowerCase());
      });

      if (targetProviders.length === 0) {
        return res.status(400).json({
          success: false,
          error:
            'No hay proveedores activos que cubran esta modalidad/región. Agrega o selecciona al menos un proveedor.',
        });
      }

      // Marcar la orden como abierta y actualizar pago estandarizado si se editó
      const { rows: updatedOrderRows } = await db.query(
        `UPDATE manufacturing_orders
         SET status = 'open',
             provider_payout_clp = $2,
             assigned_provider_id = NULL,
             assigned_provider_name = NULL,
             assigned_provider_email = NULL,
             assigned_provider_address = NULL,
             assigned_at = NULL,
             broadcast_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, effectivePayoutClp]
      );
      const updatedOrder = updatedOrderRows[0];

      const serviceModeLabel =
        SERVICE_MODE_LABELS[updatedOrder.service_mode as PurchaseServiceMode] || updatedOrder.service_mode;
      const { propertyTypeLabel, buildingAccessLabel } = getPropertyLabels(
        updatedOrder.property_type,
        updatedOrder.building_access,
        updatedOrder.building_floor
      );

      const createdInvites: any[] = [];
      let emailsSentCount = 0;
      let emailsPreviewCount = 0;
      let emailsFailedCount = 0;

      for (const prov of targetProviders) {
        const inviteId = `mfg-inv-${crypto.randomBytes(6).toString('hex')}`;
        const claimToken = crypto.randomBytes(20).toString('hex');
        const claimUrl = `${appBaseUrl}/?orderClaim=${encodeURIComponent(claimToken)}`;

        const html = buildProviderOfferEmailHtml({
          orderCode: updatedOrder.order_code,
          projectName: updatedOrder.project_name,
          providerName: prov.name,
          serviceModeLabel,
          region: updatedOrder.region || '',
          city: updatedOrder.city || '',
          commune: updatedOrder.commune || '',
          propertyTypeLabel,
          buildingAccessLabel,
          includeSiteMeasurement: Boolean(updatedOrder.include_site_measurement),
          cabinetsCount: Number(updatedOrder.cabinets_count || 0),
          netPanelsAreaM2: Number(updatedOrder.net_panels_area_m2 || 0),
          boardCountEstimated: Number(updatedOrder.board_count_estimated || 0),
          providerPayoutClp: effectivePayoutClp,
          claimUrl,
          notes: updatedOrder.notes || '',
        });

        const emailResult = await sendTransactionalEmail({
          to: prov.email,
          subject: `[Arquify] Nuevo proyecto disponible (${updatedOrder.order_code}) — ${serviceModeLabel}`,
          html,
        });

        let emailStatus: 'sent' | 'preview' | 'failed' = 'preview';
        if (emailResult.sent) {
          emailStatus = 'sent';
          emailsSentCount += 1;
        } else if (emailResult.mode === 'preview') {
          emailStatus = 'preview';
          emailsPreviewCount += 1;
        } else {
          emailStatus = 'failed';
          emailsFailedCount += 1;
        }

        const { rows: invRows } = await db.query(
          `INSERT INTO manufacturing_order_invites
            (id, order_id, provider_id, provider_name, provider_email, claim_token, email_status, email_error)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING *`,
          [
            inviteId,
            orderId,
            prov.id,
            prov.name,
            prov.email,
            claimToken,
            emailStatus,
            emailResult.error || null,
          ]
        );
        createdInvites.push(mapInviteRow(invRows[0], appBaseUrl));
      }

      return res.json({
        success: true,
        emailConfigured: Boolean(process.env.RESEND_API_KEY?.trim()),
        summary: {
          totalProviders: targetProviders.length,
          emailsSentCount,
          emailsPreviewCount,
          emailsFailedCount,
        },
        order: mapOrderRow(updatedOrder, createdInvites),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] POST /orders/:id/broadcast error:', err);
      return res.status(500).json({ success: false, error: 'Error enviando orden a proveedores' });
    }
  });

  // =========================================================================
  // 4. ACTUALIZAR ESTADO OPERATIVO DE UNA ORDEN (Superadmin)
  // =========================================================================
  router.patch('/orders/:id/status', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const orderId = cleanString(req.params.id, 80);
      const status = cleanString(req.body?.status, 40) as OrderStatus;
      if (!VALID_ORDER_STATUSES.has(status)) {
        return res.status(400).json({ success: false, error: 'Estado de orden inválido' });
      }

      const resetAssignment = status === 'pending_approval' || status === 'open';
      const { rows } = await db.query(
        `UPDATE manufacturing_orders
         SET status = $2,
             assigned_provider_id = CASE WHEN $3 THEN NULL ELSE assigned_provider_id END,
             assigned_provider_name = CASE WHEN $3 THEN NULL ELSE assigned_provider_name END,
             assigned_provider_email = CASE WHEN $3 THEN NULL ELSE assigned_provider_email END,
             assigned_provider_address = CASE WHEN $3 THEN NULL ELSE assigned_provider_address END,
             assigned_at = CASE WHEN $3 THEN NULL ELSE assigned_at END,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [orderId, status, resetAssignment]
      );

      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: 'Orden no encontrada' });
      }

      const appBaseUrl = resolvePublicAppBaseUrl(req);
      const { rows: invRows } = await db.query(
        `SELECT * FROM manufacturing_order_invites WHERE order_id = $1 ORDER BY sent_at DESC`,
        [orderId]
      );

      return res.json({
        success: true,
        order: mapOrderRow(rows[0], invRows.map((inv) => mapInviteRow(inv, appBaseUrl))),
      });
    } catch (err) {
      console.error('[ManufacturingOrders] PATCH /orders/:id/status error:', err);
      return res.status(500).json({ success: false, error: 'Error actualizando estado de la orden' });
    }
  });

  // =========================================================================
  // 5. FLUJO PÚBLICO DE PROVEEDOR: VER DETALLE (GET) Y TOMAR PROYECTO (POST ATÓMICO)
  // =========================================================================
  router.get('/claim/:token', async (req: Request, res: Response) => {
    try {
      const db = await requireDb(res);
      if (!db) return;

      const token = cleanString(req.params.token, 120);
      if (!token) {
        return res.status(400).json({ success: false, error: 'Token inválido' });
      }

      const { rows } = await db.query(
        `SELECT
           inv.id AS invite_id,
           inv.provider_id,
           inv.provider_name,
           inv.provider_email,
           inv.claimed_at,
           prov.workshop_address AS invite_provider_address,
           ord.*
         FROM manufacturing_order_invites inv
         JOIN manufacturing_orders ord ON ord.id = inv.order_id
         LEFT JOIN manufacturing_providers prov ON prov.id = inv.provider_id
         WHERE inv.claim_token = $1
         LIMIT 1`,
        [token]
      );

      if (rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Enlace de proyecto no válido o expirado.',
        });
      }

      const row = rows[0];
      const claimedByThisProvider =
        row.status !== 'open' &&
        row.status !== 'pending_approval' &&
        row.assigned_provider_id === row.provider_id;
      const alreadyTakenByOther =
        row.status !== 'open' &&
        row.assigned_provider_id &&
        row.assigned_provider_id !== row.provider_id;

      // Proteger datos personales del cliente final hasta que este proveedor sea el adjudicado
      return res.json({
        success: true,
        invite: {
          providerId: row.provider_id,
          providerName: row.provider_name,
          providerEmail: row.provider_email,
          workshopAddress: row.invite_provider_address || '',
          claimedByThisProvider,
          alreadyTakenByOther: Boolean(alreadyTakenByOther),
          canClaim: row.status === 'open',
        },
        order: {
          orderCode: row.order_code,
          projectName: row.project_name,
          serviceMode: row.service_mode,
          serviceModeLabel:
            SERVICE_MODE_LABELS[row.service_mode as PurchaseServiceMode] || row.service_mode,
          region: row.region || '',
          city: row.city || '',
          commune: row.commune || '',
          propertyType: row.property_type === 'building' ? 'building' : 'house',
          buildingAccess: row.building_access === 'stairs' ? 'stairs' : 'elevator',
          buildingFloor: row.building_floor ?? undefined,
          includeSiteMeasurement: Boolean(row.include_site_measurement),
          cabinetsCount: Number(row.cabinets_count || 0),
          netPanelsAreaM2: Number(row.net_panels_area_m2 || 0),
          boardCountEstimated: Number(row.board_count_estimated || 0),
          providerPayoutClp: Number(row.provider_payout_clp || 0),
          notes: row.notes || '',
          technicalSummary: row.technical_summary || {},
          status: row.status,
          assignedAt: row.assigned_at || undefined,
          ...(claimedByThisProvider
            ? {
                customerName: row.customer_name || '',
                customerPhone: row.customer_phone || '',
                address: row.address || '',
              }
            : {}),
        },
      });
    } catch (err) {
      console.error('[ManufacturingOrders] GET /claim/:token error:', err);
      return res.status(500).json({ success: false, error: 'Error consultando orden' });
    }
  });

  router.post('/claim/:token', async (req: Request, res: Response) => {
    const db = await requireDb(res);
    if (!db) return;

    const token = cleanString(req.params.token, 120);
    if (!token) {
      return res.status(400).json({ success: false, error: 'Token inválido' });
    }

    const client = await db.connect();
    try {
      await client.query('BEGIN');

      const { rows: invRows } = await client.query(
        `SELECT
           inv.id AS invite_id,
           inv.order_id,
           inv.provider_id,
           inv.provider_name,
           inv.provider_email,
           prov.workshop_address
         FROM manufacturing_order_invites inv
         LEFT JOIN manufacturing_providers prov ON prov.id = inv.provider_id
         WHERE inv.claim_token = $1
         LIMIT 1`,
        [token]
      );

      if (invRows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          error: 'Enlace de proyecto no válido.',
        });
      }

      const inv = invRows[0];

      // Adjudicación atómica: SOLO si status = 'open'
      const { rows: claimedOrderRows } = await client.query(
        `UPDATE manufacturing_orders
         SET status = 'assigned',
             assigned_provider_id = $2,
             assigned_provider_name = $3,
             assigned_provider_email = $4,
             assigned_provider_address = $5,
             assigned_at = NOW(),
             updated_at = NOW()
         WHERE id = $1 AND status = 'open'
         RETURNING *`,
        [
          inv.order_id,
          inv.provider_id,
          inv.provider_name,
          inv.provider_email,
          inv.workshop_address || '',
        ]
      );

      if (claimedOrderRows.length === 0) {
        const { rows: currentRows } = await client.query(
          `SELECT status, assigned_provider_id, assigned_at FROM manufacturing_orders WHERE id = $1`,
          [inv.order_id]
        );
        await client.query('ROLLBACK');

        const current = currentRows[0];
        if (current && current.assigned_provider_id === inv.provider_id) {
          return res.json({
            success: true,
            alreadyClaimedByYou: true,
            message: 'Este proyecto ya estaba adjudicado a tu taller.',
          });
        }
        return res.status(409).json({
          success: false,
          alreadyTaken: true,
          error: 'Este proyecto ya fue tomado por otro proveedor.',
        });
      }

      await client.query(
        `UPDATE manufacturing_order_invites SET claimed_at = NOW() WHERE id = $1`,
        [inv.invite_id]
      );

      await client.query('COMMIT');

      const claimedOrder = claimedOrderRows[0];
      const serviceModeLabel =
        SERVICE_MODE_LABELS[claimedOrder.service_mode as PurchaseServiceMode] || claimedOrder.service_mode;
      const { propertyTypeLabel, buildingAccessLabel } = getPropertyLabels(
        claimedOrder.property_type,
        claimedOrder.building_access,
        claimedOrder.building_floor
      );

      // Notificación por correo al proveedor adjudicado y al Superadmin (no bloqueante si falla Resend)
      const awardedHtml = buildProviderAwardedEmailHtml({
        orderCode: claimedOrder.order_code,
        projectName: claimedOrder.project_name,
        providerName: inv.provider_name,
        providerWorkshopAddress: inv.workshop_address || '',
        serviceModeLabel,
        region: claimedOrder.region || '',
        city: claimedOrder.city || '',
        commune: claimedOrder.commune || '',
        propertyTypeLabel,
        buildingAccessLabel,
        includeSiteMeasurement: Boolean(claimedOrder.include_site_measurement),
        cabinetsCount: Number(claimedOrder.cabinets_count || 0),
        netPanelsAreaM2: Number(claimedOrder.net_panels_area_m2 || 0),
        boardCountEstimated: Number(claimedOrder.board_count_estimated || 0),
        providerPayoutClp: Number(claimedOrder.provider_payout_clp || 0),
      });

      void sendTransactionalEmail({
        to: inv.provider_email,
        subject: `[Arquify] ¡Proyecto adjudicado! Orden ${claimedOrder.order_code}`,
        html: awardedHtml,
      });

      const adminEmail = process.env.ADMIN_NOTIFICATION_EMAIL?.trim();
      if (adminEmail) {
        void sendTransactionalEmail({
          to: adminEmail,
          subject: `[Arquify Admin] Orden ${claimedOrder.order_code} tomada por ${inv.provider_name}`,
          html: awardedHtml,
        });
      }

      return res.json({
        success: true,
        message: '¡Proyecto adjudicado con éxito! Te hemos enviado la confirmación y coordinaremos el despacho de materiales.',
        order: {
          orderCode: claimedOrder.order_code,
          projectName: claimedOrder.project_name,
          status: claimedOrder.status,
          assignedAt: claimedOrder.assigned_at,
          workshopAddress: inv.workshop_address || '',
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[ManufacturingOrders] POST /claim/:token error:', err);
      return res.status(500).json({ success: false, error: 'Error al adjudicar el proyecto' });
    } finally {
      client.release();
    }
  });

  return router;
}
