import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPETITION_INITIAL_CASH,
  COMPETITION_MIN_TRADES,
  maxDrawdownFromHistory,
  taipeiMonthBounds,
} from './paperTradingRoutes.js';

test('競賽固定使用一千萬初始資金與五筆成交門檻', () => {
  assert.equal(COMPETITION_INITIAL_CASH, 10_000_000);
  assert.equal(COMPETITION_MIN_TRADES, 5);
});

test('台北月份邊界以每月一日零時切換', () => {
  const bounds = taipeiMonthBounds(new Date('2026-08-12T12:00:00.000Z'));
  assert.equal(bounds.slug, '2026-08');
  assert.equal(bounds.startsAt.toISOString(), '2026-07-31T16:00:00.000Z');
  assert.equal(bounds.endsAt.toISOString(), '2026-08-31T16:00:00.000Z');
});

test('最大回撤以歷史高點計算', () => {
  const drawdown = maxDrawdownFromHistory([
    { equity: 1_000_000 },
    { equity: 1_100_000 },
    { equity: 880_000 },
    { equity: 950_000 },
  ]);
  assert.equal(drawdown, -20);
});

test('空資產曲線的最大回撤為零', () => {
  assert.equal(maxDrawdownFromHistory([]), 0);
});
