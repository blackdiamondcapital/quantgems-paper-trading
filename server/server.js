import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import paperTradingRoutes from './paperTradingRoutes.js';
import { requireAuth } from './auth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

dotenv.config();

export const app = express();
const PORT = Number(process.env.PORT || 3012);
const SITE_ORIGIN = process.env.SITE_ORIGIN || 'http://localhost:5178';
const ALLOWED_ORIGINS = new Set([
  SITE_ORIGIN,
  'https://paper.quantgems.com',
  'https://quantgems-paper-trading.vercel.app',
  'http://localhost:5178',
  'http://127.0.0.1:5178',
].filter(Boolean).map((origin) => String(origin).replace(/\/$/, '')));

app.use(cors({
  credentials: true,
  origin(origin, callback) {
    if (!origin || ALLOWED_ORIGINS.has(String(origin).replace(/\/$/, ''))) {
      return callback(null, true);
    }
    return callback(new Error('此來源未獲授權'));
  },
}));
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({ success: true, service: 'quantgems-paper-trading', time: new Date().toISOString() });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  // 對齊主站 / 財報引擎回傳形狀，方便前端共用 extractUser
  res.json({ success: true, data: { user: req.user }, user: req.user });
});

app.post('/api/auth/logout', (req, res) => {
  // Token 由主站簽發；本站只負責清前端 localStorage，此端點供相容呼叫
  res.json({ success: true, message: '已登出' });
});

app.use('/api/paper-trading', paperTradingRoutes);

app.use((err, req, res, next) => {
  console.error('[paper-trading-site] unhandled error:', err);
  res.status(500).json({ success: false, message: '伺服器錯誤' });
});

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  app.listen(PORT, () => {
    console.log(`[paper-trading-site] server listening on :${PORT}`);
  });
}

export default app;
