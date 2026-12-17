// electron/sync-auth.ts
//
// THE MAIN-PROCESS HALF OF DEVICE SYNC SIGN-IN (plan-naby 2.2).
//
// Sync's tokens, device private key, device secret and data keys live in their
// OWN safeStorage vault file (`<userData>/naby/sync-credentials.json`) — not in
// app.db, not in the providers file, not in the API-key vault. The protocol
// (discovery, PKCE, the loopback callback, refresh) is the runtime's
// (`src/runtime/sync/auth.ts`); this file only provides what needs Electron:
// encryption at rest and opening the system browser.
//
// Handed over as an in-process object on globalThis, like the Teams host: the
// embedded Next server runs in this process, the shell never imports
// `electron`, and nothing here is reachable from the renderer. The values never
// cross IPC.
//
// NO SILENT INSECURE STORAGE. Where safeStorage has no real backend (Linux
// basic_text), `secure()` is false and the shell refuses to turn sync on and
// says why; the vault itself also refuses to write.

import { hostname } from 'node:os';
import { CredentialVault, type SafeStorageLike } from './credentials.js';

/** The one entry the sync secrets live under, as a JSON string. */
export const SYNC_VAULT_ENTRY = 'naby-sync';

/** What the shell's sync service reads from globalThis. */
export type SyncHost = {
  secure(): boolean;
  insecureReason(): string | null;
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): void;
  openExternal(url: string): Promise<void>;
  deviceName(): string;
  platform(): string;
};

export async function installSyncHost(opts: {
  userDataDir: string;
  /** The sign-in origin: Skill Hub, or a local one for development. */
  issuer: string;
  openExternal: (url: string) => Promise<void>;
  safeStorage?: SafeStorageLike;
  log?: (msg: string) => void;
}): Promise<SyncHost> {
  const vault = new CredentialVault({
    userDataDir: opts.userDataDir,
    fileName: 'sync-credentials.json',
    ...(opts.safeStorage ? { safeStorage: opts.safeStorage } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  const security = await vault.init();
  const host: SyncHost = {
    secure: () => vault.security().secure,
    insecureReason: () => (security.secure ? null : (security.warning ?? 'no secure credential store on this computer')),
    read: () => vault.get(SYNC_VAULT_ENTRY),
    write: async (value) => {
      await vault.set(SYNC_VAULT_ENTRY, value);
    },
    clear: () => vault.clear(SYNC_VAULT_ENTRY),
    // Narrowed to the sign-in host: the URL is built by the runtime from the
    // server's metadata, and a host that opens any URL it is given is one bug
    // away from opening anything.
    openExternal: async (url) => {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error('sign-in URL is not a URL');
      }
      const allowed = new URL(opts.issuer);
      const local = allowed.hostname === 'localhost' || allowed.hostname === '127.0.0.1';
      if (parsed.origin !== allowed.origin || (parsed.protocol !== 'https:' && !local)) {
        throw new Error(`refusing to open a sign-in URL outside ${allowed.origin}`);
      }
      await opts.openExternal(parsed.toString());
    },
    deviceName: () => hostname(),
    platform: () => process.platform,
  };
  (globalThis as { __nabySyncHost?: SyncHost }).__nabySyncHost = host;
  return host;
}
