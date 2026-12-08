// src/runtime/remote-access.ts
//
// REMOTE ACCESS (specs/remote-access.md) — the provider-independent half.
//
// The office PC's naby is reached from home and on the road through
// `tailscale serve`. The guard, the serve entry and the power blocker all live
// in the Electron main process; this module only holds what BOTH sides of the
// process need to agree on:
//
//   * the wire shapes the settings screen reads (status, device list), and
//   * a globalThis-pinned BRIDGE that main installs and the shell's `/api/naby`
//     reads, so a remote screen — which has no preload bridge — can still list
//     and disconnect paired devices (R14: a lost phone is cut off from the
//     home PC). Same device as `installChatgptOauthBridge`: the Next bundle and
//     the main process are different module realms, so a module-level variable
//     would give each its own copy.
//
// Nothing here ever carries a pair code or a device token. Device records hold
// an opaque id; the token's SHA-256 never leaves the main process either.

/** The request header the main process sets on every request it lets through,
 *  after stripping any value the caller sent. The shell may trust it. */
export const PRINCIPAL_HEADER = 'x-naby-principal';

/** Who a request authenticated as (see electron/hardening.ts). */
export type RequestPrincipal = 'window' | 'browser' | 'remote' | 'public';

/** Read the principal the main process stamped on a request. Undefined when
 *  the server is not the embedded one (`node server.mjs`, tests). */
export function principalOf(headers: { get(name: string): string | null }): RequestPrincipal | undefined {
  const v = headers.get(PRINCIPAL_HEADER);
  return v === 'window' || v === 'browser' || v === 'remote' || v === 'public' ? v : undefined;
}

/** Which paired device sent a `remote` request (set by main; any incoming
 *  value is stripped first, like the principal). */
export const DEVICE_HEADER = 'x-naby-device';

export function deviceOf(headers: { get(name: string): string | null }): string | undefined {
  if (principalOf(headers) !== 'remote') return undefined;
  const v = headers.get(DEVICE_HEADER);
  return v && /^[A-Za-z0-9_-]{6,64}$/.test(v) ? v : undefined;
}

/** One paired remote device (R11). No token material. */
export type RemoteDevice = {
  /** Opaque, random; used to disconnect. */
  id: string;
  /** What the user typed when pairing. */
  name: string;
  /** Epoch ms. */
  pairedAt: number;
  /** Epoch ms of the last accepted request. */
  lastSeenAt: number;
  /** Tailscale machine name it last came from, when known. */
  lastNode?: string;
  /** Epoch ms after which the device must pair again (R13: lastSeen + 30 d). */
  expiresAt: number;
};

/** Why remote access is not serving, when it is switched on but not working. */
export type RemoteAccessProblem =
  | 'not-installed'
  | 'not-running'
  | 'logged-out'
  | 'no-magicdns'
  | 'no-https'
  | 'funnel-on'
  | 'serve-failed';

export type RemoteAccessStatus = {
  /** The user's switch (persisted). */
  enabled: boolean;
  /** off: switch off · on: serving · error: switch on, not serving (see problem). */
  state: 'off' | 'on' | 'error';
  problem?: RemoteAccessProblem;
  tailscale: {
    installed: boolean;
    /** BackendState === 'Running'. */
    running: boolean;
    loginName?: string;
    /** `<machine>.<tailnet>.ts.net`, no trailing dot. */
    dnsName?: string;
    magicDns?: boolean;
    httpsCerts?: boolean;
    /** ISO time the node key expires; null = expiry disabled; undefined = unknown. */
    keyExpiry?: string | null;
  };
  /** `https://<dnsName>:8443` once known. */
  url?: string;
  serve: {
    /** The HTTPS port naby's serve entry uses (R2). */
    httpsPort: number;
    /** naby's own loopback port this launch. */
    localPort: number;
    /** The serve entry exists and proxies to `localPort`. */
    pointsAtCurrentPort: boolean;
  };
  power: {
    platform: string;
    /** prevent-app-suspension held (R16), for any reason. */
    blockerHeld: boolean;
    onBattery: boolean;
    /** Has a battery at all — a laptop, for R18's lid line. */
    isLaptop: boolean;
    /** macOS `pmset -g` SleepDisabled (R18c). Undefined off macOS / unreadable. */
    sleepDisabled?: boolean;
  };
  /** app.getLoginItemSettings().openAtLogin (R19). */
  openAtLogin: boolean;
  devices: RemoteDevice[];
};

/** What main lends the shell's HTTP layer (R14). */
export interface RemoteAccessBridge {
  listDevices(): RemoteDevice[];
  /** True when a device with that id existed and is now cut off. */
  revokeDevice(id: string): boolean;
  /** How many were cut off. */
  revokeAllDevices(): number;
  /** R8a: a paired remote device mints a pairing for another device, so a home
   *  PC can be paired from a phone with nothing read off the office screen.
   *  Rejects when remote access is not serving. */
  pairDevice(by: { deviceId: string }): Promise<{ url: string; shortCode: string; expiresAt: number; qrSvg: string }>;
}

const BRIDGE_KEY = '__nabyRemoteAccessBridge';
type BridgeHost = { [BRIDGE_KEY]?: RemoteAccessBridge };

export function installRemoteAccessBridge(bridge: RemoteAccessBridge | undefined): void {
  if (bridge) (globalThis as BridgeHost)[BRIDGE_KEY] = bridge;
  else delete (globalThis as BridgeHost)[BRIDGE_KEY];
}

export function getRemoteAccessBridge(): RemoteAccessBridge | undefined {
  return (globalThis as BridgeHost)[BRIDGE_KEY];
}
