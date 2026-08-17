import test from 'node:test';
import assert from 'node:assert/strict';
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

test('融資開倉以四成自備款計算', () => {
  assert.deepEqual(marginOpenAmounts(1_000_000, 1_425), {
    selfPayment: 400_000,
    principal: 600_000,
    cashRequired: 401_425,
  });
});

test('融券開倉計算保證金、融券費與所需現金', () => {
  assert.deepEqual(shortOpenAmounts(1_000_000, 1_425, 3_000), {
    deposit: 900_000,
    collateral: 1_900_000,
    shortFee: 800,
    cashRequired: 905_225,
  });
});

test('融資利息依持有日數計算', () => {
  assert.equal(
    accruedInterest(600_000, CREDIT_RULES.marginAnnualRate, '2026-01-01', '2026-01-31'),
    3_181
  );
});

test('整戶維持率合併融資與融券部位', () => {
  assert.equal(maintenanceRatio({
    marginMarketValue: 900_000,
    marginDebt: 600_000,
    shortCollateral: 1_900_000,
    shortMarketValue: 1_100_000,
  }), (2_800_000 / 1_700_000) * 100);
});

test('多單 OCO 與移動停損判斷', () => {
  assert.equal(smartOrderTrigger({
    mode: 'margin',
    close: 110,
    takeProfitPrice: 110,
    stopLossPrice: 95,
  }), 'take_profit');
  assert.equal(smartOrderTrigger({
    mode: 'cash',
    close: 103,
    trailPercent: 5,
    referencePrice: 110,
  }), 'trailing_stop');
});

test('空單 OCO 與有利價格追蹤方向相反', () => {
  assert.equal(updateTrailingReference({ mode: 'short', referencePrice: 100, close: 92 }), 92);
  assert.equal(smartOrderTrigger({
    mode: 'short',
    close: 97,
    trailPercent: 5,
    referencePrice: 92,
  }), 'trailing_stop');
  assert.equal(smartOrderTrigger({
    mode: 'short',
    close: 88,
    takeProfitPrice: 90,
  }), 'take_profit');
});

test('信用交易期限為 180 日', () => {
  assert.equal(dueDate('2026-01-01'), '2026-06-30');
});
