import { getValidIdToken, reloginOnce, LiffSessionExpiredError } from './liff';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? '';

// 身分改由 LIFF ID token（Authorization: Bearer）證明，後端驗簽後取 sub。
// 各函式保留 lineUserId 參數只為了不動呼叫端簽名，不再送出。
function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${getValidIdToken()}`, ...(extra ?? {}) };
}

async function request(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch(`${API_BASE}${path}`, init);
  if (res.status === 401) {
    // token 過期 / 失效 / 缺少 → 重登一次；60 秒內已試過就讓使用者看到錯誤
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  if (!res.ok) throw new Error(`API ${path} failed: ${res.status}`);
  return res;
}

export async function apiGet<T>(path: string, _lineUserId?: string): Promise<T> {
  const res = await request(path, { headers: authHeaders() });
  return res.json() as Promise<T>;
}

export async function apiPut<T>(path: string, _lineUserId: string | undefined, body: unknown): Promise<T> {
  return apiSend<T>('PUT', path, body);
}

export async function apiPost<T>(path: string, _lineUserId: string | undefined, body: unknown): Promise<T> {
  return apiSend<T>('POST', path, body);
}

export async function apiPatch<T>(path: string, _lineUserId: string | undefined, body: unknown): Promise<T> {
  return apiSend<T>('PATCH', path, body);
}

export async function apiDelete<T>(path: string, _lineUserId?: string): Promise<T> {
  const res = await request(path, { method: 'DELETE', headers: authHeaders() });
  return res.json() as Promise<T>;
}

async function apiSend<T>(method: string, path: string, body: unknown): Promise<T> {
  const res = await request(path, {
    method,
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  return res.json() as Promise<T>;
}

// CSV 匯出需帶 header，無法用 <a href> 直接下載，改 fetch blob 觸發下載
export async function apiDownload(path: string, _lineUserId: string | undefined, filename: string): Promise<void> {
  const res = await request(path, { headers: authHeaders() });
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// 需要讀錯誤代碼的寫入（例如轉帳溢繳要確認、本金超過剩餘本金）：4xx 不丟錯，回傳狀態與內容。
// 401 照樣走重登。
export async function apiSendResult<T = any>(method: 'POST' | 'PUT' | 'PATCH', path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (res.status === 401) {
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

// GET 也要讀錯誤代碼的（邀請連結：家庭碼錯、已在別的家庭）：4xx 不丟錯。401 照樣走重登。
export async function apiGetResult<T = any>(path: string): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders() });
  if (res.status === 401) {
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

// 需要帶 ID token 的圖片（收據原圖）：fetch 成 blob 再給 <img>。回 null＝沒有圖或已過期。
export async function apiBlobUrl(path: string): Promise<string | null> {
  const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders() });
  if (res.status === 401) {
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  if (!res.ok) return null;
  return URL.createObjectURL(await res.blob());
}

// 上傳檔案（醫療單據）：body 直接放檔案位元組，Content-Type 為圖片或 PDF；4xx 不丟錯，回傳狀態與內容。
export async function apiUploadResult<T = any>(path: string, file: Blob): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(`${API_BASE}${path}`, { method: 'POST', headers: authHeaders({ 'content-type': file.type || 'application/octet-stream' }), body: file });
  if (res.status === 401) {
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

export async function apiDeleteResult<T = any>(path: string): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(`${API_BASE}${path}`, { method: 'DELETE', headers: authHeaders() });
  if (res.status === 401) {
    reloginOnce();
    throw new LiffSessionExpiredError();
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}
