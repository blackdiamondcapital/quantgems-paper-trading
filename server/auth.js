import jwt from 'jsonwebtoken';
import { createHash } from 'crypto';
import { pool } from './pool.js';

const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();
const MAIN_BACKEND_URL = String(
  process.env.MAIN_BACKEND_URL
    || process.env.VITE_BACKEND_URL
    || 'https://taiwan-stock-returns-quantgems-vue-vercel.onrender.com'
)
  .trim()
  .replace(/\/$/, '');
const AUTH_CACHE_TTL_MS = Math.max(
  60_000,
  Number(process.env.AUTH_CACHE_TTL_MS) || 5 * 60_000
);
const authCache = new Map();
const authInFlight = new Map();

function extractUser(json) {
  return json?.data?.user || json?.user || null;
}

async function resolveUserViaMainBackend(token) {
  const resp = await fetch(`${MAIN_BACKEND_URL}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(json?.message || `auth/me ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  const user = extractUser(json);
  if (!user?.id) {
    throw new Error('主站未回傳使用者');
  }
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    plan: user.plan,
    subscription_status: user.subscription_status,
    is_active: user.is_active !== false,
  };
}

async function resolveUserViaLocalJwt(token) {
  if (!JWT_SECRET) {
    throw new Error('本站未啟用本地 JWT 驗證');
  }
  const decoded = jwt.verify(token, JWT_SECRET);
  const userId = decoded?.id;
  if (!userId) {
    throw new Error('登入狀態無效');
  }

  const result = await pool.query(
    `SELECT id, username, email, full_name, role, plan, subscription_status, is_active
     FROM users WHERE id = $1 LIMIT 1`,
    [userId]
  );
  const user = result.rows[0];
  if (!user || user.is_active === false) {
    throw new Error('帳號不存在或已停權');
  }
  return user;
}

function tokenCacheKey(token) {
  return createHash('sha256').update(token).digest('base64url');
}

async function resolveAuthenticatedUser(token) {
  const key = tokenCacheKey(token);
  const cached = authCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.user;
  if (cached) authCache.delete(key);
  if (authInFlight.has(key)) return authInFlight.get(key);

  const promise = (async () => {
    let lastError = null;
    if (JWT_SECRET) {
      try {
        return await resolveUserViaLocalJwt(token);
      } catch (localErr) {
        lastError = localErr;
      }
    }
    try {
      return await resolveUserViaMainBackend(token);
    } catch (err) {
      lastError = err;
    }
    throw lastError || new Error('登入狀態已失效，請重新登入');
  })();
  authInFlight.set(key, promise);
  try {
    const user = await promise;
    if (authCache.size > 500) {
      for (const [cacheKey, value] of authCache) {
        if (value.expiresAt <= Date.now()) authCache.delete(cacheKey);
      }
    }
    authCache.set(key, { user, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
    return user;
  } finally {
    authInFlight.delete(key);
  }
}

export async function requireAuth(req, res, next) {
  const authStartedAt = Date.now();
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) {
      return res.status(401).json({ success: false, message: '請先登入' });
    }

    try {
      req.user = await resolveAuthenticatedUser(token);
      res.setHeader('Server-Timing', `auth;dur=${Date.now() - authStartedAt}`);
      return next();
    } catch (err) {
      res.setHeader('Server-Timing', `auth;dur=${Date.now() - authStartedAt}`);
      return res.status(401).json({
        success: false,
        message: err?.message || '登入狀態已失效，請重新登入',
      });
    }
  } catch (err) {
    return res.status(401).json({ success: false, message: '登入狀態已失效，請重新登入' });
  }
}
