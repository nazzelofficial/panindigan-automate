/**
 * Logging.
 *
 * Structured JSON on stdout by default, one child logger per module, and
 * secret redaction enabled at every level. Cookie values, tokens, and
 * credentials are censored before anything is written, so production logs
 * can be shipped to an aggregator unmodified.
 */

import winston from "winston";
import fs from "node:fs";
import path from "node:path";
import { LIBRARY_NAME } from "../constants.js";

/** Logger type used throughout the library. */
export interface Logger {
  level: string;
  info: (...args: unknown[]) => unknown;
  warn: (...args: unknown[]) => unknown;
  error: (...args: unknown[]) => unknown;
  debug: (...args: unknown[]) => unknown;
  trace: (...args: unknown[]) => unknown;
  fatal: (...args: unknown[]) => unknown;
  child: (bindings: Record<string, unknown>) => Logger;
  [key: string]: unknown;
}

/** Log level type */
export type LogLevel = "silent" | "fatal" | "error" | "warn" | "info" | "success" | "debug" | "verbose" | "trace";

/**
 * A custom log transport. Implementations receive one complete JSON line
 * (including the trailing newline) per log record.
 */
export interface LogTransport {
  /** Write one serialized log record. */
  write(line: string): void;
}

export interface LoggerOptions {
  /** `trace` through `fatal`, or `silent`. */
  level: string;
  /** Pretty-print to stdout. Ignored unless `pino-pretty` is installed. */
  prettyPrint: boolean;
  /** File path to write logs to, appended, created if missing. */
  logFile: string | null;
  /** Additional custom transports receiving every record. */
  transports: readonly LogTransport[];
  /** Use the console logger instead of pino (default: false). */
  useConsoleLogger?: boolean;
}

// ============================================================================
// Console Logger
// ============================================================================

/** Modern color palette */
const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",

  // Primary palette
  primary: "\x1b[38;5;39m",
  success: "\x1b[38;5;46m",
  warning: "\x1b[38;5;226m",
  error: "\x1b[38;5;196m",
  info: "\x1b[38;5;51m",

  // Accent colors
  purple: "\x1b[38;5;141m",
  pink: "\x1b[38;5;213m",
  orange: "\x1b[38;5;214m",
  lime: "\x1b[38;5;154m",

  // Gray scale
  gray: "\x1b[38;5;242m",
  darkGray: "\x1b[38;5;238m",
  lightGray: "\x1b[38;5;250m",
  message: "\x1b[38;5;189m", // soft lavender — log message text
  link: "\x1b[38;5;45m", // cyan — URLs in panels

  // Backgrounds
  bgSuccess: "\x1b[48;5;46m",
  bgError: "\x1b[48;5;196m",
  bgWarning: "\x1b[48;5;226m",
  bgInfo: "\x1b[48;5;51m",
} as const;

/** Box drawing */
const box = {
  tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│",
  htl: "┏", htr: "┓", hbl: "┗", hbr: "┛", hh: "━", hv: "┃",
  dtl: "╔", dtr: "╗", dbl: "╚", dbr: "╝", dh: "═", dv: "║",
  cross: "┼", tee: "├", vl: "┤", th: "┬", bh: "┴",
} as const;

/** Icons */
const icons = {
  check: "✓", cross: "✗", arrow: "→", arrowLeft: "←", dot: "●", circle: "○",
  square: "■", star: "★", heart: "♥", info: "ℹ", warn: "⚠", error: "✖",
  success: "✔", rocket: "🚀", lock: "🔐",
} as const;

const spinners = {
  dots: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

function timestamp(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60000)}m ${((ms % 60000) / 1000).toFixed(0)}s`;
}

/**
 * Console Logger — implements a compatible subset of `pino.Logger`.
 *
 * Notes for callers:
 * - `child({ module: "name" })` returns a new child with the module suffix —
 *   the module name is included in output (e.g. `panindigan-automate:session`).
 * - No secret redaction is applied here, ever. Use the default pino logger
 *   for production and aggregators.
 */
const LEVEL_VALUES: Record<LogLevel, number> = {
  silent: Number.POSITIVE_INFINITY,
  fatal: 60,
  error: 50,
  warn: 40,
  info: 30,
  success: 35,
  debug: 20,
  verbose: 15,
  trace: 10,
};

class ConsoleLogger {
  private readonly _level: LogLevel;
  private readonly name: string;
  level: string;
  levelVal: number;
  readonly levels = {
    values: LEVEL_VALUES,
    labels: {
      10: "trace",
      15: "verbose",
      20: "debug",
      30: "info",
      35: "success",
      40: "warn",
      50: "error",
      60: "fatal",
    },
  } as const;

  private can(level: LogLevel): boolean {
    return LEVEL_VALUES[level] >= LEVEL_VALUES[this._level];
  }

  constructor(name: string, level: LogLevel = "info") {
    this.name = name;
    this._level = level;
    this.level = level;
    this.levelVal = LEVEL_VALUES[level] ?? LEVEL_VALUES.info;
  }

  startupBanner(version: string): void {
    const w = 70;
    console.log(`\n${colors.primary}${box.dtl}${box.dh.repeat(w)}${box.dtr}${colors.reset}`);
    console.log(`${colors.primary}${box.dv}${colors.reset}${" ".repeat(w)}${colors.primary}${box.dv}${colors.reset}`);
    const title = "PANINDIGAN AUTOMATE", tp = Math.floor((w - title.length) / 2);
    console.log(`${colors.primary}${box.dv}${colors.reset}${" ".repeat(tp)}${colors.bold}${colors.success}${title}${colors.reset}${" ".repeat(w - tp - title.length)}${colors.primary}${box.dv}${colors.reset}`);
    const ver = `v${version}`, vp = Math.floor((w - ver.length) / 2);
    console.log(`${colors.primary}${box.dv}${colors.reset}${" ".repeat(vp)}${colors.dim}${ver}${colors.reset}${" ".repeat(w - vp - ver.length)}${colors.primary}${box.dv}${colors.reset}`);
    console.log(`${colors.primary}${box.dv}${colors.reset}${" ".repeat(w)}${colors.primary}${box.dv}${colors.reset}`);
    console.log(`${colors.primary}${box.dbl}${box.dh.repeat(w)}${box.dbr}${colors.reset}\n`);
  }

  features(items: Array<{ name: string; status: "enabled" | "disabled" | "ready" }>): void {
    this.section("FEATURES", colors.purple);
    items.forEach((i) => {
      const icon = (i.status === "enabled" || i.status === "ready")
        ? `${colors.success}${icons.check}${colors.reset}`
        : `${colors.gray}${icons.circle}${colors.reset}`;
      const sc = (i.status === "enabled" || i.status === "ready") ? colors.success : colors.gray;
      console.log(`  ${icon} ${colors.bold}${i.name.padEnd(30)}${colors.reset} ${sc}${i.status.toUpperCase()}${colors.reset}`);
    });
    console.log("");
  }

  section(title: string, color: string = colors.primary): void {
    console.log(`${color}${box.htl}${box.hh.repeat(68)}${box.htr}${colors.reset}`);
    console.log(`${color}${box.hv}${colors.reset} ${colors.bold}${title}${colors.reset}`);
    console.log(`${color}${box.hbl}${box.hh.repeat(68)}${box.hbr}${colors.reset}`);
  }

  progress(current: number, total: number, label: string): void {
    const p = total > 0 ? Math.floor((current / total) * 100) : 0;
    const f = Math.floor(p / 2), e = 50 - f;
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.info}${icons.arrow}${colors.reset} ${colors.success}${"█".repeat(f)}${colors.reset}${colors.darkGray}${"░".repeat(e)}${colors.reset} ${colors.bold}${p}%${colors.reset} ${colors.dim}${label}${colors.reset}`);
  }

  status(label: string, value: string, type: "success" | "error" | "warning" | "info" = "info"): void {
    const bc = {
      success: `${colors.bgSuccess}${colors.bold}\x1b[30m`,
      error: `${colors.bgError}${colors.bold}\x1b[30m`,
      warning: `${colors.bgWarning}${colors.bold}\x1b[30m`,
      info: `${colors.bgInfo}${colors.bold}\x1b[30m`,
    };
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.bold}${label}:${colors.reset} ${bc[type]} ${value} ${colors.reset}`);
  }

  metric(label: string, value: string | number, unit?: string): void {
    const dv = typeof value === "number" ? value.toLocaleString() : value;
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.primary}${icons.dot}${colors.reset} ${colors.dim}${label}:${colors.reset} ${colors.bold}${dv}${unit ? colors.dim + unit : ""}${colors.reset}`);
  }

  connecting(service: string, region?: string): void {
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.warning}${spinners.dots[0]}${colors.reset} ${colors.bold}Connecting to ${service}${colors.reset}${region ? colors.dim + " [" + region + "]" + colors.reset : ""}`);
  }

  connected(service: string, duration?: number): void {
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.success}${icons.check}${colors.reset} ${colors.bold}${service} connected${colors.reset}${duration ? colors.dim + " (" + formatDuration(duration) + ")" + colors.reset : ""}`);
  }

  messageIn(from: string, text: string, isGroup: boolean = false): void {
    const pfx = isGroup
      ? `${colors.purple}${icons.square}${colors.reset}`
      : `${colors.pink}${icons.heart}${colors.reset}`;
    const prv = text.length > 50 ? text.slice(0, 50) + "..." : text;
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.lime}${icons.arrowLeft}${colors.reset} ${pfx} ${colors.bold}${from}${colors.reset} ${colors.dim}${prv}${colors.reset}`);
  }

  messageOut(to: string, text: string): void {
    const prv = text.length > 50 ? text.slice(0, 50) + "..." : text;
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.primary}${icons.arrow}${colors.reset} ${colors.bold}${to}${colors.reset} ${colors.dim}${prv}${colors.reset}`);
  }

  silent(): void {}

  /** Renders structured context so console mode keeps the diagnostic fields. */
  #contextSuffix(msg: string | Record<string, unknown>, message: string | undefined): string {
    if (typeof msg !== "object" || msg === null) {
      return message === undefined ? "" : ` ${message}`;
    }
    const text = safeStringify(msg);
    return text.length > 600 ? `${text.slice(0, 597)}...` : ` ${text}`;
  }

  fatal(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("fatal")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Fatal");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.error}${icons.error} FATAL${colors.reset}   ${colors.bold}${txt}${colors.reset}`);
    if (typeof msg === "object") console.log(`${colors.dim}${JSON.stringify(msg, null, 2)}${colors.reset}`);
  }

  error(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("error")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Error");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.error}${icons.error} ERROR${colors.reset}   ${colors.bold}${txt}${colors.reset}`);
    if (typeof msg === "object") console.log(`${colors.dim}${JSON.stringify(msg, null, 2)}${colors.reset}`);
  }

  warn(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("warn")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Warning");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.warning}${icons.warn} WARN${colors.reset}    ${colors.bold}${txt}${colors.reset}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  info(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("info")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Info");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.info}${icons.info} INFO${colors.reset}    ${txt}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  success(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("success")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Success");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.success}${icons.success} SUCCESS${colors.reset} ${colors.bold}${txt}${colors.reset}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  debug(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("debug")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Debug");
    console.log(`${colors.darkGray}[${timestamp()}] ${icons.dot} DEBUG   ${txt}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  verbose(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("verbose")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Verbose");
    console.log(`${colors.gray}[${timestamp()}] ${icons.arrow} VERBOSE ${txt}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  trace(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("trace")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Trace");
    console.log(`${colors.dim}[${timestamp()}] » TRACE   ${txt}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  child(bindings?: Record<string, unknown>): ConsoleLogger {
    const module = typeof bindings?.["module"] === "string" ? bindings["module"] : undefined;
    const plugin = typeof bindings?.["plugin"] === "string" ? bindings["plugin"] : undefined;
    const suffix = module ?? plugin;
    return new ConsoleLogger(suffix ? `${this.name}:${suffix}` : this.name, this._level);
  }

  flush(): void {}
}

// ============================================================================
// Pino Logger
// ============================================================================

const REDACT_PATHS: readonly string[] = [
  "cookies", "appState", "appstate", "credentials", "credentialInput", "jar",
  "*.cookies", "*.appState", "*.appstate", "*.credentials", "*.credentialInput", "*.jar",
  "fb_dtsg", "*.fb_dtsg", "fbDtsg", "*.fbDtsg", "ttstamp", "*.ttstamp",
  "jazoest", "*.jazoest", "token", "*.token", "syncToken", "*.syncToken",
  "xs", "*.xs", "datr", "*.datr", "c_user", "*.c_user",
  "password", "*.password", "mqttUsername", "*.mqttUsername", "cookieHeader", "*.cookieHeader",
];

class MultiDestination {
  readonly #transports: readonly LogTransport[];
  constructor(transports: readonly LogTransport[]) { this.#transports = transports; }
  write(line: string): void {
    for (const t of this.#transports) {
      try { t.write(line); } catch {}
    }
  }
}

/** JSON.stringify that never throws on circular or exotic context values. */
function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (item !== null && typeof item === "object") {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    }) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * A framed status block attached to a log record through the `panel` field.
 * JSON transports still receive the ordinary record; only the colorized
 * destination renders it as a box.
 */
export interface LogPanel {
  readonly title: string;
  readonly tone?: "success" | "info" | "warning" | "danger";
  readonly rows: ReadonlyArray<readonly [string, string | number | boolean | null]>;
  readonly footer?: string;
}

/** Semantic coloring so values read at a glance (green = good, yellow = number). */
function colorValue(value: unknown): string {
  if (typeof value === "boolean") return value ? colors.success : colors.error;
  if (typeof value === "number") return colors.warning;
  const text = String(value ?? "—");
  if (/^(true|enabled|connected|ready|active|ok|yes|closed)$/i.test(text)) return colors.success;
  if (/^(false|disabled|halted|down|no)$/i.test(text)) return colors.error;
  if (/^(https?:\/\/|wss?:\/\/|github\.com\/)/i.test(text)) return colors.link;
  return colors.pink;
}

const LEVEL_STYLE: Record<number, { icon: string; iconColor: string; label: string; labelColor: string }> = {
  60: { icon: "✖", iconColor: colors.error, label: "FATAL", labelColor: colors.error },
  50: { icon: "✖", iconColor: colors.error, label: "ERROR", labelColor: colors.error },
  40: { icon: "⚠", iconColor: colors.warning, label: "WARN", labelColor: colors.warning },
  35: { icon: "✓", iconColor: colors.success, label: "OK", labelColor: colors.success },
  30: { icon: "ℹ", iconColor: colors.info, label: "INFO", labelColor: colors.info },
  20: { icon: "●", iconColor: colors.purple, label: "DEBUG", labelColor: colors.gray },
  10: { icon: "›", iconColor: colors.darkGray, label: "TRACE", labelColor: colors.darkGray },
};

/** Pino's ISO timestamp -> `12:11:41 PM` (12-hour clock, always readable). */
function formatClock(rawTime: unknown): string {
  const date = typeof rawTime === "number" || typeof rawTime === "string" ? new Date(rawTime) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  const hours24 = date.getHours();
  const hours = hours24 % 12 || 12;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(hours)}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${hours24 >= 12 ? "PM" : "AM"}`;
}

/**
 * Built-in colorized destination for pino's JSON lines.
 *
 * This is the DEFAULT stdout destination on every host — no external
 * dependency, no TTY requirement, no pino-pretty needed. pino still applies
 * redaction BEFORE handing us the line, so secrets never reach the formatter.
 * Set `prettyPrint: false` for machine-parsed JSON (log aggregators).
 */
export class ColorizedDestination {
  write(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      process.stdout.write(line);
      return;
    }

    const level = typeof record["level"] === "number" ? record["level"] : 30;
    const style = LEVEL_STYLE[level] ?? { icon: "•", iconColor: colors.info, label: "LOG", labelColor: colors.info };

    const panel = record["panel"];
    if (panel !== null && typeof panel === "object" && typeof (panel as LogPanel).title === "string") {
      process.stdout.write(this.#renderPanel(panel as LogPanel));
      return;
    }

    const clock = formatClock(record["time"]);
    const app = typeof record["library"] === "string"
      ? record["library"]
      : typeof record["name"] === "string" ? record["name"] : LIBRARY_NAME;
    const moduleName = typeof record["module"] === "string" ? record["module"].toUpperCase() : undefined;
    const err = record["err"];
    const errObject = err !== null && typeof err === "object" ? (err as Record<string, unknown>) : null;
    let msg = typeof record["msg"] === "string" ? record["msg"] : "";
    if (msg === "" && errObject !== null && typeof errObject["message"] === "string") {
      msg = errObject["message"];
    }

    const reserved = new Set([
      "level", "time", "msg", "name", "library", "pid", "hostname", "module", "panel", "err",
    ]);
    const context = Object.entries(record).filter(([key]) => !reserved.has(key));

    const parts = [
      `${colors.darkGray}${clock}${colors.reset}`,
      `${style.iconColor}${style.icon}${colors.reset} ${colors.bold}${style.labelColor}${style.label.padEnd(6)}${colors.reset}`,
      `${colors.gray}[${app}]${colors.reset}`,
      moduleName ? `${colors.purple}[${moduleName}]${colors.reset}` : "",
      msg === "" ? "" : `${colors.message}${msg}${colors.reset}`,
    ].filter((part): part is string => part !== "");

    // Two spaces after the clock, single spaces between the remaining fields.
    let out = parts.length > 0 ? `${parts[0]}  ${parts.slice(1).join(" ")}` : "";
    if (typeof err === "string") {
      // MQTT errors are logged as `{ err: message }` strings — never drop them.
      out += `  ${colors.dim}err${colors.reset}=${colors.error}${err}${colors.reset}`;
    } else if (errObject !== null) {
      const text = typeof errObject["message"] === "string" ? errObject["message"] : safeStringify(errObject);
      const code = typeof errObject["code"] === "string" ? ` (${errObject["code"]})` : "";
      out += `  ${colors.dim}err${colors.reset}=${colors.error}${text}${code}${colors.reset}`;
    }
    if (context.length > 0) {
      const details = context
        .map(([key, value]) => {
          const text = typeof value === "string" ? value : safeStringify(value);
          const short = text.length > 200 ? `${text.slice(0, 197)}...` : text;
          return `${colors.dim}${key}${colors.reset}=${colorValue(value)}${short}${colors.reset}`;
        })
        .join(`${colors.darkGray} · ${colors.reset}`);
      out += `  ${colors.darkGray}${details}${colors.reset}`;
    }
    process.stdout.write(`${out}\n`);

    // Complete stack traces on following lines — never truncated, never JSON.
    if (errObject !== null && typeof errObject["stack"] === "string") {
      for (const line of errObject["stack"].split("\n")) {
        process.stdout.write(`${colors.dim}    ${line}${colors.reset}\n`);
      }
    }
  }

  /** Renders a framed panel with a cyan border and semantically colored values. */
  #renderPanel(panel: LogPanel): string {
    const tones = {
      success: { icon: "✓", color: colors.success },
      info: { icon: "ℹ", color: colors.info },
      warning: { icon: "⚠", color: colors.warning },
      danger: { icon: "✖", color: colors.error },
    } as const;
    const tone = tones[panel.tone ?? "info"];
    const rows = Array.isArray(panel.rows) ? panel.rows : [];
    const labelWidth = Math.max(12, ...rows.map(([label]) => String(label).length));
    // Grow the box for long values such as the WebSocket URL instead of
    // letting them spill past the right border.
    const longest = Math.max(
      panel.title.length + 6,
      (panel.footer?.length ?? 0) + 4,
      ...rows.map(([label, value]) => labelWidth + String(value ?? "").length + 8),
    );
    const width = Math.min(Math.max(58, longest), 110);

    const edge = (left: string, fill: string, right: string): string =>
      `${colors.link}${left}${fill.repeat(width - 2)}${right}${colors.reset}\n`;
    const bordered = (content: string): string =>
      `${colors.link}║${colors.reset}${content}${" ".repeat(Math.max(0, width - 2 - visibleLength(content)))}${colors.link}║${colors.reset}\n`;

    let out = edge("╔", "═", "╗");
    const heading = `  ${tone.icon} ${panel.title}`;
    out += bordered(`${tone.color}${colors.bold}${heading}${colors.reset}`);
    out += edge("╠", "═", "╣");
    for (const [label, value] of rows) {
      const key = String(label);
      const text = value === null ? "—" : String(value);
      out += bordered(
        `  ${colors.lightGray}${key.padEnd(labelWidth)}${colors.reset}  ${colorValue(value)}${text}${colors.reset}`,
      );
    }
    if (typeof panel.footer === "string" && panel.footer !== "") {
      out += edge("╠", "═", "╣");
      out += bordered(`  ${colors.link}${panel.footer}${colors.reset}`);
    }
    out += edge("╚", "═", "╝");
    return out;
  }
}

/** Visible length of a string containing ANSI escape codes. */
function visibleLength(text: string): number {
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => redactSensitive(v, seen));
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (REDACT_PATHS.some((p) => p.replace(/^\*\./, "").toLowerCase() === lk)) out[k] = "[REDACTED]";
      else out[k] = redactSensitive(v, seen);
    }
    return out;
  }
  return value;
}

function wrapWinston(logger: winston.Logger): Logger {
  const call = (level: string, args: unknown[]): Logger => {
    if (args.length === 1) {
      const [a] = args;
      if (typeof a === "string") logger.log(level, a);
      else if (a && typeof a === "object") logger.log(level, a as Record<string, unknown>);
      else logger.log(level, String(a));
    } else if (args.length >= 2) {
      const [a, b] = args;
      if (a && typeof a === "object" && typeof b === "string") logger.log(level, b, a as Record<string, unknown>);
      else logger.log(level, String(a), b as any);
    } else logger.log(level, "");
    return api;
  };
  const api: Logger = {
    get level() { return logger.level; },
    set level(v: string) { logger.level = v; },
    info: (...args) => call("info", args),
    warn: (...args) => call("warn", args),
    error: (...args) => call("error", args),
    debug: (...args) => call("debug", args),
    trace: (...args) => call("trace", args),
    fatal: (...args) => call("fatal", args),
    success: (...args: unknown[]) => call("success", args),
    verbose: (...args: unknown[]) => call("verbose", args),
    child: (bindings) => wrapWinston(logger.child(bindings)),
  };
  return api;
}

export function createRootLogger(options: LoggerOptions): Logger {
  if (options.useConsoleLogger) {
    return new ConsoleLogger(LIBRARY_NAME, options.level as LogLevel) as unknown as Logger;
  }

  const dests: { write: (line: string) => void }[] = [];
  if (options.prettyPrint) dests.push(new ColorizedDestination());
  if (options.logFile) {
    fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
    const stream = fs.createWriteStream(options.logFile, { flags: "a" });
    let streamFailed = false;
    // A WriteStream error (EISDIR/ENOSPC/EACCES) is an async event. Without a
    // listener Node treats it as uncaught and crashes the process — logging
    // must never take down the bot.
    stream.on("error", (error: NodeJS.ErrnoException) => {
      streamFailed = true;
      process.stderr.write(`[panindigan-automate] log file write failed: ${error.message}\n`);
    });
    dests.push({
      write: (line: string) => {
        if (streamFailed) return;
        stream.write(line.endsWith("\n") ? line : line + "\n");
      },
    });
  }
  if (dests.length === 0 && options.transports.length === 0) dests.push({ write: (line: string) => process.stdout.write(line.endsWith("\n") ? line : line + "\n") });
  if (options.transports.length > 0) dests.push(new MultiDestination(options.transports));
  const dest = dests.length === 1 ? dests[0]! : new MultiDestination(dests);

  const levelMap: Record<string, string> = { silent: "fatal" };
  const mappedLevel = levelMap[options.level] ?? options.level;
  const base = winston.createLogger({
    // `success`/`verbose`/`trace` are real levels so their renderer styles are reachable.
    levels: { fatal: 0, error: 1, warn: 2, success: 3, info: 4, debug: 5, verbose: 6, trace: 7 },
    level: options.level === "silent" ? "fatal" : mappedLevel,
    silent: options.level === "silent",
    defaultMeta: { library: LIBRARY_NAME },
    format: winston.format.combine(
      winston.format.timestamp(),
      winston.format.printf((info) => {
        const { timestamp, level, message, ...rest } = info as Record<string, unknown>;
        const meta = redactSensitive(rest) as Record<string, unknown>;
        const lvl = typeof level === "string" ? level : "info";
        const levelNum: Record<string, number> = {
          fatal: 60, error: 50, warn: 40, success: 35, info: 30, debug: 20, verbose: 15, trace: 10,
        };
        const rec = {
          time: typeof timestamp === "string" ? Date.parse(timestamp) : Date.now(),
          level: levelNum[lvl] ?? 30,
          msg: typeof message === "string" ? message : String(message ?? ""),
          ...meta,
        };
        const line = JSON.stringify(rec);
        dest.write(line + "\n");
        return "";
      }),
    ),
    transports: [new winston.transports.Console({ silent: true })],
  });
  return wrapWinston(base);
}
