/**
 * Session lifecycle.
 *
 * Owns the state machine (`UNINITIALIZED` → `AUTHENTICATING` → `ACTIVE` ⇄
 * `RECONNECTING` → `CLOSING` → `CLOSED`), the authenticated cookie jar, the
 * MQTT sync cursor, scheduled cookie refresh, and persistence of both the jar
 * and the session metadata.
 *
 * Persisted state is written as one JSON document under `STORAGE_KEYS.session`
 * and validated with Zod when read back, so a corrupt or hand-edited file
 * fails with `SessionError` instead of poisoning the client.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SerializedCookieJar } from "tough-cookie";
import { existsSync, statSync } from "node:fs";
import {
  COOKIE_REFRESH_CHECK_INTERVAL_MS,
  COOKIE_REFRESH_LEAD_TIME_MS,
  REQUIRED_COOKIES,
  STORAGE_KEYS,
} from "../constants.js";
import { CookieStore, parseCredentials } from "../auth/index.js";
import type { NormalizedCookie } from "../auth/index.js";
import { SessionError } from "../errors/index.js";
import type { ResolvedConfig } from "../config/index.js";
import type { Logger } from "../logger/index.js";
import type {
  AppStateBackupInfo,
  AppStateCookie,
  CookieHealthReport,
  Credentials,
  SessionInfo,
  SessionState,
  StorageAdapter,
} from "../types/index.js";

/** Current format version of the persisted document. */
const PERSISTED_VERSION = 1;

/** Maximum rolling AppState backup snapshots retained per storage store. */
const MAX_APPSTATE_BACKUPS = 3;

/** Day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Smallest delay the cookie-refresh scheduler will use, in ms. */
const MIN_REFRESH_DELAY_MS = 60_000;

/** Non-sensitive session metadata plus the serialized cookie jar. */
export interface PersistedSession {
  readonly version: typeof PERSISTED_VERSION;
  readonly userId: string;
  readonly loginTime: number;
  readonly savedAt: number;
  readonly lastSeqId: number | null;
  readonly syncToken: string | null;
  readonly region: string | null;
  readonly deviceId?: string | null | undefined;
  readonly clientId?: string | null | undefined;
  readonly cookies: SerializedCookieJar;
}

/** The sync cursor fields the session manages. */
export interface SessionCursor {
  readonly lastSeqId: number | null;
  readonly syncToken: string | null;
}

const persistedSessionSchema = z
  .object({
    version: z.literal(PERSISTED_VERSION),
    userId: z.string().min(1),
    loginTime: z.number().int().nonnegative(),
    savedAt: z.number().int().nonnegative(),
    lastSeqId: z.number().int().nullable(),
    syncToken: z.string().nullable(),
    region: z.string().min(1).nullable(),
    deviceId: z.string().min(1).nullish(),
    clientId: z.string().min(1).nullish(),
    cookies: z
      .object({
        version: z.string(),
        storeType: z.string(),
        rejectPublicSuffixes: z.boolean(),
        cookies: z.array(z.unknown()),
      })
      .passthrough(),
  })
  .passthrough();

/** Result of preparing a login from credentials plus persisted state. */
export interface PreparedLogin {
  readonly userId: string;
  /** Whether cursor/region metadata was restored from storage. */
  readonly restored: boolean;
  /** The persisted document that was available, when compatible. */
  readonly persisted: PersistedSession | null;
}

/** One persisted AppState backup entry. */
export interface AppStateBackupSnapshot extends AppStateBackupInfo {
  readonly cookies: readonly AppStateCookie[];
}

const backupCookieSchema = z
  .object({
    key: z.string().min(1),
    value: z.string(),
    domain: z.string().optional(),
    path: z.string().optional(),
    expires: z.string().optional(),
    expirationDate: z.number().optional(),
    hostOnly: z.boolean().optional(),
    httpOnly: z.boolean().optional(),
    secure: z.boolean().optional(),
    sameSite: z.string().optional(),
  })
  .passthrough();

const appStateBackupStoreSchema = z.object({
  version: z.literal(1),
  snapshots: z.array(
    z.object({
      userId: z.string().min(1),
      savedAt: z.number().int().nonnegative(),
      cookieCount: z.number().int().nonnegative(),
      region: z.string().min(1).nullable(),
      cookies: z.array(backupCookieSchema),
    }),
  ),
});

/** Constructor dependencies. */
export interface SessionManagerDeps {
  readonly config: ResolvedConfig;
  readonly storage: StorageAdapter;
  readonly logger: Logger;
}

/** Allowed state transitions. `CLOSED` may re-enter `AUTHENTICATING` for a
 * fresh `login()`; every other backward transition is a programming error. */
const TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = {
  UNINITIALIZED: ["AUTHENTICATING"],
  AUTHENTICATING: ["ACTIVE", "CLOSED"],
  ACTIVE: ["RECONNECTING", "CLOSING", "CLOSED"],
  RECONNECTING: ["ACTIVE", "CLOSING", "CLOSED"],
  CLOSING: ["CLOSED"],
  CLOSED: ["AUTHENTICATING"],
};

/** Observer notified after every state change. */
export type SessionStateListener = (state: SessionState, info: SessionInfo) => void;

/**
 * The session manager. One instance per `MessengerClient`.
 */
export class SessionManager {
  readonly #config: ResolvedConfig;
  readonly #storage: StorageAdapter;
  readonly #logger: Logger;

  #state: SessionState = "UNINITIALIZED";
  #userId = "";
  #loginTime = 0;
  #connected = false;
  #connectedSince: number | null = null;
  #lastSeqId: number | null = null;
  #syncToken: string | null = null;
  #region: string | null = null;
  #deviceId = "";
  #clientId: string | null = null;
  #reconnects = 0;

  #cookies: CookieStore | null = null;

  #refreshTimer: ReturnType<typeof setTimeout> | null = null;
  #refresher: (() => Promise<void>) | null = null;
  #refreshing = false;
  #stopped = false;

  readonly #listeners = new Set<SessionStateListener>();

  constructor(deps: SessionManagerDeps) {
    this.#config = deps.config;
    this.#storage = deps.storage;
    this.#logger = deps.logger.child({ module: "session" });
  }

  /** Current state-machine state. */
  get state(): SessionState {
    return this.#state;
  }

  /** Facebook user id of the authenticated account (`""` before login). */
  get userId(): string {
    return this.#userId;
  }

  /** The authenticated cookie jar. Throws before `prepareLogin()`. */
  get cookies(): CookieStore {
    if (this.#cookies === null) {
      throw new SessionError(
        "No authenticated cookie jar is available yet — call login() first",
        "SESSION_NOT_AUTHENTICATED",
      );
    }
    return this.#cookies;
  }

  /** Whether a cookie jar has been attached. */
  get hasCookies(): boolean {
    return this.#cookies !== null;
  }

  /** The last processed sync sequence id. */
  get lastSeqId(): number | null {
    return this.#lastSeqId;
  }

  /** The server-issued sync token. */
  get syncToken(): string | null {
    return this.#syncToken;
  }

  /** The account's MQTT edge region, when known. */
  get region(): string | null {
    return this.#region;
  }

  /** Stable per-account MQTT device UUID persisted across restarts. */
  get deviceId(): string {
    if (this.#deviceId === "") {
      this.#deviceId = randomUUID();
    }
    return this.#deviceId;
  }

  /** Persisted Messenger clientID, when known. */
  get clientId(): string | null {
    return this.#clientId;
  }

  /** Earliest expiry (epoch ms) among session cookies (`xs`, `datr`), or `null`. */
  get earliestCookieExpiry(): number | null {
    return this.#earliestCookieExpiry();
  }

  /** Whether the MQTT connection is currently established. */
  get connected(): boolean {
    return this.#connected;
  }

  /** A typed, non-sensitive snapshot for `client.getSession()`. */
  getInfo(): SessionInfo {
    return {
      userId: this.#userId,
      state: this.#state,
      connected: this.#connected,
      connectedSince: this.#connectedSince,
      lastSeqId: this.#lastSeqId,
      syncToken: this.#syncToken,
      loginTime: this.#loginTime,
      reconnects: this.#reconnects,
    };
  }

  /** Subscribes to state changes. Returns an unsubscribe function. */
  onChange(listener: SessionStateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------
  // Login and persistence
  // -------------------------------------------------------------------------

  /**
   * Parses credentials, validates the required cookies, loads any persisted
   * session, and enters `AUTHENTICATING`.
   *
   * Cookie-jar selection rules (this is the part most callers get wrong):
   * - The supplied credentials are always validated first.
   * - A persisted jar is preferred ONLY when it belongs to the same account,
   *   still passes validation, AND matches the supplied jar on the required
   *   cookies (`c_user`/`xs`/`datr`) — e.g. only a background refresh
   *   happened since the last boot.
   * - When any required cookie differs and the credentials were supplied as
   *   an existing file path, the file wins only if it is newer than the last
   *   persisted write (`mtime > savedAt`). A re-exported appstate therefore
   *   always beats the dead persisted jar; a stale file that is older than
   *   the last persist still loses to the background-refreshed jar
   *   (the old behavior this preserves).
   * - When any required cookie differs and the credentials were supplied
   *   as an object/array/env string (no file to compare), the supplied
   *   credentials win — a caller-provided credential change is intentional.
   *
   * The choice is logged as `cookieSource: "credentials" | "storage"`.
   *
   * The persisted cursor and region are restored whenever the account matches.
   */
  async prepareLogin(credentials: Credentials): Promise<PreparedLogin> {
    const providedCookies = await parseCredentials(credentials);
    const providedStore = CookieStore.fromCookies(providedCookies, this.#logger);
    const userId = providedStore.requireAuthenticated();

    let persisted: PersistedSession | null = null;
    try {
      persisted = await this.loadPersisted();
    } catch (error) {
      this.#logger.warn(
        { operation: "prepareLogin", err: error instanceof Error ? error.message : String(error) },
        "persisted session was unreadable — checking AppState backup",
      );
    }
    const compatible = persisted !== null && persisted.userId === userId;

    let store = providedStore;
    let sourceLabel: "credentials" | "storage" | "backup" = "credentials";
    if (compatible && persisted !== null) {
      const restored = this.#tryRestoreCookies(persisted.cookies, userId);
      if (restored !== null) {
        const sameRequired = REQUIRED_COOKIES.every(
          (name) => restored.getCookieValue(name) === providedStore.getCookieValue(name),
        );
        if (sameRequired) {
          // Only a background refresh happened since the last boot — the
          // persisted jar is at least as fresh as the file callers pass in.
          store = restored;
          sourceLabel = "storage";
        } else if (
          typeof credentials === "string" &&
          existsSync(credentials) &&
          statSync(credentials).mtimeMs <= persisted.savedAt
        ) {
          // The file is older than the last persist — keep the jar that the
          // library background-refreshed rather than reverting to the file.
          this.#logger.info(
            { operation: "prepareLogin" },
            "supplied appstate is older than the last persisted refresh — using the persisted session",
          );
          store = restored;
          sourceLabel = "storage";
        } else {
          // The caller handed us different credentials: a re-exported
          // appstate (newer mtime), or credentials not backed by a file at
          // all. The supplied credentials are intentional — they win.
          this.#logger.info(
            { operation: "prepareLogin" },
            "supplied credentials differ from the persisted session — using the supplied appstate",
          );
        }
      } else {
        this.#logger.info(
          { operation: "prepareLogin" },
          "persisted session failed validation — using the supplied appstate",
        );
      }
    } else if (persisted === null && this.#config.persistSession) {
      // If primary storage failed or was empty, check if we have a newer
      // same-account AppState backup snapshot when file credentials are older.
      if (typeof credentials === "string" && existsSync(credentials)) {
        const backup = await this.loadLatestBackup(userId);
        if (backup !== null && statSync(credentials).mtimeMs <= backup.savedAt) {
          try {
            const parsedBackup = await parseCredentials(backup.cookies);
            const backupStore = CookieStore.fromCookies(parsedBackup, this.#logger);
            if (backupStore.requireAuthenticated() === userId) {
              store = backupStore;
              sourceLabel = "backup";
              this.#logger.info(
                { operation: "prepareLogin", savedAt: backup.savedAt },
                "restored fresher AppState backup for account",
              );
            }
          } catch {
            // Fall back to provided credentials cleanly.
          }
        }
      }
    }

    this.#cookies = store;
    this.#userId = userId;
    this.#loginTime = compatible && persisted !== null ? persisted.loginTime : Date.now();
    this.#lastSeqId = compatible && persisted !== null ? persisted.lastSeqId : null;
    this.#syncToken = compatible && persisted !== null ? persisted.syncToken : null;
    this.#region = compatible && persisted !== null ? persisted.region : null;
    this.#deviceId =
      compatible && persisted !== null && typeof persisted.deviceId === "string" && persisted.deviceId !== ""
        ? persisted.deviceId
        : randomUUID();
    this.#clientId =
      compatible && persisted !== null && typeof persisted.clientId === "string" && persisted.clientId !== ""
        ? persisted.clientId
        : null;
    this.#reconnects = 0;
    this.#connected = false;
    this.#connectedSince = null;
    this.#stopped = false;
    this.#transition("AUTHENTICATING");

    const health = this.checkCookies();
    this.#logger.info(
      {
        userId,
        restored: compatible,
        cookieSource: sourceLabel,
        cookiesValid: health.valid,
        presentCookies: health.present.length,
        earliestExpiryDays: health.earliestExpiryDays,
      },
      "credentials validated",
    );

    if (health.expiringSoon.length > 0 && health.earliestExpiryDays !== null) {
      this.#logger.warn(
        { cookies: health.expiringSoon.join(","), expiresIn: `${health.earliestExpiryDays} days` },
        "Session cookie(s) nearing expiry — automatic refresh is armed",
      );
    }

    // Create a rolling AppState backup whenever persistence is active.
    if (this.#config.persistSession) {
      await this.saveBackup();
    }

    return { userId, restored: compatible, persisted: compatible ? persisted : null };
  }

  /** Evaluates the current cookie jar without making any network calls. */
  checkCookies(): CookieHealthReport {
    const store = this.#cookies;
    if (store === null) {
      return {
        valid: false,
        userId: null,
        present: [],
        missing: [...REQUIRED_COOKIES],
        expired: [],
        expiringSoon: [],
        earliestExpiryAt: null,
        earliestExpiryDays: null,
      };
    }

    const now = Date.now();
    const soonThreshold = now + COOKIE_REFRESH_LEAD_TIME_MS;
    const present: string[] = [];
    const missing: string[] = [];
    const expired: string[] = [];
    const expiringSoon: string[] = [];
    let earliestExpiryAt: number | null = null;

    for (const name of REQUIRED_COOKIES) {
      const value = store.getCookieValue(name);
      if (value === null || value === "") {
        missing.push(name);
        continue;
      }
      present.push(name);
      const expiry = store.getCookieExpiry(name);
      if (expiry !== null) {
        if (earliestExpiryAt === null || expiry < earliestExpiryAt) {
          earliestExpiryAt = expiry;
        }
        if (expiry <= now) {
          expired.push(name);
        } else if (expiry <= soonThreshold) {
          expiringSoon.push(name);
        }
      }
    }

    const userId = store.getCookieValue("c_user");
    const earliestExpiryDays = earliestExpiryAt !== null
      ? Math.max(0, Math.floor((earliestExpiryAt - now) / DAY_MS))
      : null;
    const valid = missing.length === 0 && expired.length === 0 && userId !== null && userId !== "";

    return {
      valid,
      userId,
      present,
      missing,
      expired,
      expiringSoon,
      earliestExpiryAt,
      earliestExpiryDays,
    };
  }

  /** Saves a rolling AppState backup snapshot into storage (keeps last 3). */
  async saveBackup(): Promise<AppStateBackupInfo | null> {
    if (!this.#config.persistSession || this.#cookies === null || this.#userId === "") {
      return null;
    }
    const cookies = this.#cookies.toAppState();
    const snapshot: AppStateBackupSnapshot = {
      userId: this.#userId,
      savedAt: Date.now(),
      cookieCount: cookies.length,
      region: this.#region,
      cookies,
    };
    try {
      const existing = await this.#loadBackupStore();
      const filtered = existing.filter((entry) => entry.userId !== this.#userId).slice(0, MAX_APPSTATE_BACKUPS - 1);
      const sameUserPrev = existing.filter((entry) => entry.userId === this.#userId).slice(0, MAX_APPSTATE_BACKUPS - 1);
      const next = [snapshot, ...sameUserPrev, ...filtered].slice(0, MAX_APPSTATE_BACKUPS * 2);
      await this.#storage.set(STORAGE_KEYS.appstateBackup, {
        version: 1,
        snapshots: next,
      });
      this.#logger.debug(
        { userId: this.#userId, cookieCount: snapshot.cookieCount, snapshots: next.length },
        "saved AppState backup snapshot",
      );
      return {
        userId: snapshot.userId,
        savedAt: snapshot.savedAt,
        cookieCount: snapshot.cookieCount,
        region: snapshot.region,
      };
    } catch (error) {
      this.#logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "failed to write AppState backup snapshot",
      );
      return null;
    }
  }

  /** Lists non-sensitive metadata for stored AppState backup snapshots. */
  async listBackups(): Promise<readonly AppStateBackupInfo[]> {
    const snapshots = await this.#loadBackupStore();
    return snapshots.map(({ userId, savedAt, cookieCount, region }) => ({
      userId,
      savedAt,
      cookieCount,
      region,
    }));
  }

  /** Loads the newest valid AppState backup snapshot (optionally scoped to `userId`). */
  async loadLatestBackup(userId?: string): Promise<AppStateBackupSnapshot | null> {
    const snapshots = await this.#loadBackupStore();
    const match = userId !== undefined && userId !== ""
      ? snapshots.find((s) => s.userId === userId)
      : snapshots[0];
    return match ?? null;
  }

  async #loadBackupStore(): Promise<readonly AppStateBackupSnapshot[]> {
    if (!this.#config.persistSession) {
      return [];
    }
    try {
      const raw = await this.#storage.get<unknown>(STORAGE_KEYS.appstateBackup);
      if (raw === null || raw === undefined) return [];
      const parsed = appStateBackupStoreSchema.safeParse(raw);
      if (!parsed.success) return [];
      return parsed.data.snapshots.map((s) => ({
        userId: s.userId,
        savedAt: s.savedAt,
        cookieCount: s.cookieCount,
        region: s.region,
        cookies: s.cookies as AppStateCookie[],
      }));
    } catch {
      return [];
    }
  }

  /** Attempts to build a valid cookie store from a persisted serialization. */
  #tryRestoreCookies(serialized: SerializedCookieJar, userId: string): CookieStore | null {
    try {
      const store = CookieStore.fromSerialized(serialized, this.#logger);
      if (store.requireAuthenticated() !== userId) {
        return null;
      }
      return store;
    } catch (error) {
      this.#logger.debug(
        { err: error instanceof Error ? error.message : String(error) },
        "persisted cookies are no longer valid; using supplied credentials",
      );
      return null;
    }
  }

  /**
   * Reads the persisted session document. Returns `null` when persistence is
   * disabled or nothing has been saved. Throws `SessionError` when a saved
   * document is present but malformed.
   */
  async loadPersisted(): Promise<PersistedSession | null> {
    if (!this.#config.persistSession) {
      return null;
    }
    let raw: unknown;
    try {
      raw = await this.#storage.get<unknown>(STORAGE_KEYS.session);
    } catch (cause) {
      throw new SessionError("Could not read the persisted session from storage", "SESSION_CORRUPT", {
        cause,
        retryable: true,
      });
    }
    if (raw === null || raw === undefined) {
      return null;
    }
    const parsed = persistedSessionSchema.safeParse(raw);
    if (!parsed.success) {
      throw new SessionError(
        "The persisted session document is malformed — clear it and log in again",
        "SESSION_CORRUPT",
        { context: { issues: parsed.error.issues.map((issue) => issue.message) } },
      );
    }
    const data = parsed.data;
    return {
      version: PERSISTED_VERSION,
      userId: data.userId,
      loginTime: data.loginTime,
      savedAt: data.savedAt,
      lastSeqId: data.lastSeqId,
      syncToken: data.syncToken,
      region: data.region,
      ...(data.deviceId !== undefined ? { deviceId: data.deviceId } : {}),
      ...(data.clientId !== undefined ? { clientId: data.clientId } : {}),
      // The shape was validated structurally; tough-cookie performs the
      // remaining field-level normalization when the jar is constructed.
      cookies: data.cookies as unknown as SerializedCookieJar,
    };
  }

  /** Writes the cookie jar plus current metadata. No-op before login. */
  async persist(): Promise<void> {
    if (!this.#config.persistSession || this.#cookies === null || this.#userId === "") {
      return;
    }
    const document: PersistedSession = {
      version: PERSISTED_VERSION,
      userId: this.#userId,
      loginTime: this.#loginTime,
      savedAt: Date.now(),
      lastSeqId: this.#lastSeqId,
      syncToken: this.#syncToken,
      region: this.#region,
      ...(this.#deviceId !== "" ? { deviceId: this.#deviceId } : {}),
      ...(this.#clientId !== null && this.#clientId !== "" ? { clientId: this.#clientId } : {}),
      cookies: this.#cookies.toSerialized(),
    };
    try {
      await this.#storage.set(STORAGE_KEYS.session, document);
    } catch (error) {
      this.#logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "failed to persist the session",
      );
    }
  }

  /** Deletes the persisted session document, if any. */
  async clearPersisted(): Promise<void> {
    try {
      await this.#storage.delete(STORAGE_KEYS.session);
    } catch (error) {
      this.#logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        "failed to clear the persisted session",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Cursor and region
  // -------------------------------------------------------------------------

  /** Replaces the sync cursor and remembers it for persistence. */
  setCursor(cursor: SessionCursor): void {
    this.#lastSeqId = cursor.lastSeqId;
    this.#syncToken = cursor.syncToken;
  }

  /** Records the edge region learned from a successful connection. */
  setRegion(region: string | null): void {
    this.#region = region;
  }

  /** Records the clientID learned from login so restarts reuse the same device identity. */
  setClientId(clientId: string | null): void {
    this.#clientId = clientId;
  }

  // -------------------------------------------------------------------------
  // State machine
  // -------------------------------------------------------------------------

  /** Enters `ACTIVE` on the first successful connection. */
  markConnectionEstablished(): void {
    this.#connected = true;
    this.#connectedSince = Date.now();
    if (this.#state === "AUTHENTICATING") {
      this.#transition("ACTIVE");
    } else if (this.#state === "RECONNECTING") {
      this.#reconnects += 1;
      this.#transition("ACTIVE");
    }
  }

  /** Records a drop and enters `RECONNECTING` from `ACTIVE`. */
  markConnectionLost(): void {
    this.#connected = false;
    this.#connectedSince = null;
    if (this.#state === "ACTIVE") {
      this.#transition("RECONNECTING");
    }
  }

  /** Begins a voluntary shutdown. */
  markClosing(): void {
    this.#connected = false;
    this.#connectedSince = null;
    if (this.#state !== "CLOSED" && this.#state !== "CLOSING") {
      this.#transition("CLOSING");
    }
  }

  /** Finalizes the session. Safe to call repeatedly. */
  markClosed(): void {
    this.#connected = false;
    this.#connectedSince = null;
    if (this.#state !== "CLOSED") {
      this.#transition("CLOSED");
    }
    this.stopCookieRefresh();
  }

  #transition(next: SessionState): void {
    if (this.#state === next) {
      return;
    }
    const allowed = TRANSITIONS[this.#state];
    if (!allowed.includes(next)) {
      throw new SessionError(
        `Invalid session transition ${this.#state} → ${next}`,
        "SESSION_INVALID_STATE",
        { context: { from: this.#state, to: next } },
      );
    }
    this.#state = next;
    const info = this.getInfo();
    for (const listener of [...this.#listeners]) {
      try {
        listener(next, info);
      } catch (error) {
        this.#logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "session state listener threw",
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Cookie refresh
  // -------------------------------------------------------------------------

  /**
   * Schedules background cookie refresh. `refresh` must perform one
   * authenticated request so Facebook can rotate `xs`/`datr`; the session is
   * persisted after each successful refresh.
   *
   * Refresh runs only while the state is `ACTIVE`/`RECONNECTING`, at most once
   * per check window.
   */
  startCookieRefresh(refresh: () => Promise<void>): void {
    this.#refresher = refresh;
    this.#stopped = false;
    this.#scheduleRefreshCheck(0);
  }

  /** Cancels the refresh timer. */
  stopCookieRefresh(): void {
    this.#stopped = true;
    this.#refresher = null;
    if (this.#refreshTimer !== null) {
      clearTimeout(this.#refreshTimer);
      this.#refreshTimer = null;
    }
  }

  #scheduleRefreshCheck(delayMs: number): void {
    if (this.#stopped || this.#refresher === null) {
      return;
    }
    if (this.#refreshTimer !== null) {
      clearTimeout(this.#refreshTimer);
    }
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null;
      void this.#runRefreshCheck();
    }, Math.max(0, delayMs));
    // Never keep the process alive just to check cookies.
    this.#refreshTimer.unref?.();
  }

  async #runRefreshCheck(): Promise<void> {
    if (this.#stopped || this.#refresher === null) {
      return;
    }
    const expiry = this.#earliestCookieExpiry();
    const now = Date.now();
    const due = expiry !== null && expiry - now <= COOKIE_REFRESH_LEAD_TIME_MS;

    if (due && !this.#refreshing && (this.#state === "ACTIVE" || this.#state === "RECONNECTING")) {
      this.#refreshing = true;
      const refresher = this.#refresher;
      try {
        await refresher();
        await this.persist();
        await this.saveBackup();
        const report = this.checkCookies();
        this.#logger.info(
          {
            expiresAt: report.earliestExpiryAt ?? expiry,
            expiresInDays: report.earliestExpiryDays,
            cookiesValid: report.valid,
          },
          "refreshed session cookies and updated AppState backup",
        );
      } catch (error) {
        this.#logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "background cookie refresh failed; will retry",
        );
      } finally {
        this.#refreshing = false;
      }
    }

    this.#scheduleRefreshCheck(this.#nextRefreshDelay());
  }

  /** Earliest expiry of the cookies the refresh targets. */
  #earliestCookieExpiry(): number | null {
    if (this.#cookies === null) {
      return null;
    }
    let earliest: number | null = null;
    for (const name of ["xs", "datr"] as const) {
      const expiry = this.#cookies.getCookieExpiry(name);
      if (expiry !== null && (earliest === null || expiry < earliest)) {
        earliest = expiry;
      }
    }
    return earliest;
  }

  /** Delay until the next periodic check, capped at the check interval. */
  #nextRefreshDelay(): number {
    const expiry = this.#earliestCookieExpiry();
    if (expiry === null) {
      return COOKIE_REFRESH_CHECK_INTERVAL_MS;
    }
    const untilLead = expiry - Date.now() - COOKIE_REFRESH_LEAD_TIME_MS;
    return Math.min(
      COOKIE_REFRESH_CHECK_INTERVAL_MS,
      Math.max(MIN_REFRESH_DELAY_MS, untilLead),
    );
  }
}

/** Re-exported for callers that build a store from normalized cookies. */
export type { NormalizedCookie };
