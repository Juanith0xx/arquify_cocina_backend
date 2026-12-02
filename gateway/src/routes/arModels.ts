import crypto from 'node:crypto';
import express, { Router } from 'express';
import { Pool } from 'pg';
import type { Request, Response } from 'express';

const MODEL_ID_REGEX = /^[a-z0-9]{6,32}$/;
const MAX_GLB_BYTES = 20 * 1024 * 1024; // 20 MB máx por modelo AR
const GLB_MAGIC_HEADER = Buffer.from('glTF', 'ascii');

let pool: Pool | null = null;
let tableReadyPromise: Promise<void> | null = null;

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

async function ensureArModelsTable(db: Pool): Promise<void> {
  if (!tableReadyPromise) {
    tableReadyPromise = db
      .query(`
        CREATE TABLE IF NOT EXISTS ar_models (
          id TEXT PRIMARY KEY,
          project_name TEXT,
          glb_data BYTEA NOT NULL,
          size_bytes INTEGER NOT NULL,
          width_m DOUBLE PRECISION,
          height_m DOUBLE PRECISION,
          depth_m DOUBLE PRECISION,
          module_count INTEGER NOT NULL DEFAULT 0,
          include_walls BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days')
        );
        CREATE INDEX IF NOT EXISTS idx_ar_models_expires_at
          ON ar_models (expires_at);
      `)
      .then(() => undefined)
      .catch((err) => {
        tableReadyPromise = null;
        throw err;
      });
  }
  return tableReadyPromise;
}

function generateModelId(length = 10): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function parseOptionalPositiveNumber(raw: unknown, max = 100): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > max) return null;
  return Math.round(num * 1000) / 1000;
}

function parseOptionalCount(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num) || num < 0 || num > 1000) return 0;
  return num;
}

function setPublicArCorsHeaders(res: Response): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

export function createArModelsRouter(): Router {
  const router = Router();

  router.use((_req, res, next) => {
    setPublicArCorsHeaders(res);
    next();
  });

  router.options('*', (_req, res) => {
    return res.status(204).end();
  });

  // Publicar archivo .glb binario listo para AR (iOS Quick Look + Android Scene Viewer / WebXR)
  router.post(
    '/',
    express.raw({
      type: ['model/gltf-binary', 'application/octet-stream'],
      limit: MAX_GLB_BYTES,
    }),
    async (req: Request, res: Response) => {
      const db = getPool();
      if (!db) {
        return res.status(503).json({
          success: false,
          error: 'DATABASE_URL no está configurada en el servidor',
        });
      }

      const rawBuffer = req.body;
      if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length < 12) {
        return res.status(400).json({
          success: false,
          error: 'Se requiere un archivo binario .glb válido',
        });
      }

      if (rawBuffer.length > MAX_GLB_BYTES) {
        return res.status(413).json({
          success: false,
          error: 'El modelo 3D supera el límite máximo permitido de 20 MB',
        });
      }

      // Validar firma binaria oficial de glTF 2.0 ("glTF")
      if (!rawBuffer.subarray(0, 4).equals(GLB_MAGIC_HEADER)) {
        return res.status(400).json({
          success: false,
          error: 'El archivo enviado no tiene cabecera glTF/GLB válida',
        });
      }

      const requestedId =
        typeof req.query.id === 'string' ? req.query.id.trim().toLowerCase() : '';
      const id = requestedId || generateModelId(10);

      if (!MODEL_ID_REGEX.test(id)) {
        return res.status(400).json({
          success: false,
          error: 'ID de modelo AR inválido',
        });
      }

      const projectName =
        typeof req.query.projectName === 'string'
          ? req.query.projectName.trim().slice(0, 160) || null
          : null;
      const widthM = parseOptionalPositiveNumber(req.query.widthM);
      const heightM = parseOptionalPositiveNumber(req.query.heightM);
      const depthM = parseOptionalPositiveNumber(req.query.depthM);
      const moduleCount = parseOptionalCount(req.query.moduleCount);
      const includeWalls = req.query.includeWalls === '1' || req.query.includeWalls === 'true';

      try {
        await ensureArModelsTable(db);

        // Limpieza oportunista de modelos expirados (no bloquea la publicación)
        void db.query('DELETE FROM ar_models WHERE expires_at < NOW()').catch(() => undefined);

        await db.query(
          `
            INSERT INTO ar_models (
              id,
              project_name,
              glb_data,
              size_bytes,
              width_m,
              height_m,
              depth_m,
              module_count,
              include_walls
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (id) DO NOTHING
          `,
          [
            id,
            projectName,
            rawBuffer,
            rawBuffer.length,
            widthM,
            heightM,
            depthM,
            moduleCount,
            includeWalls,
          ]
        );

        return res.status(201).json({
          success: true,
          id,
          sizeBytes: rawBuffer.length,
          modelPath: `/api/v1/ar-models/${id}/model.glb`,
        });
      } catch (error) {
        console.error('[ArModels] Error guardando modelo GLB en PostgreSQL:', error);
        return res.status(500).json({
          success: false,
          error: 'No se pudo publicar el modelo AR en PostgreSQL',
        });
      }
    }
  );

  // Metadatos públicos del modelo AR por ID (sin login)
  router.get('/:id', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      return res.status(503).json({
        success: false,
        error: 'DATABASE_URL no está configurada en el servidor',
      });
    }

    const rawId = typeof req.params.id === 'string' ? req.params.id.trim().toLowerCase() : '';
    if (!MODEL_ID_REGEX.test(rawId)) {
      return res.status(400).json({
        success: false,
        error: 'ID de modelo AR inválido',
      });
    }

    try {
      await ensureArModelsTable(db);
      const result = await db.query(
        `
          SELECT
            id,
            project_name,
            size_bytes,
            width_m,
            height_m,
            depth_m,
            module_count,
            include_walls,
            created_at,
            expires_at
          FROM ar_models
          WHERE id = $1 AND expires_at > NOW()
          LIMIT 1
        `,
        [rawId]
      );

      if (result.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'Modelo AR no encontrado o expirado',
        });
      }

      const row = result.rows[0];
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).json({
        success: true,
        id: row.id,
        projectName: row.project_name,
        sizeBytes: row.size_bytes,
        widthM: row.width_m,
        heightM: row.height_m,
        depthM: row.depth_m,
        moduleCount: row.module_count,
        includeWalls: row.include_walls,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        modelPath: `/api/v1/ar-models/${row.id}/model.glb`,
      });
    } catch (error) {
      console.error('[ArModels] Error consultando metadatos AR:', error);
      return res.status(500).json({
        success: false,
        error: 'No se pudo consultar el modelo AR',
      });
    }
  });

  // Descarga directa del binario .glb para <model-viewer>, Android Scene Viewer e iOS Quick Look
  const serveGlb = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      return res.status(503).json({
        success: false,
        error: 'DATABASE_URL no está configurada en el servidor',
      });
    }

    const rawId = typeof req.params.id === 'string' ? req.params.id.trim().toLowerCase() : '';
    if (!MODEL_ID_REGEX.test(rawId)) {
      return res.status(400).json({
        success: false,
        error: 'ID de modelo AR inválido',
      });
    }

    try {
      await ensureArModelsTable(db);
      const result = await db.query(
        `
          SELECT glb_data, size_bytes
          FROM ar_models
          WHERE id = $1 AND expires_at > NOW()
          LIMIT 1
        `,
        [rawId]
      );

      if (result.rows.length === 0 || !result.rows[0].glb_data) {
        return res.status(404).json({
          success: false,
          error: 'Modelo GLB no encontrado o expirado',
        });
      }

      const buffer: Buffer = result.rows[0].glb_data;
      res.status(200);
      res.setHeader('Content-Type', 'model/gltf-binary');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Content-Disposition', `inline; filename="arquify-ar-${rawId}.glb"`);
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');

      if (req.method === 'HEAD') {
        return res.end();
      }
      return res.send(buffer);
    } catch (error) {
      console.error('[ArModels] Error sirviendo binario GLB:', error);
      return res.status(500).json({
        success: false,
        error: 'No se pudo descargar el modelo GLB',
      });
    }
  };

  router.head('/:id/model.glb', serveGlb);
  router.get('/:id/model.glb', serveGlb);

  return router;
}
