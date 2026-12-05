/**
 * MQTT Watchdog (A10)
 *
 * Detects genuinely dead or half-open MQTT connections and triggers clean
 * reconnection.
 *
 * Protocol note:
 * Facebook Messenger only sends `/t_ms` traffic when real deltas occur. An
 * idle account can go hours without `/t_ms` while MQTT `PINGREQ`/`PINGRESP`
 * heartbeats keep the socket healthy. This watchdog therefore treats recent
 * `PINGRESP` / inbound packet activity (`idleTimeoutMs`) as proof of life
 * rather than falsely firing `"No sync messages for <N>s"` on quiet chats.
 */

import type { Logger } from "../logger/index.js";

/** Watchdog configuration */
export interface WatchdogConfig {
  /** Enable watchdog (default: true) */
  readonly enabled: boolean;
  /** Threshold of `/t_ms` quietness combined with missed traffic in ms (default: 90 seconds) */
  readonly syncTimeoutMs: number;
  /** Max time without any MQTT traffic or PINGRESP in ms (default: 180 seconds) */
  readonly idleTimeoutMs: number;
  /** Check interval in ms (default: 15 seconds) */
  readonly checkIntervalMs: number;
}

/** Default watchdog configuration */
export const DEFAULT_WATCHDOG_CONFIG: WatchdogConfig = {
  enabled: true,
  syncTimeoutMs: 90_000,
  idleTimeoutMs: 180_000,
  checkIntervalMs: 15_000,
};

/** Watchdog callbacks */
export interface WatchdogCallbacks {
  /** Called when connection appears genuinely dead/unresponsive */
  onStale: (reason: string) => void;
  /** Called when ping timeout detected */
  onPingTimeout: () => void;
}

/**
 * MQTT Connection Watchdog
 *
 * Monitors socket liveness (PINGRESP + inbound frames) and triggers
 * recovery only when the connection stops answering keepalives.
 */
export class MQTTWatchdog {
  readonly #config: WatchdogConfig;
  readonly #logger: Logger;
  readonly #callbacks: WatchdogCallbacks;

  #timer: NodeJS.Timeout | null = null;
  #lastSyncMs: number = 0;
  #lastAnyMs: number = 0;
  #lastPingMs: number = 0;
  #lastPongMs: number = 0;
  #lastStaleAlertMs: number = 0;
  #running: boolean = false;

  constructor(deps: {
    config?: Partial<WatchdogConfig> | undefined;
    logger: Logger;
    callbacks: WatchdogCallbacks;
  }) {
    this.#config = { ...DEFAULT_WATCHDOG_CONFIG, ...deps.config };
    this.#logger = deps.logger.child({ module: "watchdog" });
    this.#callbacks = deps.callbacks;
  }

  /** Start watchdog monitoring */
  start(): void {
    if (!this.#config.enabled) {
      this.#logger.debug("Watchdog disabled");
      return;
    }

    if (this.#running) {
      return;
    }

    this.#running = true;
    this.recordConnected();
    this.#scheduleCheck();
    this.#logger.info(
      { idleTimeoutMs: this.#config.idleTimeoutMs, checkIntervalMs: this.#config.checkIntervalMs },
      "MQTT watchdog started",
    );
  }

  /** Stop watchdog monitoring */
  stop(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#running = false;
    this.#logger.info("MQTT watchdog stopped");
  }

  /** Resets liveness baselines on initial connect or reconnect. */
  recordConnected(): void {
    const now = Date.now();
    this.#lastSyncMs = now;
    this.#lastAnyMs = now;
    this.#lastPingMs = now;
    this.#lastPongMs = now;
    this.#lastStaleAlertMs = 0;
  }

  /** Record `/t_ms` sync message received */
  recordSyncMessage(): void {
    const now = Date.now();
    this.#lastSyncMs = now;
    this.#lastAnyMs = now;
    this.#lastStaleAlertMs = 0;
  }

  /** Record any MQTT message received */
  recordMessage(): void {
    this.#lastAnyMs = Date.now();
    this.#lastStaleAlertMs = 0;
  }

  /** Record PING sent */
  recordPingSent(): void {
    this.#lastPingMs = Date.now();
  }

  /** Record PONG received (proves the broker connection is alive even on quiet inboxes) */
  recordPongReceived(): void {
    const now = Date.now();
    this.#lastPongMs = now;
    this.#lastAnyMs = now;
    this.#lastStaleAlertMs = 0;
  }

  /** Get time since last sync in ms */
  timeSinceSync(): number {
    return Date.now() - this.#lastSyncMs;
  }

  /** Get time since last inbound frame or PINGRESP in ms */
  timeSinceMessage(): number {
    return Date.now() - this.#lastAnyMs;
  }

  /** Schedule next check */
  #scheduleCheck(): void {
    if (!this.#running) {
      return;
    }

    this.#timer = setTimeout(() => {
      this.#check();
      this.#scheduleCheck();
    }, this.#config.checkIntervalMs);
    this.#timer.unref?.();
  }

  /** Perform health check */
  #check(): void {
    const now = Date.now();
    const sinceAnyMs = now - this.#lastAnyMs;
    const sinceSyncMs = now - this.#lastSyncMs;
    const sincePingMs = now - this.#lastPingMs;

    // 1. Overdue PINGRESP after an outbound PINGREQ
    if (this.#lastPingMs > this.#lastAnyMs && this.#lastPingMs > this.#lastPongMs && sincePingMs > 30_000) {
      if (this.#canAlert(now)) {
        this.#lastStaleAlertMs = now;
        this.#logger.warn({ sincePingMs }, "PINGRESP timeout — connection not responding");
        this.#callbacks.onPingTimeout();
      }
      return;
    }

    // 2. Completely silent socket (neither inbound frames nor PINGRESP within idleTimeoutMs)
    if (sinceAnyMs > this.#config.idleTimeoutMs) {
      if (this.#canAlert(now)) {
        this.#lastStaleAlertMs = now;
        const idleSec = Math.round(sinceAnyMs / 1000);
        this.#logger.warn(
          { sinceAnyMs, sinceSyncMs, idleTimeoutMs: this.#config.idleTimeoutMs },
          `No MQTT traffic or PINGRESP for ${idleSec}s — connection stale`,
        );
        this.#callbacks.onStale(`No MQTT traffic or keepalive pong for ${idleSec}s`);
      }
      return;
    }

    this.#logger.debug(
      {
        sinceSyncSec: Math.round(sinceSyncMs / 1000),
        sinceAnySec: Math.round(sinceAnyMs / 1000),
      },
      "Watchdog check passed",
    );
  }

  #canAlert(now: number): boolean {
    const cooldownMs = Math.max(60_000, Math.floor(this.#config.idleTimeoutMs / 2));
    return this.#lastStaleAlertMs === 0 || now - this.#lastStaleAlertMs >= cooldownMs;
  }

  /** Get watchdog status */
  getStatus(): {
    running: boolean;
    timeSinceSyncMs: number;
    timeSinceMessageMs: number;
    healthy: boolean;
  } {
    const now = Date.now();
    const timeSinceSyncMs = now - this.#lastSyncMs;
    const timeSinceMessageMs = now - this.#lastAnyMs;
    const healthy = this.#running && timeSinceMessageMs < this.#config.idleTimeoutMs;

    return {
      running: this.#running,
      timeSinceSyncMs,
      timeSinceMessageMs,
      healthy,
    };
  }
}
