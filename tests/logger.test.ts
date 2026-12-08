/**
 * Logger tests — the console logger must behave for the library's own
 * child-logger pattern (module-scoped names, level gates, nested children)
 * and must never become the default. No assertions on rendered text —
 * output format is intentionally free to change.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { MessengerClient } from "../src/index.js";
import { createRootLogger, ColorizedDestination } from "../src/index.js";
import { resolveConfig } from "../src/config/index.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const silentOpts = { level: "silent", prettyPrint: false, logFile: null, transports: [] };
const infoOpts = { level: "info", prettyPrint: false, logFile: null, transports: [] };

describe("ConsoleLogger", () => {
  it("is opt-in via the client options and does not throw at construction", () => {
    expect(() => new MessengerClient({ useConsoleLogger: true })).not.toThrow();
  });

  it("writes to console.log when enabled", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const logger = createRootLogger({ ...infoOpts, useConsoleLogger: true });
    logger.warn("test warning");
    expect(spy).toHaveBeenCalled();
  });

  it("stays silent when silent is the level", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const logger = createRootLogger({ ...silentOpts, useConsoleLogger: true });
    logger.warn("hidden");
    logger.error("hidden");
    expect(spy).not.toHaveBeenCalled();
  });

  it("child() returns a working child with a module suffix", () => {
    const logger = createRootLogger({ ...infoOpts, useConsoleLogger: true });
    const child = logger.child({ module: "mqtt" });
    expect(() => child.info("mqtt is up")).not.toThrow();
    expect(() => child.child({ module: "sync" }).debug("nested")).not.toThrow();
  });

  it("success sits between info and warn in the level ladder", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const logger = createRootLogger({ ...infoOpts, useConsoleLogger: true });
    // at info, success must print
    logger.success("ok");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("renders structured context in console mode", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const logger = createRootLogger({ ...infoOpts, useConsoleLogger: true });
    logger.warn({ operation: "cookieRefresh", status: 401 }, "token refresh failed");
    const output = spy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(output).toContain("token refresh failed");
    expect(output).toContain("cookieRefresh");
    expect(output).toContain("401");
  });

  it("does not write via console.log by default (pino path stays pino)", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const logger = createRootLogger(infoOpts);
    logger.warn("should not reach console.log");
    expect(spy).not.toHaveBeenCalled();
  });

  it("the built-in colorizer renders a pino JSON line with colors (no pino-pretty needed)", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({
      level: 30,
      time: Date.now(),
      module: "mqtt",
      msg: "connected",
      region: "hil",
    }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("connected");
    expect(output).toContain("hil");
    expect(output).toContain("[MQTT]"); // module is uppercased in a bracket
    expect(output).toContain("[panindigan-automate]");
    expect(output).toContain("\x1b["); // ANSI color codes present
  });

  it("fans out to both pretty and custom transports (multi-destination fix)", () => {
    const lines: string[] = [];
    const transport = { write: (line: string) => { lines.push(line); } };
    const logger = createRootLogger({ ...infoOpts, prettyPrint: true, transports: [transport] });
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    logger.info("fanned out");
    expect(lines.some((line) => line.includes("fanned out"))).toBe(true);
    expect(spy.mock.calls.map((c) => String(c[0])).join("")).toContain("fanned out");
  });

  it("emits real success/verbose/trace levels through native structured logger", () => {
    const lines: string[] = [];
    const transport = { write: (line: string) => { lines.push(line); } };
    const logger = createRootLogger({
      level: "trace",
      prettyPrint: false,
      logFile: null,
      transports: [transport],
    });
    logger.success("ok");
    logger.verbose("detail");
    logger.trace("deep");
    const records = lines
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { level: number; msg: string });
    expect(records.find((r) => r.msg === "ok")?.level).toBe(35);
    expect(records.find((r) => r.msg === "detail")?.level).toBe(15);
    expect(records.find((r) => r.msg === "deep")?.level).toBe(10);
  });

  it("redacts session secrets and serializes Error objects cleanly", () => {
    const lines: string[] = [];
    const logger = createRootLogger({
      level: "trace",
      prettyPrint: false,
      logFile: null,
      transports: [{ write: (line) => { lines.push(line); } }],
    });
    const boom = new Error("transport exploded");
    logger.error({ xs: "secret-xs", fb_dtsg: "secret-dtsg", err: boom }, "request failed");
    const rec = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(rec["xs"]).toBe("[REDACTED]");
    expect(rec["fb_dtsg"]).toBe("[REDACTED]");
    expect((rec["err"] as Record<string, unknown>)["message"]).toBe("transport exploded");
  });
});

describe("Professional logging is the default on any host", () => {
  it("defaults to colorized output, not raw JSON", () => {
    expect(resolveConfig().prettyPrint).toBe(true);
  });

  it("keeps raw JSON available as an explicit opt-out", () => {
    expect(resolveConfig({ prettyPrint: false }).prettyPrint).toBe(false);
  });

  it("renders pino's ISO timestamp as a 12-hour clock with AM/PM", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({ level: 30, time: "2026-11-20T02:20:03.670Z", module: "mqtt", msg: "connected" }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("10:20:03 AM");
  });

  it("renders colored icons and labels in the standardized format for every level", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    const cases: Array<[number, string, string]> = [
      [60, "✖", "FATAL"],
      [50, "✖", "ERROR"],
      [40, "⚠", "WARN"],
      [35, "✓", "OK"],
      [30, "ℹ", "INFO"],
      [20, "●", "DEBUG"],
      [10, "›", "TRACE"],
    ];
    for (const [level, icon, label] of cases) {
      spy.mockClear();
      dest.write(JSON.stringify({ level, time: "2026-11-20T12:11:41.000Z", module: "mqtt", msg: "event" }) + "\n");
      const output = spy.mock.calls.map((call) => String(call[0])).join("");
      expect(output).toContain(icon);
      expect(output).toContain(label);
      expect(output).toContain("\x1b[");
      expect(output.replace(/\x1b\[[0-9;]*m/g, "")).toMatch(/\d{2}:\d{2}:\d{2} (AM|PM)/);
      expect(output).toContain("[panindigan-automate]");
      expect(output).toContain("[MQTT]");
      expect(output).not.toContain('"level"');
    }
  });

  it("renders complete error stack traces on following lines", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({
      level: 50,
      time: "2026-11-20T12:11:43.000Z",
      module: "mqtt",
      msg: "MQTT connection failed",
      err: { type: "Error", message: "boom", stack: "Error: boom\n    at dial (file:///app/mqtt.js:10:5)\n    at main (file:///app/main.js:2:1)" },
    }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("MQTT connection failed");
    expect(output).toContain("at dial (file:///app/mqtt.js:10:5)");
    expect(output).toContain("at main (file:///app/main.js:2:1)");
    expect(output).not.toContain('"stack"');
  });

  it("renders framed lifecycle panels with colored labels and values", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({
      level: 30,
      time: "2026-11-20T02:20:03.670Z",
      module: "mqtt",
      msg: "MQTT connection established",
      panel: {
        title: "MQTT CONNECTED",
        tone: "success",
        rows: [["Region", "hil"], ["Auto-reconnect", "Enabled"]],
        footer: "panindigan-automate",
      },
    }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("MQTT CONNECTED");
    expect(output).toContain("╔");
    expect(output).toContain("╚");
    expect(output).toContain("Region");
    expect(output).toContain("hil");
    expect(output).toContain("\x1b[");
  });

  it("renders pino Error objects as one readable err= field", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({
      level: 40,
      time: Date.now(),
      module: "mqtt",
      msg: "MQTT client error",
      err: { type: "Error", message: "Invalid header flag bits, must be 0x0 for puback packet" },
    }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain("Invalid header flag bits");
    expect(output).not.toContain('"type":"Error"');
  });

  it("keeps string err fields (used by MQTT error logs)", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dest = new ColorizedDestination();
    dest.write(JSON.stringify({
      level: 40,
      time: "2026-11-20T12:11:56.000Z",
      module: "mqtt",
      msg: "MQTT client error",
      err: "Invalid header flag bits, must be 0x0 for puback packet",
      subProtocol: "mqttv3.1",
    }) + "\n");
    const output = spy.mock.calls.map((call) => String(call[0])).join("");
    const plain = output.replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("Invalid header flag bits");
    expect(plain).toContain("subProtocol=mqttv3.1");
  });

  it("ignores a stale PANINDIGAN_PRETTY_PRINT=false on production hosts", () => {
    vi.stubEnv("PANINDIGAN_PRETTY_PRINT", "false");
    expect(resolveConfig().prettyPrint).toBe(true);
  });

  it("supports the conventional LOG_LEVEL environment variable", () => {
    vi.stubEnv("LOG_LEVEL", "debug");
    expect(resolveConfig().logLevel).toBe("debug");
  });

  it("ignores PANINDIGAN_JSON_LOGS=true so stdout never falls back to plain JSON", () => {
    vi.stubEnv("PANINDIGAN_JSON_LOGS", "true");
    expect(resolveConfig().prettyPrint).toBe(true);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logger = createRootLogger({
      level: "info",
      prettyPrint: false,
      logFile: null,
      transports: [],
    });
    logger.info("always colored");
    const output = spy.mock.calls.map((c) => String(c[0])).join("");
    expect(output).toContain("always colored");
    expect(output).toContain("\x1b[");
    expect(output).not.toContain('"level":30');
  });

  it("renders colorized stdout even when legacy callers pass prettyPrint: false", () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const logger = createRootLogger({
      level: "info",
      prettyPrint: false,
      logFile: null,
      transports: [],
    });
    logger.info("hello render");
    const output = spy.mock.calls.map((c) => String(c[0])).join("");
    expect(output).toContain("hello render");
    expect(output).toContain("\x1b[");
    expect(output).not.toContain('"level":30');
  });
});
