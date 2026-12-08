/**
 * Regression tests for MQTT `/t_ms` sync setup & recovery:
 * 1. Awaits topic SUBACK before publishing sync queue creation/diffs.
 * 2. Prevents arming a zombie `/t_ms` watchdog if `/t_ms` already arrived early.
 * 3. Recovers in-place from a stale `syncToken` (`get_diffs` -> `create_queue`) before cycling.
 * 4. Reports the active MQTT edge region accurately on `onSyncEstablished`.
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CookieStore, parseCredentials } from "../src/auth/index.js";
import { resolveConfig } from "../src/config/index.js";
import { DiagnosticsCollector } from "../src/diagnostics/index.js";
import { createRootLogger } from "../src/logger/index.js";
import { GET_DIFFS_TIMEOUT_MS, TMS_TIMEOUT_MS, TOPIC_MS, TOPIC_SYNC_CREATE_QUEUE, TOPIC_SYNC_GET_DIFFS } from "../src/constants.js";

const mockBehavior = {
  autoEmitOnCreateQueue: false,
  autoEmitOnGetDiffs: false,
  delaySuback: false,
};

class FakeMqttClient extends EventEmitter {
  readonly subscribeCalls: string[][] = [];
  readonly publishCalls: Array<{ topic: string; payload: string }> = [];
  ended = false;
  private pendingSubCb: ((err: Error | null) => void) | null = null;

  subscribe(topics: string | string[], _opts: unknown, cb?: (err: Error | null) => void): this {
    const callback = typeof _opts === "function" ? (_opts as (err: Error | null) => void) : cb;
    const list = Array.isArray(topics) ? topics : [topics];
    this.subscribeCalls.push(list);
    if (mockBehavior.delaySuback) {
      this.pendingSubCb = callback ?? null;
    } else {
      callback?.(null);
    }
    return this;
  }

  flushSuback(): void {
    const cb = this.pendingSubCb;
    this.pendingSubCb = null;
    cb?.(null);
  }

  publish(topic: string, payload: string, _opts: unknown, cb?: (err?: Error | null) => void): this {
    const callback = typeof _opts === "function" ? (_opts as (err?: Error | null) => void) : cb;
    this.publishCalls.push({ topic, payload });
    callback?.(null);

    if (
      (topic === TOPIC_SYNC_CREATE_QUEUE && mockBehavior.autoEmitOnCreateQueue) ||
      (topic === TOPIC_SYNC_GET_DIFFS && mockBehavior.autoEmitOnGetDiffs)
    ) {
      this.emit(
        "message",
        TOPIC_MS,
        Buffer.from(JSON.stringify({ syncToken: "fresh-tok", firstDeltaSeqId: 42 })),
      );
    }
    return this;
  }

  unsubscribe(_topics: unknown, cb?: () => void): this {
    cb?.();
    return this;
  }

  end(_force?: boolean, opts?: unknown, cb?: () => void): this {
    const callback = typeof opts === "function" ? (opts as () => void) : cb;
    this.ended = true;
    callback?.();
    this.emit("close");
    return this;
  }
}

const activeClients: FakeMqttClient[] = [];

vi.mock("mqtt", () => ({
  default: {
    connect: vi.fn(() => {
      const client = new FakeMqttClient();
      activeClients.push(client);
      queueMicrotask(() => client.emit("connect"));
      return client;
    }),
  },
}));

const { MqttTransport } = await import("../src/transport/mqtt/index.js");

afterEach(() => {
  vi.useRealTimers();
  activeClients.length = 0;
  mockBehavior.autoEmitOnCreateQueue = false;
  mockBehavior.autoEmitOnGetDiffs = false;
  mockBehavior.delaySuback = false;
});

async function makeTransport(opts: {
  initialCursor?: { lastSeqId?: number | null; syncToken?: string | null };
  region?: string;
} = {}) {
  const cookies = CookieStore.fromCookies(
    await parseCredentials("c_user=100000000000001; xs=mock; datr=mock"),
  );
  const warnings: string[] = [];
  const syncEstablished: Array<{ reconnect: boolean; attempt: number; drained: number; region: string }> = [];
  const transport = new MqttTransport({
    config: resolveConfig({ logLevel: "silent", reconnectDelayMax: 100 }),
    cookies,
    diagnostics: new DiagnosticsCollector(),
    logger: createRootLogger({ level: "silent", transports: [] }),
    userID: "100000000000001",
    region: opts.region,
    chatOn: true,
    initialCursor: opts.initialCursor,
    refetchLastSeqId: async () => 100,
    callbacks: {
      onMessage: () => undefined,
      onSyncEstablished: (info) => {
        syncEstablished.push(info);
      },
      onConnectionLost: () => undefined,
      onReconnectExhausted: () => undefined,
      onSyncUpdate: () => undefined,
      onWarning: (msg) => {
        warnings.push(msg);
      },
    },
  });
  return { transport, warnings, syncEstablished };
}

describe("MqttTransport /t_ms sync reliability", () => {
  it("awaits batch SUBACK (including /t_ms) before publishing create_queue and reports region", async () => {
    vi.useFakeTimers();
    mockBehavior.delaySuback = true;
    mockBehavior.autoEmitOnCreateQueue = true;

    const { transport, syncEstablished, warnings } = await makeTransport({ region: "hkg" });
    await transport.connect();
    await vi.advanceTimersByTimeAsync(1);

    const fake = activeClients[0]!;
    expect(fake.subscribeCalls[0]).toContain(TOPIC_MS);
    // Sync queue must NOT be published before SUBACK completes!
    expect(fake.publishCalls).toHaveLength(0);

    fake.flushSuback();
    await vi.advanceTimersByTimeAsync(1);

    expect(fake.publishCalls[0]?.topic).toBe(TOPIC_SYNC_CREATE_QUEUE);
    expect(syncEstablished).toHaveLength(1);
    expect(syncEstablished[0]?.region).toBe("hkg");

    // Verify no spurious TMS timeout fires once /t_ms already arrived.
    await vi.advanceTimersByTimeAsync(TMS_TIMEOUT_MS + 1_000);
    expect(fake.ended).toBe(false);
    expect(warnings).toHaveLength(0);

    await transport.close();
  });

  it("falls back fast (4s) from silent get_diffs to create_queue while keeping seqId", async () => {
    vi.useFakeTimers();
    mockBehavior.delaySuback = false;
    mockBehavior.autoEmitOnGetDiffs = false;
    mockBehavior.autoEmitOnCreateQueue = true;

    const { transport, syncEstablished, warnings } = await makeTransport({
      region: "prn",
      initialCursor: { lastSeqId: 99, syncToken: "stale-sync-token" },
    });

    await transport.connect();
    await vi.advanceTimersByTimeAsync(1);

    const fake = activeClients[0]!;
    expect(fake.publishCalls[0]?.topic).toBe(TOPIC_SYNC_GET_DIFFS);
    expect(syncEstablished).toHaveLength(0);

    // Advance past GET_DIFFS_TIMEOUT_MS (4s) — recovers immediately before full 15s wait.
    await vi.advanceTimersByTimeAsync(GET_DIFFS_TIMEOUT_MS + 100);

    const createCall = fake.publishCalls.find((c) => c.topic === TOPIC_SYNC_CREATE_QUEUE);
    expect(createCall).toBeDefined();
    expect(JSON.parse(createCall!.payload)).toMatchObject({ initial_titan_sequence_id: 99 });
    expect(fake.ended).toBe(false);
    expect(syncEstablished).toHaveLength(1);
    expect(syncEstablished[0]?.region).toBe("prn");
    expect(warnings).toHaveLength(0);

    await transport.close();
  });

  it("rotates away from an edge region after consecutive rapid disconnects", async () => {
    vi.useFakeTimers();
    mockBehavior.delaySuback = false;
    mockBehavior.autoEmitOnCreateQueue = true;
    mockBehavior.autoEmitOnGetDiffs = true;

    const { transport, syncEstablished } = await makeTransport({ region: "prn" });
    await transport.connect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(syncEstablished[0]?.region).toBe("prn");

    // Simulate two quick drops (< 120s uptime) -> region rotates from prn to pnb.
    activeClients[0]!.emit("close");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(syncEstablished[1]?.region).toBe("prn");

    activeClients[1]!.emit("close");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(syncEstablished[2]?.region).toBe("pnb");

    await transport.close();
  });
});
