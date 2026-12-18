import crypto from 'node:crypto';

const STATE_KEY = process.env.STATE_STORAGE_KEY || 'autocuidado3d:state:v2';
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MB

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-sync-key');
  res.setHeader('Cache-Control', 'no-store');
}

function getRedisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ''), token };
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorized(req) {
  const secret = process.env.SYNC_SECRET;
  if (!secret) return true;
  const provided = req.headers['x-sync-key'] || '';
  return safeEqual(provided, secret);
}

async function redisCommand(config, commandArray) {
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commandArray)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Redis REST HTTP ${response.status}: ${errText.slice(0, 180)}`);
  }

  return response.json();
}

function isValidStatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (!Array.isArray(payload.cars)) return false;
  return true;
}

export default async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (!['GET', 'POST', 'PUT'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST, PUT, OPTIONS');
    return res.status(405).json({ ok: false, error: 'Método não permitido.' });
  }

  if (!isAuthorized(req)) {
    return res.status(401).json({
      ok: false,
      error: 'Chave de sincronização inválida ou ausente (x-sync-key).'
    });
  }

  const redis = getRedisConfig();
  if (!redis) {
    return res.status(503).json({
      ok: false,
      configured: false,
      message: 'Banco Redis/KV ainda não configurado nas variáveis de ambiente da Vercel. O app segue operando localmente.'
    });
  }

  try {
    if (req.method === 'GET') {
      const data = await redisCommand(redis, ['GET', STATE_KEY]);
      if (!data || data.result === null || data.result === undefined) {
        return res.status(200).json({ ok: true, configured: true, state: null });
      }
      const parsed = typeof data.result === 'string' ? JSON.parse(data.result) : data.result;
      return res.status(200).json({ ok: true, configured: true, state: parsed });
    }

    let body;
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    } catch {
      return res.status(400).json({ ok: false, error: 'JSON inválido no corpo da requisição.' });
    }

    const candidate = body && body.state ? body.state : body;
    if (!isValidStatePayload(candidate)) {
      return res.status(400).json({
        ok: false,
        error: 'Estrutura de estado inválida. Esperado objeto contendo o array "cars".'
      });
    }

    const normalized = {
      schemaVersion: Number(candidate.schemaVersion) || 2,
      activeCarId: typeof candidate.activeCarId === 'string' ? candidate.activeCarId : null,
      cars: candidate.cars,
      updatedAt: candidate.updatedAt || new Date().toISOString()
    };

    const serialized = JSON.stringify(normalized);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
      return res.status(413).json({
        ok: false,
        error: 'Payload excede o limite de 4 MB.'
      });
    }

    await redisCommand(redis, ['SET', STATE_KEY, serialized]);

    return res.status(200).json({
      ok: true,
      configured: true,
      updatedAt: normalized.updatedAt
    });
  } catch (err) {
    console.error('[api/state]', err);
    return res.status(500).json({
      ok: false,
      error: 'Erro interno ao sincronizar estado na nuvem.'
    });
  }
}