export const CREDIT_RULES = Object.freeze({
  marginSelfRatio: 0.4,
  marginAnnualRate: 0.0645,
  shortDepositRatio: 0.9,
  shortFeeRate: 0.0008,
  maintenanceWarningPct: 130,
  forceLiquidationPct: 120,
  termDays: 180,
});

export function roundMoney(value) {
  return Math.round(Number(value) || 0);
}

export function daysBetween(from, to) {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return 0;
  return Math.max(0, Math.floor((end.getTime() - start.getTime()) / 86_400_000));
}

export function accruedInterest(principal, annualRate, openedOn, asOf = new Date()) {
  const days = daysBetween(openedOn, asOf);
  return roundMoney((Number(principal) || 0) * (Number(annualRate) || 0) * days / 365);
}

export function marginOpenAmounts(amount, fee = 0) {
  const gross = roundMoney(amount);
  const selfPayment = roundMoney(gross * CREDIT_RULES.marginSelfRatio);
  return {
    selfPayment,
    principal: gross - selfPayment,
    cashRequired: selfPayment + roundMoney(fee),
  };
}

export function shortOpenAmounts(amount, fee = 0, tax = 0) {
  const gross = roundMoney(amount);
  const deposit = roundMoney(gross * CREDIT_RULES.shortDepositRatio);
  const shortFee = roundMoney(gross * CREDIT_RULES.shortFeeRate);
  return {
    deposit,
    collateral: gross + deposit,
    shortFee,
    cashRequired: deposit + roundMoney(fee) + roundMoney(tax) + shortFee,
  };
}

export function maintenanceRatio({
  marginMarketValue = 0,
  marginDebt = 0,
  shortCollateral = 0,
  shortMarketValue = 0,
} = {}) {
  const liabilities = Number(marginDebt) + Number(shortMarketValue);
  if (!(liabilities > 0)) return null;
  return ((Number(marginMarketValue) + Number(shortCollateral)) / liabilities) * 100;
}

export function updateTrailingReference({ mode, referencePrice, close }) {
  const ref = Number(referencePrice);
  const price = Number(close);
  if (!(price > 0)) return ref || null;
  if (!(ref > 0)) return price;
  return mode === 'short' ? Math.min(ref, price) : Math.max(ref, price);
}

export function smartOrderTrigger({
  mode,
  close,
  takeProfitPrice,
  stopLossPrice,
  trailPercent,
  referencePrice,
} = {}) {
  const price = Number(close);
  if (!(price > 0)) return null;
  const isShort = mode === 'short';
  const take = Number(takeProfitPrice);
  const stop = Number(stopLossPrice);
  const trail = Number(trailPercent);
  const ref = Number(referencePrice);

  if (take > 0 && (isShort ? price <= take : price >= take)) return 'take_profit';
  if (stop > 0 && (isShort ? price >= stop : price <= stop)) return 'stop_loss';
  if (trail > 0 && ref > 0) {
    const triggerPrice = isShort ? ref * (1 + trail / 100) : ref * (1 - trail / 100);
    if (isShort ? price >= triggerPrice : price <= triggerPrice) return 'trailing_stop';
  }
  return null;
}

export function dueDate(openedOn, termDays = CREDIT_RULES.termDays) {
  const date = new Date(openedOn);
  date.setUTCDate(date.getUTCDate() + termDays);
  return date.toISOString().slice(0, 10);
}
