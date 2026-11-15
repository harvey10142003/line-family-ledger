// 邀請連結 https://liff.line.me/{liffId}?code=XXXXXX：LIFF 會把 query 轉成 liff.state（例 ?liff.state=%3Fcode%3DAB12CD），
// 初始化後才導回 ?code=…。兩種都要讀。純函式，server 測試直接 import。
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;

function pick(params: URLSearchParams): string | null {
  const c = params.get('code');
  if (c && CODE_RE.test(c.trim().toUpperCase())) return c.trim().toUpperCase();
  return null;
}

/** 從網址的 search 字串（含 ?）讀出家庭碼；不合格式回 null */
export function inviteCodeFromSearch(search: string): string | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const direct = pick(params);
  if (direct) return direct;
  const state = params.get('liff.state');
  if (state) {
    // liff.state 可能是 "?code=XX"、"/path?code=XX" 或再被編碼一次
    let s = state;
    for (let i = 0; i < 2 && /%[0-9a-f]{2}/i.test(s); i++) {
      try {
        s = decodeURIComponent(s);
      } catch {
        break;
      }
    }
    const q = s.indexOf('?');
    if (q >= 0) return pick(new URLSearchParams(s.slice(q + 1)));
  }
  return null;
}

/** 加入失敗的提示文字（後端 code → 中文） */
export function joinErrorText(code: string | undefined, familyName?: string): string {
  switch (code) {
    case 'invalid_code':
      return '邀請連結的家庭碼格式不對，請跟家人重新要一次連結。';
    case 'not_found':
      return '找不到這個家庭碼，可能連結打錯或家庭已不存在，請跟家人確認。';
    case 'already_joined':
      return `你已經是「${familyName ?? '這個家庭'}」的成員了。`;
    case 'already_in_family':
      return `你已經在「${familyName ?? '另一個家庭'}」裡，不能重複加入其他家庭。`;
    default:
      return '加入失敗，請稍後再試一次。';
  }
}
