import express from 'express';
import { randomBytes, timingSafeEqual } from 'crypto';
import { pool } from './pool.js';
import { requireAuth } from './auth.js';
import {
  CREDIT_RULES,
  accruedInterest,
  dueDate,
  maintenanceRatio,
  marginOpenAmounts,
  shortOpenAmounts,
  smartOrderTrigger,
  updateTrailingReference,
} from './tradingMath.js';

const router = express.Router();

const MAX_ACCOUNTS_PER_USER = 5;
const MIN_INITIAL_CASH = 100_000;
const MAX_INITIAL_CASH = 100_000_000;
const DEFAULT_INITIAL_CASH = 100_000_000;
export const COMPETITION_INITIAL_CASH = 10_000_000;
export const COMPETITION_MIN_TRADES = 5;
const FEE_RATE = 0.001425; // 手續費 0.1425%
const FEE_MIN = 20; // 最低手續費 NT$20
const TAX_RATE = 0.003; // 證交稅 0.3%（賣出）
const VALID_SIDES = new Set(['buy', 'sell']);
const VALID_ORDER_TYPES = new Set(['market', 'limit', 'stop_loss']);
const VALID_TRADE_MODES = new Set(['cash', 'margin', 'short']);

const trimText = (value, max = 200) => String(value ?? '').trim().slice(0, max);

function normalizeSymbol(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\.(TW|TWO)$/i, '');
}

function symbolCandidates(symbols) {
  const normalized = [...new Set((symbols || []).map(normalizeSymbol).filter(Boolean))];
  return [...new Set(normalized.flatMap((symbol) => [symbol, `${symbol}.TW`, `${symbol}.TWO`]))];
}

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function calcFee(amount) {
  return Math.max(FEE_MIN, Math.round(amount * FEE_RATE));
}

function calcTax(amount) {
  return Math.round(amount * TAX_RATE);
}

const PAPER_SCHEMA_VERSION = 5;
let ensuredTables = false;
let ensureTablesPromise = null;

async function ensureTables() {
  if (ensuredTables) return;
  if (!ensureTablesPromise) {
    ensureTablesPromise = ensureTablesOnce().catch((err) => {
      ensureTablesPromise = null;
      throw err;
    });
  }
  return ensureTablesPromise;
}

async function ensureTablesOnce() {
  try {
    const versionResult = await pool.query(
      'SELECT version FROM paper_schema_meta WHERE id = 1 LIMIT 1'
    );
    if (Number(versionResult.rows[0]?.version || 0) >= PAPER_SCHEMA_VERSION) {
      ensuredTables = true;
      return;
    }
  } catch (err) {
    if (err?.code !== '42P01') throw err;
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_accounts (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      initial_cash NUMERIC NOT NULL,
      cash NUMERIC NOT NULL,
      realized_pnl NUMERIC NOT NULL DEFAULT 0,
      total_fee NUMERIC NOT NULL DEFAULT 0,
      total_tax NUMERIC NOT NULL DEFAULT 0,
      last_equity NUMERIC,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      reset_at TIMESTAMPTZ
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS paper_accounts_user_id_idx ON paper_accounts(user_id)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_positions (
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      quantity NUMERIC NOT NULL DEFAULT 0,
      avg_cost NUMERIC NOT NULL DEFAULT 0,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (account_id, symbol)
    )
  `);
  await pool.query('ALTER TABLE paper_positions ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW()');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_orders (
      id BIGSERIAL PRIMARY KEY,
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      order_type TEXT NOT NULL DEFAULT 'market',
      quantity NUMERIC NOT NULL,
      limit_price NUMERIC,
      status TEXT NOT NULL DEFAULT 'pending',
      filled_price NUMERIC,
      fee NUMERIC,
      tax NUMERIC,
      reject_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      filled_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS paper_orders_account_id_idx ON paper_orders(account_id, created_at DESC)');
  await pool.query('CREATE INDEX IF NOT EXISTS paper_orders_status_idx ON paper_orders(status)');
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_orders_account_pending_idx
    ON paper_orders(account_id, created_at ASC)
    WHERE status = 'pending'
  `);
  await pool.query('ALTER TABLE paper_orders ADD COLUMN IF NOT EXISTS reserved_cash NUMERIC NOT NULL DEFAULT 0');
  await pool.query("ALTER TABLE paper_orders ADD COLUMN IF NOT EXISTS trade_mode TEXT NOT NULL DEFAULT 'cash'");
  await pool.query("ALTER TABLE paper_orders ADD COLUMN IF NOT EXISTS smart_config JSONB NOT NULL DEFAULT '{}'::jsonb");
  await pool.query('ALTER TABLE paper_orders ADD COLUMN IF NOT EXISTS system_generated BOOLEAN NOT NULL DEFAULT FALSE');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_trades (
      id BIGSERIAL PRIMARY KEY,
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      order_id BIGINT,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      quantity NUMERIC NOT NULL,
      price NUMERIC NOT NULL,
      fee NUMERIC NOT NULL DEFAULT 0,
      tax NUMERIC NOT NULL DEFAULT 0,
      realized_pnl NUMERIC,
      traded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS paper_trades_account_id_idx ON paper_trades(account_id, traded_at DESC)');
  await pool.query("ALTER TABLE paper_trades ADD COLUMN IF NOT EXISTS trade_mode TEXT NOT NULL DEFAULT 'cash'");
  await pool.query(`
    UPDATE paper_positions p
    SET opened_at = first_buy.traded_at
    FROM (
      SELECT account_id, symbol, MIN(traded_at) AS traded_at
      FROM paper_trades
      WHERE side = 'buy'
      GROUP BY account_id, symbol
    ) first_buy
    WHERE p.account_id = first_buy.account_id
      AND p.symbol = first_buy.symbol
      AND p.opened_at > first_buy.traded_at
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_credit_lots (
      id BIGSERIAL PRIMARY KEY,
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('margin', 'short')),
      initial_quantity NUMERIC NOT NULL,
      remaining_quantity NUMERIC NOT NULL,
      entry_price NUMERIC NOT NULL,
      principal NUMERIC NOT NULL DEFAULT 0,
      collateral NUMERIC NOT NULL DEFAULT 0,
      annual_rate NUMERIC NOT NULL DEFAULT 0,
      opened_on DATE NOT NULL,
      due_on DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      closed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_credit_lots_open_idx
    ON paper_credit_lots(account_id, symbol, mode, opened_on)
    WHERE status = 'open'
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_smart_orders (
      id BIGSERIAL PRIMARY KEY,
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_order_id BIGINT,
      credit_lot_id BIGINT REFERENCES paper_credit_lots(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      trade_mode TEXT NOT NULL DEFAULT 'cash',
      quantity NUMERIC NOT NULL,
      take_profit_price NUMERIC,
      stop_loss_price NUMERIC,
      trail_percent NUMERIC,
      reference_price NUMERIC,
      status TEXT NOT NULL DEFAULT 'active',
      triggered_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      triggered_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_smart_orders_active_idx
    ON paper_smart_orders(account_id, status)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_smart_orders_account_created_idx
    ON paper_smart_orders(account_id, created_at DESC)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_equity_history (
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      date DATE NOT NULL,
      equity NUMERIC NOT NULL,
      PRIMARY KEY (account_id, date)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_competition_seasons (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL,
      initial_cash NUMERIC NOT NULL DEFAULT 10000000,
      minimum_trades INTEGER NOT NULL DEFAULT 5,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_competition_seasons_dates_idx
    ON paper_competition_seasons(starts_at, ends_at)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_competition_entries (
      id BIGSERIAL PRIMARY KEY,
      season_id BIGINT NOT NULL REFERENCES paper_competition_seasons(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account_id BIGINT NOT NULL UNIQUE REFERENCES paper_accounts(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      final_equity NUMERIC,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finalized_at TIMESTAMPTZ,
      UNIQUE(season_id, user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS paper_competition_entries_season_idx
    ON paper_competition_entries(season_id, joined_at)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_share_links (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      account_id BIGINT NOT NULL REFERENCES paper_accounts(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS paper_share_links_active_account_idx
    ON paper_share_links(account_id)
    WHERE revoked_at IS NULL
  `);

  await pool.query(
    `WITH eligible AS (
       SELECT a.id AS account_id, ($1::numeric - a.initial_cash) AS cash_delta
       FROM paper_accounts a
       JOIN paper_competition_entries e ON e.account_id = a.id
       JOIN paper_competition_seasons s ON s.id = e.season_id
       WHERE s.ends_at > NOW()
         AND a.initial_cash <> $1::numeric
     ),
     history_update AS (
       UPDATE paper_equity_history h
       SET equity = h.equity + eligible.cash_delta
       FROM eligible
       WHERE h.account_id = eligible.account_id
       RETURNING h.account_id
     ),
     account_update AS (
       UPDATE paper_accounts a
       SET initial_cash = $1::numeric,
           cash = a.cash + eligible.cash_delta,
           last_equity = CASE
             WHEN a.last_equity IS NULL THEN NULL
             ELSE a.last_equity + eligible.cash_delta
           END,
           updated_at = NOW()
       FROM eligible
       WHERE a.id = eligible.account_id
       RETURNING a.id
     ),
     season_update AS (
       UPDATE paper_competition_seasons
       SET initial_cash = $1::numeric
       WHERE ends_at > NOW()
         AND initial_cash <> $1::numeric
       RETURNING id
     )
     SELECT
       (SELECT COUNT(*) FROM account_update) AS accounts_updated,
       (SELECT COUNT(*) FROM history_update) AS history_updated,
       (SELECT COUNT(*) FROM season_update) AS seasons_updated`,
    [COMPETITION_INITIAL_CASH]
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS paper_schema_meta (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(
    `INSERT INTO paper_schema_meta (id, version, updated_at)
     VALUES (1, $1, NOW())
     ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, updated_at = NOW()`,
    [PAPER_SCHEMA_VERSION]
  );
  ensuredTables = true;
}

async function getLatestCloses(client, symbols) {
  const candidates = symbolCandidates(symbols);
  if (!candidates.length) return new Map();
  const result = await client.query(
    `SELECT DISTINCT ON (base_symbol) base_symbol, close_price, date FROM (
       SELECT
         regexp_replace(upper(trim(symbol::text)), '\\.(TW|TWO)$', '', 'i') AS base_symbol,
         close_price::numeric,
         date
       FROM tw_stock_prices
       WHERE symbol = ANY($1::text[])
     ) t
     ORDER BY base_symbol, date DESC`,
    [candidates]
  );
  const map = new Map();
  for (const row of result.rows) {
    const price = finite(row.close_price);
    if (price !== null && price > 0) {
      map.set(String(row.base_symbol), { price, date: row.date });
    }
  }
  return map;
}

async function getSymbolName(client, symbol) {
  const candidates = symbolCandidates([symbol]);
  try {
    const result = await client.query(
      `SELECT COALESCE(short_name, name) AS name FROM tw_stock_symbols
       WHERE symbol = ANY($1::text[])
       LIMIT 1`,
      [candidates]
    );
    return result.rows[0]?.name || '';
  } catch {
    return '';
  }
}

async function getSymbolNames(client, symbols) {
  const normalized = [...new Set((symbols || []).map(normalizeSymbol).filter(Boolean))];
  if (!normalized.length) return new Map();
  const candidates = symbolCandidates(normalized);
  try {
    const result = await client.query(
      `SELECT regexp_replace(upper(trim(symbol::text)), '\\.(TW|TWO)$', '', 'i') AS symbol,
              COALESCE(short_name, name) AS name
       FROM tw_stock_symbols
       WHERE symbol = ANY($1::text[])`,
      [candidates]
    );
    return new Map(result.rows.map((row) => [String(row.symbol), row.name || '']));
  } catch {
    return new Map();
  }
}

/**
 * 在交易中執行成交（呼叫端需已 BEGIN transaction 並鎖定 account row）。
 * 回傳 { ok, reason }。
 */
async function applyFill(client, account, order, price, priceDate) {
  const qty = Number(order.quantity);
  const amount = Math.round(price * qty);
  const fee = calcFee(amount);

  if (order.side === 'buy') {
    const cost = amount + fee;
    const reservedCash = Number(order.reserved_cash || 0);
    if (Number(account.cash) + reservedCash < cost) {
      return { ok: false, reason: '現金不足' };
    }
    await client.query(
      `INSERT INTO paper_positions (account_id, symbol, quantity, avg_cost, opened_at, updated_at)
       VALUES ($1, $2, $3::numeric, $4::numeric + $5::numeric / $3::numeric, $6, NOW())
       ON CONFLICT (account_id, symbol) DO UPDATE SET
         avg_cost = (
           paper_positions.avg_cost * paper_positions.quantity
             + $4::numeric * $3::numeric
             + $5::numeric
         ) / (paper_positions.quantity + $3::numeric),
         quantity = paper_positions.quantity + $3::numeric,
         updated_at = NOW()`,
      [account.id, order.symbol, qty, price, fee, priceDate || new Date()]
    );
    await client.query(
      `UPDATE paper_accounts SET cash = cash + $2 - $3, total_fee = total_fee + $4, updated_at = NOW() WHERE id = $1`,
      [account.id, reservedCash, cost, fee]
    );
    await client.query(
      `INSERT INTO paper_trades
         (account_id, user_id, order_id, symbol, side, quantity, price, fee, tax, trade_mode)
       VALUES ($1, $2, $3, $4, 'buy', $5, $6, $7, 0, 'margin')`,
      [account.id, order.user_id, order.id, order.symbol, qty, price, fee]
    );
    account.cash = Number(account.cash) + reservedCash - cost;
    return { ok: true };
  }

  // sell
  const posResult = await client.query(
    'SELECT quantity, avg_cost FROM paper_positions WHERE account_id = $1 AND symbol = $2 FOR UPDATE',
    [account.id, order.symbol]
  );
  const position = posResult.rows[0];
  if (!position || Number(position.quantity) < qty) {
    return { ok: false, reason: '持股不足' };
  }
  const tax = calcTax(amount);
  const proceeds = amount - fee - tax;
  const realizedPnl = Math.round((price - Number(position.avg_cost)) * qty) - fee - tax;

  const remaining = Number(position.quantity) - qty;
  if (remaining <= 0) {
    await client.query('DELETE FROM paper_positions WHERE account_id = $1 AND symbol = $2', [account.id, order.symbol]);
  } else {
    await client.query(
      'UPDATE paper_positions SET quantity = $3, updated_at = NOW() WHERE account_id = $1 AND symbol = $2',
      [account.id, order.symbol, remaining]
    );
  }
  await client.query(
    `UPDATE paper_accounts SET cash = cash + $2, realized_pnl = realized_pnl + $3,
       total_fee = total_fee + $4, total_tax = total_tax + $5, updated_at = NOW()
     WHERE id = $1`,
    [account.id, proceeds, realizedPnl, fee, tax]
  );
  await client.query(
    `INSERT INTO paper_trades (account_id, user_id, order_id, symbol, side, quantity, price, fee, tax, realized_pnl)
     VALUES ($1, $2, $3, $4, 'sell', $5, $6, $7, $8, $9)`,
    [account.id, order.user_id, order.id, order.symbol, qty, price, fee, tax, realizedPnl]
  );
  account.cash = Number(account.cash) + proceeds;
  return { ok: true };
}

function normalizedSmartConfig(value) {
  const config = value && typeof value === 'object' ? value : {};
  const takeProfitPct = finite(config.takeProfitPct);
  const stopLossPct = finite(config.stopLossPct);
  const trailPercent = finite(config.trailPercent);
  return {
    takeProfitPct: takeProfitPct > 0 && takeProfitPct <= 100 ? takeProfitPct : null,
    stopLossPct: stopLossPct > 0 && stopLossPct <= 100 ? stopLossPct : null,
    trailPercent: trailPercent > 0 && trailPercent <= 50 ? trailPercent : null,
  };
}

async function createSmartOrderForFill(client, order, price, creditLotId = null) {
  const isEntry = (order.trade_mode === 'short' && order.side === 'sell')
    || (order.trade_mode !== 'short' && order.side === 'buy');
  if (!isEntry) return null;
  const config = normalizedSmartConfig(order.smart_config);
  if (!config.takeProfitPct && !config.stopLossPct && !config.trailPercent) return null;
  const isShort = order.trade_mode === 'short';
  const takeProfitPrice = config.takeProfitPct
    ? price * (1 + (isShort ? -1 : 1) * config.takeProfitPct / 100)
    : null;
  const stopLossPrice = config.stopLossPct
    ? price * (1 + (isShort ? 1 : -1) * config.stopLossPct / 100)
    : null;
  const result = await client.query(
    `INSERT INTO paper_smart_orders
       (account_id, user_id, source_order_id, credit_lot_id, symbol, trade_mode, quantity,
        take_profit_price, stop_loss_price, trail_percent, reference_price)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      order.account_id,
      order.user_id,
      order.id,
      creditLotId,
      order.symbol,
      order.trade_mode || 'cash',
      order.quantity,
      takeProfitPrice,
      stopLossPrice,
      config.trailPercent,
      price,
    ]
  );
  return Number(result.rows[0]?.id) || null;
}

async function creditAvailableQuantity(client, accountId, symbol, mode) {
  const result = await client.query(
    `SELECT COALESCE(SUM(remaining_quantity), 0)::numeric AS quantity
     FROM paper_credit_lots
     WHERE account_id = $1 AND symbol = $2 AND mode = $3 AND status = 'open'`,
    [accountId, symbol, mode]
  );
  return Number(result.rows[0]?.quantity || 0);
}

async function creditUncommittedQuantity(client, accountId, symbol, mode) {
  const available = await creditAvailableQuantity(client, accountId, symbol, mode);
  const exitSide = mode === 'short' ? 'buy' : 'sell';
  const pendingResult = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)::numeric AS quantity
     FROM paper_orders
     WHERE account_id = $1 AND symbol = $2 AND trade_mode = $3
       AND side = $4 AND status = 'pending'`,
    [accountId, symbol, mode, exitSide]
  );
  return Math.max(0, available - Number(pendingResult.rows[0]?.quantity || 0));
}

async function closeCreditLots(client, account, order, price, priceDate) {
  const qty = Number(order.quantity);
  const mode = order.trade_mode;
  const lotsResult = await client.query(
    `SELECT * FROM paper_credit_lots
     WHERE account_id = $1 AND symbol = $2 AND mode = $3 AND status = 'open'
     ORDER BY opened_on ASC, id ASC FOR UPDATE`,
    [account.id, order.symbol, mode]
  );
  const available = lotsResult.rows.reduce((sum, lot) => sum + Number(lot.remaining_quantity), 0);
  if (available < qty) return { ok: false, reason: mode === 'short' ? '融券可回補股數不足' : '融資持股不足' };

  let remainingToClose = qty;
  let principalRepaid = 0;
  let collateralReleased = 0;
  let interest = 0;
  let entryValue = 0;
  for (const lot of lotsResult.rows) {
    if (remainingToClose <= 0) break;
    const lotQty = Number(lot.remaining_quantity);
    const closeQty = Math.min(lotQty, remainingToClose);
    const ratio = closeQty / lotQty;
    const principalPart = Math.round(Number(lot.principal) * ratio);
    const collateralPart = Math.round(Number(lot.collateral) * ratio);
    const interestPart = accruedInterest(
      mode === 'margin' ? principalPart : collateralPart,
      Number(lot.annual_rate),
      lot.opened_on,
      priceDate || new Date()
    );
    principalRepaid += principalPart;
    collateralReleased += collateralPart;
    interest += interestPart;
    entryValue += Number(lot.entry_price) * closeQty;
    const lotRemaining = lotQty - closeQty;
    await client.query(
      `UPDATE paper_credit_lots
       SET remaining_quantity = $2::numeric,
           principal = principal - $3::numeric,
           collateral = collateral - $4::numeric,
           status = CASE WHEN $2::numeric <= 0 THEN 'closed' ELSE status END,
           closed_at = CASE WHEN $2::numeric <= 0 THEN NOW() ELSE closed_at END,
           updated_at = NOW()
       WHERE id = $1`,
      [lot.id, lotRemaining, principalPart, collateralPart]
    );
    remainingToClose -= closeQty;
  }

  const amount = Math.round(price * qty);
  const fee = calcFee(amount);
  const tax = mode === 'margin' ? calcTax(amount) : 0;
  const realizedPnl = mode === 'margin'
    ? Math.round(amount - entryValue) - fee - tax - interest
    : Math.round(entryValue - amount) - fee - interest;
  const cashChange = mode === 'margin'
    ? amount - principalRepaid - interest - fee - tax
    : collateralReleased - amount - interest - fee;

  await client.query(
    `UPDATE paper_accounts
     SET cash = cash + $2, realized_pnl = realized_pnl + $3,
         total_fee = total_fee + $4, total_tax = total_tax + $5, updated_at = NOW()
     WHERE id = $1`,
    [account.id, cashChange, realizedPnl, fee, tax]
  );
  await client.query(
    `INSERT INTO paper_trades
       (account_id, user_id, order_id, symbol, side, quantity, price, fee, tax, realized_pnl, trade_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      account.id,
      order.user_id,
      order.id,
      order.symbol,
      mode === 'margin' ? 'sell' : 'buy',
      qty,
      price,
      fee,
      tax,
      realizedPnl,
      mode,
    ]
  );
  account.cash = Number(account.cash) + cashChange;
  return { ok: true, realizedPnl, interest };
}

async function applyCreditFill(client, account, order, price, priceDate) {
  const qty = Number(order.quantity);
  const amount = Math.round(price * qty);
  const fee = calcFee(amount);
  const mode = order.trade_mode;
  const isOpening = (mode === 'margin' && order.side === 'buy')
    || (mode === 'short' && order.side === 'sell');
  if (!isOpening) return closeCreditLots(client, account, order, price, priceDate);
  const reservedCash = Number(order.reserved_cash || 0);

  if (mode === 'margin') {
    const amounts = marginOpenAmounts(amount, fee);
    if (Number(account.cash) + reservedCash < amounts.cashRequired) return { ok: false, reason: '融資自備款不足' };
    const openedOn = priceDate || new Date();
    const lotResult = await client.query(
      `INSERT INTO paper_credit_lots
         (account_id, user_id, symbol, mode, initial_quantity, remaining_quantity,
          entry_price, principal, collateral, annual_rate, opened_on, due_on)
       VALUES ($1, $2, $3, 'margin', $4, $4, $5, $6, 0, $7, $8, $9)
       RETURNING id`,
      [
        account.id,
        order.user_id,
        order.symbol,
        qty,
        price,
        amounts.principal,
        CREDIT_RULES.marginAnnualRate,
        openedOn,
        dueDate(openedOn),
      ]
    );
    await client.query(
      `UPDATE paper_accounts SET cash = cash + $2 - $3, total_fee = total_fee + $4, updated_at = NOW()
       WHERE id = $1`,
      [account.id, reservedCash, amounts.cashRequired, fee]
    );
    await client.query(
      `INSERT INTO paper_trades (account_id, user_id, order_id, symbol, side, quantity, price, fee, tax)
       VALUES ($1, $2, $3, $4, 'buy', $5, $6, $7, 0)`,
      [account.id, order.user_id, order.id, order.symbol, qty, price, fee]
    );
    account.cash = Number(account.cash) + reservedCash - amounts.cashRequired;
    return { ok: true, lotId: Number(lotResult.rows[0].id) };
  }

  const tax = calcTax(amount);
  const amounts = shortOpenAmounts(amount, fee, tax);
  if (Number(account.cash) + reservedCash < amounts.cashRequired) return { ok: false, reason: '融券保證金不足' };
  const openedOn = priceDate || new Date();
  const lotResult = await client.query(
    `INSERT INTO paper_credit_lots
       (account_id, user_id, symbol, mode, initial_quantity, remaining_quantity,
        entry_price, principal, collateral, annual_rate, opened_on, due_on)
     VALUES ($1, $2, $3, 'short', $4, $4, $5, 0, $6, 0, $7, $8)
     RETURNING id`,
    [
      account.id,
      order.user_id,
      order.symbol,
      qty,
      price,
      amounts.collateral,
      openedOn,
      dueDate(openedOn),
    ]
  );
  await client.query(
    `UPDATE paper_accounts
     SET cash = cash + $2 - $3, total_fee = total_fee + $4, total_tax = total_tax + $5, updated_at = NOW()
     WHERE id = $1`,
    [account.id, reservedCash, amounts.cashRequired, fee + amounts.shortFee, tax]
  );
  await client.query(
    `INSERT INTO paper_trades
       (account_id, user_id, order_id, symbol, side, quantity, price, fee, tax, trade_mode)
     VALUES ($1, $2, $3, $4, 'sell', $5, $6, $7, $8, 'short')`,
    [account.id, order.user_id, order.id, order.symbol, qty, price, fee + amounts.shortFee, tax]
  );
  account.cash = Number(account.cash) + reservedCash - amounts.cashRequired;
  return { ok: true, lotId: Number(lotResult.rows[0].id) };
}

function limitOrderFillable(order, close) {
  const limitPrice = Number(order.limit_price);
  if (!Number.isFinite(limitPrice) || limitPrice <= 0) return false;
  if (order.order_type === 'limit') {
    return order.side === 'buy' ? close <= limitPrice : close >= limitPrice;
  }
  if (order.order_type === 'stop_loss') {
    return order.side === 'sell' && close <= limitPrice;
  }
  return false;
}

/** 以最新收盤價撮合帳戶內所有掛單。 */
async function settlePendingOrders(client, accountId) {
  const ordersResult = await client.query(
    `SELECT * FROM paper_orders WHERE account_id = $1 AND status = 'pending' ORDER BY created_at ASC FOR UPDATE`,
    [accountId]
  );
  const pending = ordersResult.rows;
  if (!pending.length) return 0;

  const symbols = [...new Set(pending.map((o) => o.symbol))];
  const closes = await getLatestCloses(client, symbols);

  const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1 FOR UPDATE', [accountId]);
  const account = accountResult.rows[0];
  if (!account) return 0;

  let filledCount = 0;
  for (const order of pending) {
    const quote = closes.get(order.symbol);
    if (!quote) continue;
    if (!limitOrderFillable(order, quote.price)) continue;

    const result = order.trade_mode && order.trade_mode !== 'cash'
      ? await applyCreditFill(client, account, order, quote.price, quote.date)
      : await applyFill(client, account, order, quote.price, quote.date);
    if (result.ok) {
      await createSmartOrderForFill(client, order, quote.price, result.lotId || null);
      await client.query(
        `UPDATE paper_orders SET status = 'filled', filled_price = $2,
           fee = $3, tax = $4, filled_at = NOW() WHERE id = $1`,
        [order.id, quote.price, calcFee(Math.round(quote.price * Number(order.quantity))),
          order.side === 'sell' ? calcTax(Math.round(quote.price * Number(order.quantity))) : 0]
      );
      filledCount += 1;
    } else if (result.reason === '現金不足' || result.reason === '持股不足') {
      const reservedCash = Number(order.reserved_cash || 0);
      if (reservedCash > 0) {
        await client.query(
          'UPDATE paper_accounts SET cash = cash + $2, updated_at = NOW() WHERE id = $1',
          [account.id, reservedCash]
        );
        account.cash = Number(account.cash) + reservedCash;
      }
      await client.query(
        `UPDATE paper_orders SET status = 'rejected', reject_reason = $2, cancelled_at = NOW() WHERE id = $1`,
        [order.id, result.reason]
      );
    }
  }
  return filledCount;
}

async function getCreditPortfolio(client, accountId) {
  const lotsResult = await client.query(
    `SELECT * FROM paper_credit_lots
     WHERE account_id = $1 AND status = 'open' AND remaining_quantity > 0
     ORDER BY opened_on ASC, id ASC`,
    [accountId]
  );
  const symbols = [...new Set(lotsResult.rows.map((lot) => String(lot.symbol)))];
  const closes = await getLatestCloses(client, symbols);
  const grouped = new Map();
  for (const lot of lotsResult.rows) {
    const key = `${lot.mode}:${lot.symbol}`;
    const current = grouped.get(key) || {
      symbol: String(lot.symbol),
      mode: lot.mode,
      quantity: 0,
      entryValue: 0,
      principal: 0,
      collateral: 0,
      accruedInterest: 0,
      openedOn: lot.opened_on,
      dueOn: lot.due_on,
    };
    const qty = Number(lot.remaining_quantity);
    current.quantity += qty;
    current.entryValue += Number(lot.entry_price) * qty;
    current.principal += Number(lot.principal);
    current.collateral += Number(lot.collateral);
    current.accruedInterest += accruedInterest(
      lot.mode === 'margin' ? Number(lot.principal) : Number(lot.collateral),
      Number(lot.annual_rate),
      lot.opened_on
    );
    if (String(lot.opened_on) < String(current.openedOn)) current.openedOn = lot.opened_on;
    if (String(lot.due_on) < String(current.dueOn)) current.dueOn = lot.due_on;
    grouped.set(key, current);
  }

  const positions = [];
  let marginMarketValue = 0;
  let marginDebt = 0;
  let shortCollateral = 0;
  let shortMarketValue = 0;
  let creditNetValue = 0;
  for (const position of grouped.values()) {
    const quote = closes.get(position.symbol) || null;
    const price = quote?.price ?? null;
    const avgCost = position.quantity > 0 ? position.entryValue / position.quantity : 0;
    const marketValue = price !== null ? Math.round(price * position.quantity) : null;
    let netValue = null;
    let unrealizedPnl = null;
    if (marketValue !== null && position.mode === 'margin') {
      marginMarketValue += marketValue;
      marginDebt += position.principal + position.accruedInterest;
      netValue = marketValue - position.principal - position.accruedInterest;
      unrealizedPnl = Math.round((price - avgCost) * position.quantity) - position.accruedInterest;
    } else if (marketValue !== null) {
      shortMarketValue += marketValue;
      shortCollateral += position.collateral;
      netValue = position.collateral - marketValue - position.accruedInterest;
      unrealizedPnl = Math.round((avgCost - price) * position.quantity) - position.accruedInterest;
    }
    if (netValue !== null) creditNetValue += netValue;
    positions.push({
      ...position,
      avgCost,
      price,
      priceDate: quote?.date || null,
      marketValue,
      netValue,
      unrealizedPnl,
      unrealizedPnlPct: avgCost > 0 && unrealizedPnl !== null
        ? (unrealizedPnl / (avgCost * position.quantity)) * 100
        : null,
    });
  }
  const maintenancePct = maintenanceRatio({
    marginMarketValue,
    marginDebt,
    shortCollateral,
    shortMarketValue,
  });
  return {
    positions,
    summary: {
      creditNetValue,
      marginMarketValue,
      marginDebt,
      shortCollateral,
      shortMarketValue,
      accruedInterest: positions.reduce((sum, p) => sum + p.accruedInterest, 0),
      maintenancePct,
      maintenanceStatus: maintenancePct === null
        ? 'none'
        : maintenancePct < CREDIT_RULES.forceLiquidationPct
          ? 'liquidation'
          : maintenancePct < CREDIT_RULES.maintenanceWarningPct ? 'warning' : 'healthy',
    },
  };
}

async function insertSystemOrder(client, account, {
  symbol,
  side,
  tradeMode,
  quantity,
  reason,
}) {
  const result = await client.query(
    `INSERT INTO paper_orders
       (account_id, user_id, symbol, side, order_type, quantity, status,
        trade_mode, system_generated, reject_reason)
     VALUES ($1, $2, $3, $4, 'market', $5, 'pending', $6, TRUE, $7)
     RETURNING *`,
    [account.id, account.user_id, symbol, side, quantity, tradeMode, reason]
  );
  return result.rows[0];
}

async function settleSmartOrders(client, accountId) {
  const smartResult = await client.query(
    `SELECT * FROM paper_smart_orders
     WHERE account_id = $1 AND status = 'active'
     ORDER BY created_at ASC FOR UPDATE`,
    [accountId]
  );
  if (!smartResult.rows.length) return 0;
  const symbols = [...new Set(smartResult.rows.map((row) => String(row.symbol)))];
  const closes = await getLatestCloses(client, symbols);
  const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1 FOR UPDATE', [accountId]);
  const account = accountResult.rows[0];
  if (!account) return 0;
  let triggeredCount = 0;

  for (const smart of smartResult.rows) {
    const quote = closes.get(String(smart.symbol));
    if (!quote) continue;
    const referencePrice = updateTrailingReference({
      mode: smart.trade_mode,
      referencePrice: smart.reference_price,
      close: quote.price,
    });
    await client.query(
      'UPDATE paper_smart_orders SET reference_price = $2 WHERE id = $1',
      [smart.id, referencePrice]
    );
    const trigger = smartOrderTrigger({
      mode: smart.trade_mode,
      close: quote.price,
      takeProfitPrice: smart.take_profit_price,
      stopLossPrice: smart.stop_loss_price,
      trailPercent: smart.trail_percent,
      referencePrice,
    });
    if (!trigger) continue;

    let available = Number(smart.quantity);
    if (smart.trade_mode === 'cash') {
      const positionResult = await client.query(
        'SELECT quantity FROM paper_positions WHERE account_id = $1 AND symbol = $2 FOR UPDATE',
        [accountId, smart.symbol]
      );
      const pendingSellResult = await client.query(
        `SELECT COALESCE(SUM(quantity), 0)::numeric AS quantity FROM paper_orders
         WHERE account_id = $1 AND symbol = $2 AND trade_mode = 'cash'
           AND side = 'sell' AND status = 'pending'`,
        [accountId, smart.symbol]
      );
      available = Math.min(
        available,
        Math.max(
          0,
          Number(positionResult.rows[0]?.quantity || 0)
            - Number(pendingSellResult.rows[0]?.quantity || 0)
        )
      );
    } else {
      available = Math.min(
        available,
        await creditUncommittedQuantity(client, accountId, smart.symbol, smart.trade_mode)
      );
    }
    if (!(available > 0)) {
      await client.query(
        `UPDATE paper_smart_orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1`,
        [smart.id]
      );
      continue;
    }

    const side = smart.trade_mode === 'short' ? 'buy' : 'sell';
    const order = await insertSystemOrder(client, account, {
      symbol: smart.symbol,
      side,
      tradeMode: smart.trade_mode,
      quantity: available,
      reason: `智慧單觸發：${trigger}`,
    });
    const fill = smart.trade_mode === 'cash'
      ? await applyFill(client, account, order, quote.price, quote.date)
      : await applyCreditFill(client, account, order, quote.price, quote.date);
    if (fill.ok) {
      const amount = Math.round(quote.price * available);
      await client.query(
        `UPDATE paper_orders SET status = 'filled', filled_price = $2, fee = $3,
           tax = $4, filled_at = NOW() WHERE id = $1`,
        [order.id, quote.price, calcFee(amount), side === 'sell' ? calcTax(amount) : 0]
      );
      await client.query(
        `UPDATE paper_smart_orders
         SET status = 'triggered', triggered_by = $2, triggered_at = NOW()
         WHERE id = $1`,
        [smart.id, trigger]
      );
      triggeredCount += 1;
    } else {
      await client.query(
        `UPDATE paper_orders SET status = 'rejected', reject_reason = $2, cancelled_at = NOW()
         WHERE id = $1`,
        [order.id, fill.reason]
      );
      await client.query(
        `UPDATE paper_smart_orders SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1`,
        [smart.id]
      );
    }
  }
  return triggeredCount;
}

async function enforceCreditRisk(client, accountId, { includePortfolio = false } = {}) {
  const portfolio = await getCreditPortfolio(client, accountId);
  const today = new Date().toISOString().slice(0, 10);
  const hasExpiredLot = portfolio.positions.some((position) => String(position.dueOn).slice(0, 10) <= today);
  const forceByRatio = portfolio.summary.maintenancePct !== null
    && portfolio.summary.maintenancePct < CREDIT_RULES.forceLiquidationPct;
  if (!hasExpiredLot && !forceByRatio) {
    return includePortfolio ? { liquidated: 0, portfolio } : 0;
  }

  const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1 FOR UPDATE', [accountId]);
  const account = accountResult.rows[0];
  let liquidated = 0;
  for (const position of portfolio.positions) {
    if (!position.price || !position.quantity) continue;
    const order = await insertSystemOrder(client, account, {
      symbol: position.symbol,
      side: position.mode === 'short' ? 'buy' : 'sell',
      tradeMode: position.mode,
      quantity: position.quantity,
      reason: forceByRatio ? '維持率低於 120%，系統強制平倉' : '信用交易已到期，系統強制平倉',
    });
    const fill = await applyCreditFill(client, account, order, position.price, position.priceDate);
    if (!fill.ok) continue;
    const amount = Math.round(position.price * position.quantity);
    await client.query(
      `UPDATE paper_orders SET status = 'filled', filled_price = $2, fee = $3,
         tax = $4, filled_at = NOW() WHERE id = $1`,
      [
        order.id,
        position.price,
        calcFee(amount),
        position.mode === 'margin' ? calcTax(amount) : 0,
      ]
    );
    liquidated += 1;
  }
  if (liquidated > 0) {
    await client.query(
      `UPDATE paper_smart_orders SET status = 'cancelled', cancelled_at = NOW()
       WHERE account_id = $1 AND status = 'active' AND trade_mode IN ('margin', 'short')`,
      [accountId]
    );
  }
  return includePortfolio ? { liquidated, portfolio: null } : liquidated;
}

async function updateAccountEquity(client, accountId) {
  const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1', [accountId]);
  const account = accountResult.rows[0];
  if (!account) return null;

  const positionsResult = await client.query(
    'SELECT symbol, quantity FROM paper_positions WHERE account_id = $1',
    [accountId]
  );
  const symbols = positionsResult.rows.map((row) => String(row.symbol));
  const closes = await getLatestCloses(client, symbols);
  const marketValue = positionsResult.rows.reduce((sum, row) => {
    const quote = closes.get(String(row.symbol));
    return quote ? sum + Math.round(quote.price * Number(row.quantity)) : sum;
  }, 0);
  const reservedResult = await client.query(
    `SELECT COALESCE(SUM(reserved_cash), 0)::numeric AS reserved_cash
     FROM paper_orders WHERE account_id = $1 AND status = 'pending'`,
    [accountId]
  );
  const reservedCash = Number(reservedResult.rows[0]?.reserved_cash || 0);
  const credit = await getCreditPortfolio(client, accountId);
  const equity = Number(account.cash) + reservedCash + marketValue + credit.summary.creditNetValue;

  await client.query(
    `INSERT INTO paper_equity_history (account_id, date, equity)
     VALUES ($1, CURRENT_DATE, $2)
     ON CONFLICT (account_id, date) DO UPDATE SET equity = $2`,
    [accountId, equity]
  );
  await client.query(
    'UPDATE paper_accounts SET last_equity = $2, updated_at = NOW() WHERE id = $1',
    [accountId, equity]
  );
  return equity;
}

function cronAuthorized(req) {
  const expected = String(process.env.CRON_SECRET || '');
  const actual = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!expected || actual.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

async function verifyAccountOwner(accountId, userId) {
  const result = await pool.query(
    'SELECT * FROM paper_accounts WHERE id = $1 AND user_id = $2',
    [accountId, userId]
  );
  return result.rows[0] || null;
}

function mapAccountRow(row) {
  return {
    id: Number(row.id),
    name: row.name || '',
    initialCash: Number(row.initial_cash),
    cash: Number(row.cash),
    realizedPnl: Number(row.realized_pnl || 0),
    totalFee: Number(row.total_fee || 0),
    totalTax: Number(row.total_tax || 0),
    lastEquity: row.last_equity !== null && row.last_equity !== undefined ? Number(row.last_equity) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resetAt: row.reset_at,
    competition: row.competition_entry_id ? {
      entryId: Number(row.competition_entry_id),
      seasonSlug: row.competition_season_slug,
      seasonTitle: row.competition_season_title,
      startsAt: row.competition_starts_at,
      endsAt: row.competition_ends_at,
      active: new Date(row.competition_ends_at).getTime() > Date.now(),
    } : null,
  };
}

function mapOrderRow(row) {
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    side: row.side,
    tradeMode: row.trade_mode || 'cash',
    orderType: row.order_type,
    quantity: Number(row.quantity),
    limitPrice: row.limit_price !== null ? Number(row.limit_price) : null,
    status: row.status,
    filledPrice: row.filled_price !== null ? Number(row.filled_price) : null,
    fee: row.fee !== null ? Number(row.fee) : null,
    tax: row.tax !== null ? Number(row.tax) : null,
    reservedCash: Number(row.reserved_cash || 0),
    smartConfig: row.smart_config || {},
    systemGenerated: Boolean(row.system_generated),
    rejectReason: row.reject_reason || '',
    createdAt: row.created_at,
    filledAt: row.filled_at,
  };
}

function mapTradeRow(row) {
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    side: row.side,
    tradeMode: row.trade_mode || 'cash',
    quantity: Number(row.quantity),
    price: Number(row.price),
    fee: Number(row.fee || 0),
    tax: Number(row.tax || 0),
    realizedPnl: row.realized_pnl !== null ? Number(row.realized_pnl) : null,
    tradedAt: row.traded_at,
  };
}

function mapSmartOrderRow(row) {
  return {
    id: Number(row.id),
    symbol: String(row.symbol),
    tradeMode: row.trade_mode,
    quantity: Number(row.quantity),
    takeProfitPrice: row.take_profit_price !== null ? Number(row.take_profit_price) : null,
    stopLossPrice: row.stop_loss_price !== null ? Number(row.stop_loss_price) : null,
    trailPercent: row.trail_percent !== null ? Number(row.trail_percent) : null,
    referencePrice: row.reference_price !== null ? Number(row.reference_price) : null,
    status: row.status,
    triggeredBy: row.triggered_by || '',
    createdAt: row.created_at,
    triggeredAt: row.triggered_at,
  };
}

export function taipeiMonthBounds(now = new Date()) {
  const shifted = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const startsAt = new Date(Date.UTC(year, month, 1) - 8 * 60 * 60 * 1000);
  const endsAt = new Date(Date.UTC(year, month + 1, 1) - 8 * 60 * 60 * 1000);
  return {
    slug: `${year}-${String(month + 1).padStart(2, '0')}`,
    title: `${year} 年 ${month + 1} 月模擬投資賽`,
    startsAt,
    endsAt,
  };
}

async function finalizeExpiredCompetitions(client) {
  await client.query(`
    WITH expired_accounts AS (
      SELECT e.account_id
      FROM paper_competition_entries e
      JOIN paper_competition_seasons s ON s.id = e.season_id
      WHERE s.ends_at <= NOW() AND e.finalized_at IS NULL
    ),
    cancelled AS (
      UPDATE paper_orders o
      SET status = 'cancelled', cancelled_at = NOW()
      FROM expired_accounts x
      WHERE o.account_id = x.account_id AND o.status = 'pending'
      RETURNING o.account_id, o.reserved_cash
    ),
    refunds AS (
      SELECT account_id, COALESCE(SUM(reserved_cash), 0)::numeric AS amount
      FROM cancelled GROUP BY account_id
    )
    UPDATE paper_accounts a
    SET cash = a.cash + r.amount, updated_at = NOW()
    FROM refunds r
    WHERE a.id = r.account_id
  `);
  await client.query(`
    UPDATE paper_smart_orders so
    SET status = 'cancelled', cancelled_at = NOW()
    FROM paper_competition_entries e
    JOIN paper_competition_seasons s ON s.id = e.season_id
    WHERE so.account_id = e.account_id
      AND so.status = 'active'
      AND s.ends_at <= NOW()
      AND e.finalized_at IS NULL
  `);
  await client.query(`
    UPDATE paper_competition_entries e
    SET final_equity = COALESCE(a.last_equity, a.initial_cash),
        finalized_at = NOW()
    FROM paper_competition_seasons s, paper_accounts a
    WHERE e.season_id = s.id
      AND e.account_id = a.id
      AND s.ends_at <= NOW()
      AND e.finalized_at IS NULL
  `);
}

async function ensureCurrentCompetition(client = pool) {
  await finalizeExpiredCompetitions(client);
  const bounds = taipeiMonthBounds();
  const result = await client.query(
    `INSERT INTO paper_competition_seasons
       (slug, title, starts_at, ends_at, initial_cash, minimum_trades)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (slug) DO UPDATE SET title = EXCLUDED.title
     RETURNING *`,
    [
      bounds.slug,
      bounds.title,
      bounds.startsAt,
      bounds.endsAt,
      COMPETITION_INITIAL_CASH,
      COMPETITION_MIN_TRADES,
    ]
  );
  return result.rows[0];
}

async function getCompetitionForAccount(client, accountId) {
  const result = await client.query(
    `SELECT e.id AS entry_id, e.final_equity, e.finalized_at,
            s.id AS season_id, s.slug, s.title, s.starts_at, s.ends_at,
            s.initial_cash, s.minimum_trades
     FROM paper_competition_entries e
     JOIN paper_competition_seasons s ON s.id = e.season_id
     WHERE e.account_id = $1 LIMIT 1`,
    [accountId]
  );
  return result.rows[0] || null;
}

export function maxDrawdownFromHistory(history) {
  let peak = null;
  let maxDrawdownPct = 0;
  for (const point of history || []) {
    const equity = Number(point.equity);
    if (!Number.isFinite(equity)) continue;
    peak = peak === null ? equity : Math.max(peak, equity);
    if (peak > 0) maxDrawdownPct = Math.min(maxDrawdownPct, ((equity - peak) / peak) * 100);
  }
  return maxDrawdownPct;
}

async function getCompetitionLeaderboard(client, season) {
  const result = await client.query(
    `SELECT e.id AS entry_id, e.account_id, e.display_name, e.joined_at,
            a.name AS account_name, a.initial_cash,
            COALESCE(e.final_equity, a.last_equity, a.initial_cash)::numeric AS equity,
            COUNT(t.id)::int AS trade_count
     FROM paper_competition_entries e
     JOIN paper_accounts a ON a.id = e.account_id
     LEFT JOIN paper_trades t ON t.account_id = e.account_id
     WHERE e.season_id = $1
     GROUP BY e.id, a.id
     ORDER BY
       (COALESCE(e.final_equity, a.last_equity, a.initial_cash) - a.initial_cash)
         / NULLIF(a.initial_cash, 0) DESC,
       e.joined_at ASC`,
    [season.id]
  );
  const accountIds = result.rows.map((row) => Number(row.account_id));
  const historyResult = accountIds.length
    ? await client.query(
        `SELECT account_id, to_char(date, 'YYYY-MM-DD') AS date, equity::numeric
         FROM paper_equity_history
         WHERE account_id = ANY($1::bigint[])
         ORDER BY account_id, date ASC`,
        [accountIds]
      )
    : { rows: [] };
  const histories = new Map();
  for (const point of historyResult.rows) {
    const accountId = Number(point.account_id);
    const list = histories.get(accountId) || [];
    list.push({ date: point.date, equity: Number(point.equity) });
    histories.set(accountId, list);
  }
  let qualifiedRank = 0;
  const entries = result.rows.map((row) => {
    const tradeCount = Number(row.trade_count || 0);
    const qualified = tradeCount >= Number(season.minimum_trades);
    if (qualified) qualifiedRank += 1;
    const initialCash = Number(row.initial_cash);
    const equity = Number(row.equity);
    return {
      entryId: Number(row.entry_id),
      accountId: Number(row.account_id),
      rank: qualified ? qualifiedRank : null,
      qualified,
      displayName: String(row.display_name || '匿名參賽者').slice(0, 24),
      accountName: row.account_name || '競賽帳戶',
      returnPct: initialCash > 0 ? ((equity - initialCash) / initialCash) * 100 : 0,
      equity,
      maxDrawdownPct: maxDrawdownFromHistory(histories.get(Number(row.account_id)) || []),
      tradeCount,
      joinedAt: row.joined_at,
    };
  });
  return entries.sort((a, b) => {
    if (a.qualified !== b.qualified) return a.qualified ? -1 : 1;
    if (b.returnPct !== a.returnPct) return b.returnPct - a.returnPct;
    return new Date(a.joinedAt).getTime() - new Date(b.joinedAt).getTime();
  });
}

function mapSeason(row) {
  return {
    id: Number(row.id),
    slug: row.slug,
    title: row.title,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    initialCash: Number(row.initial_cash),
    minimumTrades: Number(row.minimum_trades),
    active: new Date(row.starts_at).getTime() <= Date.now()
      && new Date(row.ends_at).getTime() > Date.now(),
  };
}

// ---- 每月模擬競賽 ----

router.get('/competition/current', async (req, res) => {
  try {
    await ensureTables();
    const season = await ensureCurrentCompetition(pool);
    const countResult = await pool.query(
      'SELECT COUNT(*)::int AS count FROM paper_competition_entries WHERE season_id = $1',
      [season.id]
    );
    return res.json({
      success: true,
      data: {
        season: mapSeason(season),
        participantCount: Number(countResult.rows[0]?.count || 0),
      },
    });
  } catch (err) {
    console.error('[paper-trading] current competition error:', err);
    return res.status(500).json({ success: false, message: '取得本月競賽失敗' });
  }
});

router.get('/competition/current/me', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const season = await ensureCurrentCompetition(pool);
    const entryResult = await pool.query(
      `SELECT e.*, a.name AS account_name
       FROM paper_competition_entries e
       JOIN paper_accounts a ON a.id = e.account_id
       WHERE e.season_id = $1 AND e.user_id = $2 LIMIT 1`,
      [season.id, req.user.id]
    );
    const entry = entryResult.rows[0];
    if (!entry) return res.json({ success: true, data: null });
    const leaderboard = await getCompetitionLeaderboard(pool, season);
    return res.json({
      success: true,
      data: leaderboard.find((row) => row.entryId === Number(entry.id)) || {
        entryId: Number(entry.id),
        accountId: Number(entry.account_id),
        displayName: entry.display_name,
        accountName: entry.account_name,
        qualified: false,
        rank: null,
        tradeCount: 0,
      },
    });
  } catch (err) {
    console.error('[paper-trading] competition entry error:', err);
    return res.status(500).json({ success: false, message: '取得參賽資料失敗' });
  }
});

router.post('/competition/current/join', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTables();
    const season = await ensureCurrentCompetition(pool);
    const displayName = trimText(
      req.body?.displayName || req.user.full_name || req.user.username || '匿名參賽者',
      24
    ) || '匿名參賽者';
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT e.*, a.name AS account_name
       FROM paper_competition_entries e
       JOIN paper_accounts a ON a.id = e.account_id
       WHERE e.season_id = $1 AND e.user_id = $2
       FOR UPDATE`,
      [season.id, req.user.id]
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return res.json({
        success: true,
        message: '你已加入本月競賽',
        data: {
          entryId: Number(existing.rows[0].id),
          accountId: Number(existing.rows[0].account_id),
          displayName: existing.rows[0].display_name,
        },
      });
    }
    const accountResult = await client.query(
      `INSERT INTO paper_accounts (user_id, name, initial_cash, cash, last_equity)
       VALUES ($1, $2, $3, $3, $3) RETURNING *`,
      [req.user.id, `${season.title}｜競賽帳戶`, Number(season.initial_cash)]
    );
    const account = accountResult.rows[0];
    const entryResult = await client.query(
      `INSERT INTO paper_competition_entries
         (season_id, user_id, account_id, display_name)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [season.id, req.user.id, account.id, displayName]
    );
    await client.query('COMMIT');
    return res.status(201).json({
      success: true,
      message: '競賽帳戶已建立，祝你交易順利',
      data: {
        entryId: Number(entryResult.rows[0].id),
        accountId: Number(account.id),
        displayName,
      },
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    if (err?.code === '23505') {
      return res.status(409).json({ success: false, message: '你已加入本月競賽' });
    }
    console.error('[paper-trading] join competition error:', err);
    return res.status(500).json({ success: false, message: '加入競賽失敗，請稍後再試' });
  } finally {
    client.release();
  }
});

router.get('/competition/:slug/leaderboard', async (req, res) => {
  try {
    await ensureTables();
    await finalizeExpiredCompetitions(pool);
    const seasonResult = await pool.query(
      'SELECT * FROM paper_competition_seasons WHERE slug = $1 LIMIT 1',
      [trimText(req.params.slug, 20)]
    );
    const season = seasonResult.rows[0];
    if (!season) return res.status(404).json({ success: false, message: '找不到此競賽' });
    const leaderboard = await getCompetitionLeaderboard(pool, season);
    return res.json({
      success: true,
      data: leaderboard,
      season: mapSeason(season),
      participantCount: leaderboard.length,
    });
  } catch (err) {
    console.error('[paper-trading] competition leaderboard error:', err);
    return res.status(500).json({ success: false, message: '取得競賽排行榜失敗' });
  }
});

async function buildPublicPerformance(client, shareRow) {
  const [performanceResult, historyResult] = await Promise.all([
    client.query(
      `SELECT COUNT(*)::int AS total_trades,
              COUNT(*) FILTER (WHERE side = 'sell')::int AS closed_trades,
              COUNT(*) FILTER (WHERE side = 'sell' AND realized_pnl > 0)::int AS winning_trades
       FROM paper_trades WHERE account_id = $1`,
      [shareRow.account_id]
    ),
    client.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, equity::numeric
       FROM paper_equity_history
       WHERE account_id = $1 ORDER BY date ASC LIMIT 365`,
      [shareRow.account_id]
    ),
  ]);
  const performance = performanceResult.rows[0] || {};
  const history = historyResult.rows.map((point) => ({
    date: point.date,
    equity: Number(point.equity),
  }));
  const initialCash = Number(shareRow.initial_cash);
  const equity = Number(shareRow.final_equity ?? shareRow.last_equity ?? shareRow.initial_cash);
  let competition = null;
  if (shareRow.season_id) {
    const leaderboard = await getCompetitionLeaderboard(client, {
      id: shareRow.season_id,
      minimum_trades: shareRow.minimum_trades,
    });
    const ranking = leaderboard.find((row) => row.accountId === Number(shareRow.account_id));
    competition = {
      slug: shareRow.season_slug,
      title: shareRow.season_title,
      startsAt: shareRow.starts_at,
      endsAt: shareRow.ends_at,
      rank: ranking?.rank ?? null,
      qualified: ranking?.qualified ?? false,
    };
  }
  return {
    slug: shareRow.slug,
    displayName: String(shareRow.display_name || '匿名投資人').slice(0, 24),
    accountName: shareRow.account_name || '模擬帳戶',
    equity,
    initialCash,
    returnPct: initialCash > 0 ? ((equity - initialCash) / initialCash) * 100 : 0,
    totalPnl: equity - initialCash,
    maxDrawdownPct: maxDrawdownFromHistory(history),
    winRatePct: Number(performance.closed_trades) > 0
      ? (Number(performance.winning_trades) / Number(performance.closed_trades)) * 100
      : null,
    tradeCount: Number(performance.total_trades || 0),
    equityHistory: history,
    competition,
    sharedAt: shareRow.updated_at,
  };
}

router.post('/accounts/:id/share', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    const displayName = trimText(
      req.body?.displayName || req.user.full_name || req.user.username || '匿名投資人',
      24
    ) || '匿名投資人';
    const existing = await pool.query(
      `SELECT * FROM paper_share_links
       WHERE account_id = $1 AND user_id = $2 AND revoked_at IS NULL
       LIMIT 1`,
      [accountId, req.user.id]
    );
    let share;
    if (existing.rows[0]) {
      const updated = await pool.query(
        `UPDATE paper_share_links
         SET display_name = $2, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [existing.rows[0].id, displayName]
      );
      share = updated.rows[0];
    } else {
      const created = await pool.query(
        `INSERT INTO paper_share_links (slug, account_id, user_id, display_name)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [randomBytes(18).toString('base64url'), accountId, req.user.id, displayName]
      );
      share = created.rows[0];
    }
    return res.status(existing.rows[0] ? 200 : 201).json({
      success: true,
      message: '公開績效連結已建立',
      data: {
        slug: share.slug,
        displayName: share.display_name,
        url: `https://paper.quantgems.com/share/${share.slug}`,
      },
    });
  } catch (err) {
    console.error('[paper-trading] create share error:', err);
    return res.status(500).json({ success: false, message: '建立分享連結失敗' });
  }
});

router.delete('/accounts/:id/share', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    await pool.query(
      `UPDATE paper_share_links
       SET revoked_at = NOW(), updated_at = NOW()
       WHERE account_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [accountId, req.user.id]
    );
    return res.json({ success: true, message: '公開績效連結已撤銷' });
  } catch (err) {
    console.error('[paper-trading] revoke share error:', err);
    return res.status(500).json({ success: false, message: '撤銷分享連結失敗' });
  }
});

router.get('/shares/:slug', async (req, res) => {
  try {
    await ensureTables();
    const shareResult = await pool.query(
      `SELECT l.slug, l.display_name, l.updated_at, l.account_id,
              a.name AS account_name, a.initial_cash, a.last_equity,
              e.final_equity, s.id AS season_id, s.slug AS season_slug,
              s.title AS season_title, s.starts_at, s.ends_at, s.minimum_trades
       FROM paper_share_links l
       JOIN paper_accounts a ON a.id = l.account_id
       LEFT JOIN paper_competition_entries e ON e.account_id = a.id
       LEFT JOIN paper_competition_seasons s ON s.id = e.season_id
       WHERE l.slug = $1 AND l.revoked_at IS NULL
       LIMIT 1`,
      [trimText(req.params.slug, 64)]
    );
    const share = shareResult.rows[0];
    if (!share) return res.status(404).json({ success: false, message: '此績效連結不存在或已撤銷' });
    return res.json({
      success: true,
      data: await buildPublicPerformance(pool, share),
    });
  } catch (err) {
    console.error('[paper-trading] public share error:', err);
    return res.status(500).json({ success: false, message: '取得公開績效失敗' });
  }
});

// ---- 帳戶 ----

router.get('/accounts', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const result = await pool.query(
      `SELECT a.*,
              e.id AS competition_entry_id,
              s.slug AS competition_season_slug,
              s.title AS competition_season_title,
              s.starts_at AS competition_starts_at,
              s.ends_at AS competition_ends_at
       FROM paper_accounts a
       LEFT JOIN paper_competition_entries e ON e.account_id = a.id
       LEFT JOIN paper_competition_seasons s ON s.id = e.season_id
       WHERE a.user_id = $1
         AND (e.id IS NULL OR s.ends_at > NOW())
       ORDER BY e.id NULLS FIRST, a.created_at ASC`,
      [req.user.id]
    );
    return res.json({ success: true, data: result.rows.map(mapAccountRow) });
  } catch (err) {
    console.error('[paper-trading] list accounts error:', err);
    return res.status(500).json({ success: false, message: '取得模擬帳戶失敗' });
  }
});

router.post('/accounts', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS count
       FROM paper_accounts a
       WHERE a.user_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM paper_competition_entries e WHERE e.account_id = a.id
         )`,
      [req.user.id]
    );
    if (Number(countResult.rows[0]?.count || 0) >= MAX_ACCOUNTS_PER_USER) {
      return res.status(400).json({ success: false, message: `最多可建立 ${MAX_ACCOUNTS_PER_USER} 個模擬帳戶` });
    }
    const name = trimText(req.body?.name, 60) || '模擬帳戶';
    const initialCashRaw = finite(req.body?.initialCash);
    const initialCash = initialCashRaw !== null
      ? Math.min(MAX_INITIAL_CASH, Math.max(MIN_INITIAL_CASH, Math.round(initialCashRaw)))
      : DEFAULT_INITIAL_CASH;
    const result = await pool.query(
      `INSERT INTO paper_accounts (user_id, name, initial_cash, cash, last_equity)
       VALUES ($1, $2, $3, $3, $3) RETURNING *`,
      [req.user.id, name, initialCash]
    );
    return res.status(201).json({ success: true, data: mapAccountRow(result.rows[0]) });
  } catch (err) {
    console.error('[paper-trading] create account error:', err);
    return res.status(500).json({ success: false, message: '建立模擬帳戶失敗' });
  }
});

router.post('/accounts/:id/reset', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    if (await getCompetitionForAccount(client, accountId)) {
      return res.status(400).json({ success: false, message: '競賽帳戶不可重置' });
    }

    await client.query('BEGIN');
    await client.query('DELETE FROM paper_positions WHERE account_id = $1', [accountId]);
    await client.query('DELETE FROM paper_smart_orders WHERE account_id = $1', [accountId]);
    await client.query('DELETE FROM paper_credit_lots WHERE account_id = $1', [accountId]);
    await client.query('DELETE FROM paper_orders WHERE account_id = $1', [accountId]);
    await client.query('DELETE FROM paper_trades WHERE account_id = $1', [accountId]);
    await client.query('DELETE FROM paper_equity_history WHERE account_id = $1', [accountId]);
    const result = await client.query(
      `UPDATE paper_accounts SET cash = initial_cash, realized_pnl = 0, total_fee = 0, total_tax = 0,
         last_equity = initial_cash, reset_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [accountId]
    );
    await client.query('COMMIT');
    return res.json({ success: true, message: '帳戶已重置', data: mapAccountRow(result.rows[0]) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('[paper-trading] reset account error:', err);
    return res.status(500).json({ success: false, message: '重置帳戶失敗' });
  } finally {
    client.release();
  }
});

router.delete('/accounts/:id', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    if (await getCompetitionForAccount(pool, accountId)) {
      return res.status(400).json({ success: false, message: '競賽帳戶不可刪除' });
    }
    await pool.query('DELETE FROM paper_accounts WHERE id = $1', [accountId]);
    return res.json({ success: true, message: '帳戶已刪除' });
  } catch (err) {
    console.error('[paper-trading] delete account error:', err);
    return res.status(500).json({ success: false, message: '刪除帳戶失敗' });
  }
});

// ---- 帳戶詳情（含撮合、持倉市值、資產曲線快照）----

router.get('/accounts/:id', requireAuth, async (req, res) => {
  const detailStartedAt = Date.now();
  let stageStartedAt = detailStartedAt;
  const timings = [];
  const markTiming = (name) => {
    const now = Date.now();
    timings.push(`${name};dur=${now - stageStartedAt}`);
    stageStartedAt = now;
  };
  const client = await pool.connect();
  try {
    await ensureTables();
    markTiming('schema');
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const ownedResult = await client.query(
      'SELECT 1 FROM paper_accounts WHERE id = $1 AND user_id = $2 LIMIT 1',
      [accountId, req.user.id]
    );
    const owned = ownedResult.rows[0];
    if (!owned) return res.status(404).json({ success: false, message: '找不到帳戶' });
    const accountCompetition = await getCompetitionForAccount(client, accountId);
    const competitionEnded = accountCompetition
      && new Date(accountCompetition.ends_at).getTime() <= Date.now();
    if (competitionEnded) await finalizeExpiredCompetitions(client);
    markTiming('owner');

    await client.query('BEGIN');
    const activityResult = await client.query(
      `SELECT
         EXISTS(
           SELECT 1 FROM paper_orders
           WHERE account_id = $1 AND status = 'pending'
         ) AS has_pending,
         EXISTS(
           SELECT 1 FROM paper_smart_orders
           WHERE account_id = $1 AND status = 'active'
         ) AS has_smart,
         EXISTS(
           SELECT 1 FROM paper_credit_lots
           WHERE account_id = $1 AND status = 'open' AND remaining_quantity > 0
         ) AS has_credit`,
      [accountId]
    );
    const activity = activityResult.rows[0] || {};
    if (!competitionEnded && activity.has_pending) await settlePendingOrders(client, accountId);
    if (!competitionEnded && activity.has_smart) await settleSmartOrders(client, accountId);
    const creditRisk = !competitionEnded && activity.has_credit
      ? await enforceCreditRisk(client, accountId, { includePortfolio: true })
      : { liquidated: 0, portfolio: null };
    markTiming('settle');

    const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1', [accountId]);
    const account = accountResult.rows[0];

    const positionsResult = await client.query(
      'SELECT * FROM paper_positions WHERE account_id = $1 ORDER BY symbol ASC',
      [accountId]
    );
    const symbols = positionsResult.rows.map((row) => String(row.symbol));
    const closes = await getLatestCloses(client, symbols);

    let marketValue = 0;
    const positions = [];
    for (const row of positionsResult.rows) {
      const qty = Number(row.quantity);
      const avgCost = Number(row.avg_cost);
      const quote = closes.get(String(row.symbol)) || null;
      const price = quote ? quote.price : null;
      const value = price !== null ? Math.round(price * qty) : null;
      if (value !== null) marketValue += value;
      positions.push({
        symbol: String(row.symbol),
        name: '',
        quantity: qty,
        avgCost,
        openedAt: row.opened_at,
        price,
        priceDate: quote?.date || null,
        marketValue: value,
        unrealizedPnl: price !== null ? Math.round((price - avgCost) * qty) : null,
        unrealizedPnlPct: price !== null && avgCost > 0 ? ((price - avgCost) / avgCost) * 100 : null,
      });
    }

    const cash = Number(account.cash);
    const reservedResult = await client.query(
      `SELECT COALESCE(SUM(reserved_cash), 0)::numeric AS reserved_cash
       FROM paper_orders WHERE account_id = $1 AND status = 'pending'`,
      [accountId]
    );
    const reservedCash = Number(reservedResult.rows[0]?.reserved_cash || 0);
    const creditPortfolio = creditRisk.portfolio || await getCreditPortfolio(client, accountId);
    const symbolNames = await getSymbolNames(client, [
      ...positions.map((position) => position.symbol),
      ...creditPortfolio.positions.map((position) => position.symbol),
    ]);
    for (const position of positions) {
      position.name = symbolNames.get(position.symbol) || '';
    }
    for (const position of creditPortfolio.positions) {
      position.name = symbolNames.get(position.symbol) || '';
    }
    markTiming('portfolio');
    const equity = cash + reservedCash + marketValue + creditPortfolio.summary.creditNetValue;
    const initialCash = Number(account.initial_cash);
    const returnPct = initialCash > 0 ? ((equity - initialCash) / initialCash) * 100 : null;

    await client.query(
      `INSERT INTO paper_equity_history (account_id, date, equity)
       SELECT $1, CURRENT_DATE, $2
       WHERE $2::numeric IS DISTINCT FROM $3::numeric
          OR NOT EXISTS (
            SELECT 1 FROM paper_equity_history
            WHERE account_id = $1 AND date = CURRENT_DATE
          )
       ON CONFLICT (account_id, date) DO UPDATE SET equity = EXCLUDED.equity`,
      [accountId, equity, account.last_equity]
    );
    if (Number(account.last_equity) !== equity) {
      await client.query('UPDATE paper_accounts SET last_equity = $2 WHERE id = $1', [accountId, equity]);
    }

    const equityHistoryResult = await client.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, equity::numeric FROM paper_equity_history
       WHERE account_id = $1 ORDER BY date ASC LIMIT 365`,
      [accountId]
    );
    const equityHistory = equityHistoryResult.rows.map((row) => ({
      date: row.date,
      equity: Number(row.equity),
    }));
    const previousEquity = equityHistory.length > 1
      ? equityHistory[equityHistory.length - 2].equity
      : null;
    const dailyPnl = previousEquity !== null ? equity - previousEquity : null;
    const dailyPnlPct = previousEquity > 0 ? (dailyPnl / previousEquity) * 100 : null;
    let peak = null;
    let maxDrawdownPct = 0;
    for (const point of equityHistory) {
      peak = peak === null ? point.equity : Math.max(peak, point.equity);
      if (peak > 0) {
        maxDrawdownPct = Math.min(maxDrawdownPct, ((point.equity - peak) / peak) * 100);
      }
    }
    const performanceResult = await client.query(
      `SELECT COUNT(*) FILTER (WHERE side = 'sell')::int AS closed_trades,
              COUNT(*) FILTER (WHERE side = 'sell' AND realized_pnl > 0)::int AS winning_trades,
              COUNT(*)::int AS total_trades
       FROM paper_trades WHERE account_id = $1`,
      [accountId]
    );
    const performance = performanceResult.rows[0] || {};
    const closedTrades = Number(performance.closed_trades || 0);
    const winningTrades = Number(performance.winning_trades || 0);
    const [ordersResult, tradesResult, smartOrdersResult] = await Promise.all([
      client.query(
        'SELECT * FROM paper_orders WHERE account_id = $1 ORDER BY created_at DESC LIMIT 200',
        [accountId]
      ),
      client.query(
        'SELECT * FROM paper_trades WHERE account_id = $1 ORDER BY traded_at DESC LIMIT 300',
        [accountId]
      ),
      client.query(
        `SELECT * FROM paper_smart_orders
         WHERE account_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [accountId]
      ),
    ]);
    markTiming('history');

    await client.query('COMMIT');
    markTiming('commit');
    const existingTiming = res.getHeader('Server-Timing');
    res.setHeader(
      'Server-Timing',
      [existingTiming, ...timings, `detail;dur=${Date.now() - detailStartedAt}`].filter(Boolean).join(', ')
    );

    return res.json({
      success: true,
      data: {
        account: mapAccountRow(account),
        summary: {
          equity,
          cash,
          reservedCash,
          marketValue,
          unrealizedPnl: positions.reduce((sum, p) => sum + (p.unrealizedPnl ?? 0), 0),
          realizedPnl: Number(account.realized_pnl || 0),
          totalFee: Number(account.total_fee || 0),
          totalTax: Number(account.total_tax || 0),
          returnPct,
          dailyPnl,
          dailyPnlPct,
          maxDrawdownPct,
          winRatePct: closedTrades > 0 ? (winningTrades / closedTrades) * 100 : null,
          winningTrades,
          closedTrades,
          totalTrades: Number(performance.total_trades || 0),
          ...creditPortfolio.summary,
        },
        positions,
        creditPositions: creditPortfolio.positions,
        creditRules: CREDIT_RULES,
        equityHistory,
        orders: ordersResult.rows.map(mapOrderRow),
        trades: tradesResult.rows.map(mapTradeRow),
        smartOrders: smartOrdersResult.rows.map(mapSmartOrderRow),
      },
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('[paper-trading] account detail error:', err);
    return res.status(500).json({ success: false, message: '取得帳戶詳情失敗' });
  } finally {
    client.release();
  }
});

// ---- 下單 ----

router.post('/accounts/:id/orders', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const owned = await verifyAccountOwner(accountId, req.user.id);
    if (!owned) return res.status(404).json({ success: false, message: '找不到帳戶' });
    const competition = await getCompetitionForAccount(client, accountId);
    if (competition && new Date(competition.ends_at).getTime() <= Date.now()) {
      return res.status(400).json({ success: false, message: '本月競賽已結束，此帳戶僅供查看' });
    }

    const symbol = normalizeSymbol(req.body?.symbol);
    const side = trimText(req.body?.side, 10).toLowerCase();
    const orderType = trimText(req.body?.orderType, 20).toLowerCase() || 'market';
    const tradeMode = trimText(req.body?.tradeMode, 20).toLowerCase() || 'cash';
    const smartConfig = normalizedSmartConfig(req.body?.smartConfig);
    const quantity = finite(req.body?.quantity);
    const limitPrice = finite(req.body?.limitPrice);

    if (!/^[0-9A-Z]{2,12}$/.test(symbol)) {
      return res.status(400).json({ success: false, message: '請輸入有效的股票代號' });
    }
    if (!VALID_SIDES.has(side)) {
      return res.status(400).json({ success: false, message: '交易方向錯誤' });
    }
    if (!VALID_ORDER_TYPES.has(orderType)) {
      return res.status(400).json({ success: false, message: '委託類型錯誤' });
    }
    if (!VALID_TRADE_MODES.has(tradeMode)) {
      return res.status(400).json({ success: false, message: '交易模式錯誤' });
    }
    if (quantity === null || quantity <= 0 || !Number.isInteger(quantity) || quantity % 1000 !== 0) {
      return res.status(400).json({ success: false, message: '台股整股交易需以 1,000 股為單位' });
    }
    if (orderType !== 'market' && (limitPrice === null || limitPrice <= 0)) {
      return res.status(400).json({ success: false, message: '請輸入有效的委託價格' });
    }
    if (orderType === 'stop_loss' && side !== 'sell') {
      return res.status(400).json({ success: false, message: '停損單僅支援賣出' });
    }

    await client.query('BEGIN');
    const accountResult = await client.query('SELECT * FROM paper_accounts WHERE id = $1 FOR UPDATE', [accountId]);
    const account = accountResult.rows[0];
    let reservedCash = 0;

    const isCreditOpening = (tradeMode === 'margin' && side === 'buy')
      || (tradeMode === 'short' && side === 'sell');
    const isCashOpening = tradeMode === 'cash' && side === 'buy';
    if (orderType !== 'market' && (isCashOpening || isCreditOpening)) {
      const amount = Math.round(limitPrice * quantity);
      const fee = calcFee(amount);
      if (tradeMode === 'margin') {
        reservedCash = marginOpenAmounts(amount, fee).cashRequired;
      } else if (tradeMode === 'short') {
        reservedCash = shortOpenAmounts(amount, fee, calcTax(amount)).cashRequired;
      } else {
        reservedCash = amount + fee;
      }
      if (Number(account.cash) < reservedCash) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: '可用現金不足，無法保留此筆委託所需款項' });
      }
      await client.query(
        'UPDATE paper_accounts SET cash = cash - $2, updated_at = NOW() WHERE id = $1',
        [accountId, reservedCash]
      );
      account.cash = Number(account.cash) - reservedCash;
    }

    if (tradeMode === 'cash' && side === 'sell') {
      const availableResult = await client.query(
        `SELECT COALESCE(p.quantity, 0)::numeric
                - COALESCE((
                    SELECT SUM(o.quantity) FROM paper_orders o
                    WHERE o.account_id = $1 AND o.symbol = $2
                      AND o.side = 'sell' AND o.status = 'pending'
                  ), 0)::numeric AS available_quantity
         FROM (SELECT 1) seed
         LEFT JOIN paper_positions p ON p.account_id = $1 AND p.symbol = $2`,
        [accountId, symbol]
      );
      const availableQuantity = Number(availableResult.rows[0]?.available_quantity || 0);
      if (availableQuantity < quantity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: '可賣股數不足（等待中的賣單已先占用持股）' });
      }
    }
    if (tradeMode === 'margin' && side === 'sell') {
      const available = await creditUncommittedQuantity(client, accountId, symbol, 'margin');
      if (available < quantity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: '融資持股不足' });
      }
    }
    if (tradeMode === 'short' && side === 'buy') {
      const available = await creditUncommittedQuantity(client, accountId, symbol, 'short');
      if (available < quantity) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: '融券可回補股數不足' });
      }
    }

    const orderResult = await client.query(
      `INSERT INTO paper_orders
         (account_id, user_id, symbol, side, order_type, quantity, limit_price, reserved_cash,
          trade_mode, smart_config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        accountId,
        req.user.id,
        symbol,
        side,
        orderType,
        quantity,
        orderType === 'market' ? null : limitPrice,
        reservedCash,
        tradeMode,
        smartConfig,
      ]
    );
    const order = orderResult.rows[0];

    if (orderType === 'market') {
      const closes = await getLatestCloses(client, [symbol]);
      const quote = closes.get(symbol);
      if (!quote) {
        await client.query(
          `UPDATE paper_orders SET status = 'rejected', reject_reason = '查無報價', cancelled_at = NOW() WHERE id = $1`,
          [order.id]
        );
        await client.query('COMMIT');
        return res.status(400).json({ success: false, message: `查無 ${symbol} 的報價資料` });
      }
      const fillResult = tradeMode === 'cash'
        ? await applyFill(client, account, order, quote.price, quote.date)
        : await applyCreditFill(client, account, order, quote.price, quote.date);
      if (!fillResult.ok) {
        await client.query(
          `UPDATE paper_orders SET status = 'rejected', reject_reason = $2, cancelled_at = NOW() WHERE id = $1`,
          [order.id, fillResult.reason]
        );
        await client.query('COMMIT');
        return res.status(400).json({ success: false, message: fillResult.reason });
      }
      await createSmartOrderForFill(client, order, quote.price, fillResult.lotId || null);
      const amount = Math.round(quote.price * quantity);
      await client.query(
        `UPDATE paper_orders SET status = 'filled', filled_price = $2, fee = $3, tax = $4, filled_at = NOW() WHERE id = $1`,
        [order.id, quote.price, calcFee(amount), side === 'sell' ? calcTax(amount) : 0]
      );
      await client.query('COMMIT');
      return res.status(201).json({
        success: true,
        message: `已以收盤價 ${quote.price} 成交`,
        data: { orderId: Number(order.id), filledPrice: quote.price },
      });
    }

    await client.query('COMMIT');
    return res.status(201).json({
      success: true,
      message: '掛單已建立，之後將以最新收盤價觸價撮合',
      data: { orderId: Number(order.id) },
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('[paper-trading] create order error:', err);
    return res.status(500).json({ success: false, message: '下單失敗，請稍後再試' });
  } finally {
    client.release();
  }
});

router.post('/accounts/:id/orders/:orderId/cancel', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const orderId = Number.parseInt(String(req.params.orderId || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });

    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE paper_orders SET status = 'cancelled', cancelled_at = NOW()
       WHERE id = $1 AND account_id = $2 AND status = 'pending'
       RETURNING id, reserved_cash`,
      [orderId, accountId]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: '此委託無法取消（可能已成交或已取消）' });
    }
    const reservedCash = Number(result.rows[0].reserved_cash || 0);
    if (reservedCash > 0) {
      await client.query(
        'UPDATE paper_accounts SET cash = cash + $2, updated_at = NOW() WHERE id = $1',
        [accountId, reservedCash]
      );
    }
    await client.query('COMMIT');
    return res.json({ success: true, message: '委託已取消' });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('[paper-trading] cancel order error:', err);
    return res.status(500).json({ success: false, message: '取消委託失敗' });
  } finally {
    client.release();
  }
});

router.get('/accounts/:id/orders', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });

    const result = await pool.query(
      `SELECT * FROM paper_orders WHERE account_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [accountId]
    );
    return res.json({
      success: true,
      data: result.rows.map(mapOrderRow),
    });
  } catch (err) {
    console.error('[paper-trading] list orders error:', err);
    return res.status(500).json({ success: false, message: '取得委託紀錄失敗' });
  }
});

router.get('/accounts/:id/trades', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });

    const result = await pool.query(
      `SELECT * FROM paper_trades WHERE account_id = $1 ORDER BY traded_at DESC LIMIT 300`,
      [accountId]
    );
    return res.json({
      success: true,
      data: result.rows.map(mapTradeRow),
    });
  } catch (err) {
    console.error('[paper-trading] list trades error:', err);
    return res.status(500).json({ success: false, message: '取得成交紀錄失敗' });
  }
});

router.get('/accounts/:id/smart-orders', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    const result = await pool.query(
      `SELECT * FROM paper_smart_orders
       WHERE account_id = $1 ORDER BY created_at DESC LIMIT 200`,
      [accountId]
    );
    return res.json({
      success: true,
      data: result.rows.map(mapSmartOrderRow),
    });
  } catch (err) {
    console.error('[paper-trading] list smart orders error:', err);
    return res.status(500).json({ success: false, message: '取得智慧單失敗' });
  }
});

router.post('/accounts/:id/smart-orders/:smartOrderId/cancel', requireAuth, async (req, res) => {
  try {
    await ensureTables();
    const accountId = Number.parseInt(String(req.params.id || ''), 10);
    const smartOrderId = Number.parseInt(String(req.params.smartOrderId || ''), 10);
    const account = await verifyAccountOwner(accountId, req.user.id);
    if (!account) return res.status(404).json({ success: false, message: '找不到帳戶' });
    const result = await pool.query(
      `UPDATE paper_smart_orders SET status = 'cancelled', cancelled_at = NOW()
       WHERE id = $1 AND account_id = $2 AND status = 'active' RETURNING id`,
      [smartOrderId, accountId]
    );
    if (!result.rows.length) {
      return res.status(400).json({ success: false, message: '此智慧單已無法取消' });
    }
    return res.json({ success: true, message: '智慧單已取消' });
  } catch (err) {
    console.error('[paper-trading] cancel smart order error:', err);
    return res.status(500).json({ success: false, message: '取消智慧單失敗' });
  }
});

// ---- 報價 ----

router.get('/quote', requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureTables();
    const symbol = normalizeSymbol(req.query?.symbol);
    if (!/^[0-9A-Z]{2,12}$/.test(symbol)) {
      return res.status(400).json({ success: false, message: '請輸入有效的股票代號' });
    }
    const closes = await getLatestCloses(client, [symbol]);
    const quote = closes.get(symbol);
    if (!quote) {
      return res.status(404).json({ success: false, message: `查無 ${symbol} 的報價資料` });
    }
    const name = await getSymbolName(client, symbol);
    return res.json({
      success: true,
      data: { symbol, name, price: quote.price, date: quote.date },
    });
  } catch (err) {
    console.error('[paper-trading] quote error:', err);
    return res.status(500).json({ success: false, message: '取得報價失敗' });
  } finally {
    client.release();
  }
});

// ---- 批次撮合（Vercel Cron）----

router.get('/settle', async (req, res) => {
  if (!cronAuthorized(req)) {
    return res.status(401).json({ success: false, message: '未授權的排程請求' });
  }
  try {
    await ensureTables();
    await ensureCurrentCompetition(pool);
    const accountResult = await pool.query(
      `SELECT DISTINCT account_id FROM (
         SELECT account_id FROM paper_orders WHERE status = 'pending'
         UNION
         SELECT account_id FROM paper_smart_orders WHERE status = 'active'
         UNION
         SELECT account_id FROM paper_credit_lots WHERE status = 'open'
       ) active_accounts
       ORDER BY account_id ASC`
    );
    let filledCount = 0;
    let failedCount = 0;
    for (const row of accountResult.rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        filledCount += await settlePendingOrders(client, Number(row.account_id));
        filledCount += await settleSmartOrders(client, Number(row.account_id));
        filledCount += await enforceCreditRisk(client, Number(row.account_id));
        await updateAccountEquity(client, Number(row.account_id));
        await client.query('COMMIT');
      } catch (err) {
        failedCount += 1;
        try { await client.query('ROLLBACK'); } catch {}
        console.error('[paper-trading] scheduled settle account error:', row.account_id, err);
      } finally {
        client.release();
      }
    }
    return res.json({
      success: true,
      data: {
        accountCount: accountResult.rows.length,
        filledCount,
        failedCount,
        settledAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    console.error('[paper-trading] scheduled settle error:', err);
    return res.status(500).json({ success: false, message: '批次撮合失敗' });
  }
});

// ---- 舊排行榜相容端點：回傳本月競賽榜 ----

router.get('/leaderboard', async (req, res) => {
  try {
    await ensureTables();
    const season = await ensureCurrentCompetition(pool);
    const leaderboard = await getCompetitionLeaderboard(pool, season);
    return res.json({
      success: true,
      data: leaderboard,
      season: mapSeason(season),
      rules: {
        minimumTrades: Number(season.minimum_trades),
        initialCash: Number(season.initial_cash),
      },
    });
  } catch (err) {
    console.error('[paper-trading] leaderboard error:', err);
    return res.status(500).json({ success: false, message: '取得排行榜失敗' });
  }
});

export default router;
