export const API_BASE_URL = import.meta.env.VITE_API_BASE || import.meta.env.VITE_API_BASE_URL || '/api';

function getToken() {
  try {
    return localStorage.getItem('quantgem_auth_token') || '';
  } catch {
    return '';
  }
}

function buildHeaders(extra = {}) {
  const token = getToken();
  return {
    ...extra,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function buildUrl(path, query = {}) {
  const base = API_BASE_URL.endsWith('/') ? API_BASE_URL : `${API_BASE_URL}/`;
  const normalized = String(path || '').replace(/^\/+/, '');
  const url = new URL(normalized, window.location.origin + base);
  Object.entries(query || {}).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return;
    url.searchParams.set(key, String(value));
  });
  return url.toString();
}

function fallbackErrorMessage(status) {
  if (status === 400) return '請求內容有誤，請檢查後再試';
  if (status === 401) return '登入狀態已失效，請重新登入';
  if (status === 403) return '目前帳號沒有執行此操作的權限';
  if (status === 404) return '找不到指定的資料';
  if (status === 429) return '操作過於頻繁，請稍後再試';
  if (status >= 500) return '系統暫時無法處理，請稍後再試';
  return '請求失敗，請稍後再試';
}

export async function httpGet(path, query = {}) {
  const resp = await fetch(buildUrl(path, query), {
    credentials: 'include',
    cache: 'no-store',
    headers: buildHeaders(),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json?.message || fallbackErrorMessage(resp.status));
  return json;
}

export async function httpPost(path, body = {}) {
  const resp = await fetch(buildUrl(path), {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: buildHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body ?? {}),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json?.message || fallbackErrorMessage(resp.status));
  return json;
}

export async function httpDelete(path) {
  const resp = await fetch(buildUrl(path), {
    method: 'DELETE',
    credentials: 'include',
    cache: 'no-store',
    headers: buildHeaders(),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(json?.message || fallbackErrorMessage(resp.status));
  return json;
}

export async function fetchCurrentUser() {
  const json = await httpGet('/auth/me');
  return json?.user ?? null;
}

export async function fetchPaperAccounts() {
  const json = await httpGet('/paper-trading/accounts');
  return json?.data ?? [];
}

export async function createPaperAccount({ name, initialCash } = {}) {
  return httpPost('/paper-trading/accounts', { name, initialCash });
}

export async function resetPaperAccount(accountId) {
  return httpPost(`/paper-trading/accounts/${encodeURIComponent(accountId)}/reset`, {});
}

export async function deletePaperAccount(accountId) {
  return httpDelete(`/paper-trading/accounts/${encodeURIComponent(accountId)}`);
}

export async function fetchPaperAccountDetail(accountId) {
  const json = await httpGet(`/paper-trading/accounts/${encodeURIComponent(accountId)}`);
  return json?.data ?? null;
}

export async function placePaperOrder(accountId, {
  symbol,
  side,
  tradeMode,
  orderType,
  quantity,
  limitPrice,
  smartConfig,
} = {}) {
  return httpPost(`/paper-trading/accounts/${encodeURIComponent(accountId)}/orders`, {
    symbol,
    side,
    tradeMode,
    orderType,
    quantity,
    limitPrice,
    smartConfig,
  });
}

export async function cancelPaperOrder(accountId, orderId) {
  return httpPost(`/paper-trading/accounts/${encodeURIComponent(accountId)}/orders/${encodeURIComponent(orderId)}/cancel`, {});
}

export async function fetchPaperOrders(accountId) {
  const json = await httpGet(`/paper-trading/accounts/${encodeURIComponent(accountId)}/orders`);
  return json?.data ?? [];
}

export async function fetchPaperTrades(accountId) {
  const json = await httpGet(`/paper-trading/accounts/${encodeURIComponent(accountId)}/trades`);
  return json?.data ?? [];
}

export async function fetchPaperSmartOrders(accountId) {
  const json = await httpGet(`/paper-trading/accounts/${encodeURIComponent(accountId)}/smart-orders`);
  return json?.data ?? [];
}

export async function cancelPaperSmartOrder(accountId, smartOrderId) {
  return httpPost(
    `/paper-trading/accounts/${encodeURIComponent(accountId)}/smart-orders/${encodeURIComponent(smartOrderId)}/cancel`,
    {}
  );
}

export async function fetchPaperQuote(symbol) {
  const json = await httpGet('/paper-trading/quote', { symbol });
  return json?.data ?? null;
}

export async function fetchPaperLeaderboard() {
  const json = await httpGet('/paper-trading/leaderboard');
  return json?.data ?? [];
}

export async function fetchCurrentCompetition() {
  const json = await httpGet('/paper-trading/competition/current');
  return json?.data ?? null;
}

export async function fetchMyCompetitionEntry() {
  const json = await httpGet('/paper-trading/competition/current/me');
  return json?.data ?? null;
}

export async function joinCurrentCompetition(displayName) {
  return httpPost('/paper-trading/competition/current/join', { displayName });
}

export async function fetchCompetitionLeaderboard(slug) {
  const json = await httpGet(`/paper-trading/competition/${encodeURIComponent(slug)}/leaderboard`);
  return {
    entries: json?.data ?? [],
    season: json?.season ?? null,
    participantCount: Number(json?.participantCount || 0),
  };
}

export async function createPerformanceShare(accountId, displayName) {
  return httpPost(`/paper-trading/accounts/${encodeURIComponent(accountId)}/share`, { displayName });
}

export async function revokePerformanceShare(accountId) {
  return httpDelete(`/paper-trading/accounts/${encodeURIComponent(accountId)}/share`);
}

export async function fetchPublicPerformance(slug) {
  const json = await httpGet(`/paper-trading/shares/${encodeURIComponent(slug)}`);
  return json?.data ?? null;
}
