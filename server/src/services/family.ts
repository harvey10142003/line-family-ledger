import { prisma } from '../prisma';
import { DEFAULT_CATEGORIES } from './categories';
import { recordAudit } from './audit';
import { validateConsentInput, writeConsentTx, type ConsentInput } from './privacy-consent';
import type { Family, FamilyMember } from '@prisma/client';

// 6 碼大寫英數家庭碼，避開易混淆字元（0/O/1/I）
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function genCode(len = 6): string {
  let s = '';
  for (let i = 0; i < len; i++) {
    s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return s;
}

async function genUniqueFamilyCode(): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const code = genCode();
    const exists = await prisma.family.findUnique({ where: { familyCode: code } });
    if (!exists) return code;
  }
  throw new Error('failed to generate unique family code');
}

export async function createFamily(params: {
  ownerLineId: string;
  ownerDisplayName: string;
  familyName: string;
  ownerAvatarUrl?: string;
  /** 個資法 C：沒有（或沒勾年滿 18、版本不是現行版）就丟 ConsentError，不建立任何資料 */
  consent: ConsentInput;
}): Promise<{ family: Family; member: FamilyMember }> {
  const consent = validateConsentInput(params.consent);
  const code = await genUniqueFamilyCode();

  return prisma.$transaction(async (tx) => {
    const family = await tx.family.create({
      data: {
        name: params.familyName,
        familyCode: code,
        ownerLineId: params.ownerLineId,
      },
    });

    const member = await tx.familyMember.create({
      data: {
        familyId: family.id,
        lineUserId: params.ownerLineId,
        displayName: params.ownerDisplayName,
        avatarUrl: params.ownerAvatarUrl,
        role: 'OWNER',
      },
    });

    await tx.category.createMany({
      data: DEFAULT_CATEGORIES.map((c) => ({
        familyId: family.id,
        name: c.name,
        icon: c.icon,
        type: c.type,
        sortOrder: c.sortOrder,
        isDefault: true,
      })),
    });

    await writeConsentTx(tx, { lineUserId: params.ownerLineId, familyId: family.id, memberId: member.id, action: 'create_family', consent });

    return { family, member };
  });
}

export async function joinFamily(params: {
  familyCode: string;
  lineUserId: string;
  displayName: string;
  avatarUrl?: string;
  channel?: 'LINE' | 'LIFF';
  /** 個資法 C：同 createFamily，驗不過丟 ConsentError，不建立 FamilyMember */
  consent: ConsentInput;
}): Promise<{ family: Family; member: FamilyMember } | { error: 'not_found' | 'already_joined' }> {
  const consent = validateConsentInput(params.consent);
  const family = await prisma.family.findUnique({
    where: { familyCode: params.familyCode.toUpperCase() },
  });
  if (!family) return { error: 'not_found' };

  const existing = await prisma.familyMember.findUnique({
    where: { familyId_lineUserId: { familyId: family.id, lineUserId: params.lineUserId } },
  });
  if (existing) return { error: 'already_joined' };

  // 家庭已排定刪除（14 日等待期）→ 不再收新成員，免得剛加入就被刪
  if (family.deleteScheduledAt) return { error: 'not_found' };

  const member = await prisma.$transaction(async (tx) => {
    const m = await tx.familyMember.create({
      data: {
        familyId: family.id,
        lineUserId: params.lineUserId,
        displayName: params.displayName,
        avatarUrl: params.avatarUrl,
        role: 'MEMBER',
      },
    });
    await writeConsentTx(tx, { lineUserId: params.lineUserId, familyId: family.id, memberId: m.id, action: 'join_family', consent });
    return m;
  });
  // 稽核（P0-4）：多一個人看得到全家共同的帳
  await recordAudit({ familyId: family.id, actorMemberId: member.id, channel: params.channel ?? 'LINE', action: 'MEMBER_JOIN', targetType: 'MEMBER', targetId: member.id, detail: { role: 'MEMBER' } });

  return { family, member };
}

export async function findMemberByLineId(lineUserId: string): Promise<(FamilyMember & { family: Family }) | null> {
  return prisma.familyMember.findFirst({
    where: { lineUserId },
    include: { family: true },
    orderBy: { joinedAt: 'desc' },
  });
}

// ===== 邀請連結（記帳簿點開 https://liff.line.me/{liffId}?code=XXXXXX）=====
// 家庭碼格式：6 碼，字母表同 genCode（避開 0/O/1/I）；大小寫不分
export function normalizeFamilyCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toUpperCase();
  return /^[A-HJ-NP-Z2-9]{6}$/.test(c) ? c : null;
}

/** 邀請預覽：家庭名稱與成員數（不給成員名單）。找不到回 null。 */
export async function getInvitePreview(code: string): Promise<{ familyId: string; name: string; memberCount: number } | null> {
  const fam = await prisma.family.findUnique({
    where: { familyCode: code },
    select: { id: true, name: true, deleteScheduledAt: true, _count: { select: { members: { where: { isPlaceholder: false } } } } },
  });
  // 已排定刪除的家庭不再接受邀請
  return fam && !fam.deleteScheduledAt ? { familyId: fam.id, name: fam.name, memberCount: fam._count.members } : null;
}

export type InviteJoinResult =
  | { ok: true; family: Family; member: FamilyMember }
  | { ok: false; error: 'invalid_code' | 'not_found' | 'already_joined' | 'already_in_family'; familyName?: string };

/**
 * 記帳簿按「加入」：lineUserId 一律是後端驗過 ID token 的 sub（不信前端）。
 * 已在任何家庭 → 不能再加入（已是這個家庭＝already_joined；別的家庭＝already_in_family，附那個家庭名稱）。
 */
export async function joinFamilyByInvite(params: { rawCode: unknown; lineUserId: string; displayName: string; avatarUrl?: string; consent: unknown }): Promise<InviteJoinResult> {
  const consent = validateConsentInput(params.consent); // 沒勾同意、沒確認年滿 18、版本不對 → ConsentError（路由轉 400）
  const code = normalizeFamilyCode(params.rawCode);
  if (!code) return { ok: false, error: 'invalid_code' };
  const target = await prisma.family.findUnique({ where: { familyCode: code } });
  if (!target) return { ok: false, error: 'not_found' };
  const mine = await findMemberByLineId(params.lineUserId);
  if (mine) {
    return mine.familyId === target.id
      ? { ok: false, error: 'already_joined', familyName: target.name }
      : { ok: false, error: 'already_in_family', familyName: mine.family.name };
  }
  const r = await joinFamily({ familyCode: code, lineUserId: params.lineUserId, displayName: params.displayName, avatarUrl: params.avatarUrl, channel: 'LIFF', consent });
  if ('error' in r) return { ok: false, error: r.error, familyName: target.name };
  return { ok: true, family: r.family, member: r.member };
}
