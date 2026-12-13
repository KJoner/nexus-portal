/**
 * Read-only device access (v0.3) for the Chrome extension. A device never sees the access password
 * or a session cookie: it is paired once (approved by the signed-in user in the portal) and then
 * reads the configuration with its own revocable token.
 */

/** `Authorization: Bearer nxd_…` — 32 random bytes, base64url. */
export const DEVICE_TOKEN = /^nxd_[A-Za-z0-9_-]{43}$/;

/** Pairing codes avoid look-alikes (0/O, 1/I/L); shown as XXXX-XXXX. */
export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIR_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;

/**
 * What a paired device may do (v0.4). Tokens issued before v0.4 hold `config:read` only and are never
 * upgraded silently: more requires a new pairing that the signed-in user approves.
 */
export const DEVICE_SCOPES = ['config:read', 'items:read', 'items:write', 'pins:write', 'items:add'] as const;
export type DeviceScope = (typeof DEVICE_SCOPES)[number];
export const isDeviceScope = (s: string): s is DeviceScope => (DEVICE_SCOPES as readonly string[]).includes(s);

/** Shown on the approval page, so the user knows what they are granting. */
export const DEVICE_SCOPE_LABELS: Record<DeviceScope, string> = {
  'config:read': '读取首页导航与外观',
  'items:read': '读取我的收藏',
  'items:write': '添加、编辑和删除我的收藏',
  'pins:write': '固定或取消固定到首页',
  // v0.5 (iOS 快捷指令「收藏到 Nexus」): add only — it can neither read nor change what is saved.
  'items:add': '只能添加收藏（不能读取、修改或删除）',
};

/**
 * v0.5: what a device token belongs to. `extension`: the browser extension (paired; every token
 * from before v0.5). `shortcut`: an iOS 快捷指令 「收藏到 Nexus」 — issued on the 下载中心 page to
 * the signed-in account, scope `items:add` only, saving into `folderId` (null: 未分组).
 */
export type DeviceKind = 'extension' | 'shortcut';

/** At most this many 快捷指令 authorizations per account (each phone or iPad has one). */
export const MAX_SHORTCUT_DEVICES = 10;

/** POST /api/devices/shortcut — a new 快捷指令 authorization (the token is shown once). */
export interface ShortcutGrant {
  device: DeviceInfo;
  token: string;
}

/**
 * POST /api/v2/quick-save — what 收藏到 Nexus answers, every time with a sentence to show as it is
 * (the shortcut displays `message`). `created`: saved now; `exists`: that address was saved before
 * (nothing changed). Errors use the v2 error shape, which also carries `message`.
 */
export interface QuickSaveAnswer {
  ok: true;
  result: 'created' | 'exists';
  message: string;
  title: string;
  url: string;
  /** Where it is: 「工作 / 开发」 or 未分组. */
  group: string;
  /**
   * v0.5.1: saved under the host name because the share had no title; the page's own title is read
   * after this answer and replaces it (unless someone edits the title first).
   */
  titlePending?: true;
}

export interface DeviceInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** v0.4; absent from older servers (read as config:read). */
  scopes?: DeviceScope[];
  /**
   * v0.4.1 (ADR-019): set on a device revoked by an account-wide revocation (退出全部设备, a stopped
   * account), still listed for a while so people see what happened; absent on active devices.
   */
  revokedAt?: string | null;
  revokedReason?: string | null;
  /** v0.5; absent from older servers (an extension). */
  kind?: DeviceKind;
  /** v0.5, 快捷指令 only: the group it saves into (null: 未分组). */
  folderId?: string | null;
}

/** POST /api/pair/start {name} */
export interface PairStartResponse {
  pairId: string;
  /** Proves to /api/pair/poll that the caller started this pairing; never displayed. */
  secret: string;
  code: string;
  /** Seconds until the request expires, and between polls. */
  expiresIn: number;
  interval: number;
}

/** POST /api/pair/poll {pairId, secret}. An unknown or wrong pairing reads as `expired`. */
export type PairPollResponse = { status: 'pending' } | { status: 'denied' } | { status: 'expired' } | { status: 'approved'; token: string; device: DeviceInfo };

/** GET /api/devices/pairing/:code — what the portal shows before the user approves. */
export interface PairingRequest {
  code: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  /** Network address and browser the request came from, to spot a request that is not yours. */
  ip: string;
  userAgent: string;
  /** v0.4: what the device asks to be allowed to do. */
  scopes?: DeviceScope[];
}

/** Address of the portal page that approves a pairing (opened by the extension). */
export const pairPath = (code: string) => `/settings/data?pair=${encodeURIComponent(code)}`;
