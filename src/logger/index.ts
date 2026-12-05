/**
 * Structured logging subsystem (zero external logger dependencies).
 *
 * Emits structured JSON records to configured transports (pretty colorized
 * terminal formatting by default, or machine-readable JSON when `prettyPrint`
 * is `false`), with child-logger bindings, secret redaction at every level,
 * complete Error serialization, and framed lifecycle panels.
 */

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
  success?: (...args: unknown[]) => unknown;
  verbose?: (...args: unknown[]) => unknown;
  child: (bindings: Record<string, unknown>) => Logger;
  [key: string]: unknown;
}

/** Log level type. */
export type LogLevel = "silent" | "fatal" | "error" | "warn" | "success" | "info" | "debug" | "verbose" | "trace";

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
  /** Pretty-print to stdout using the built-in colorizer. */
  prettyPrint: boolean;
  /** File path to write JSON log records to, appended, created if missing. */
  logFile: string | null;
  /** Additional custom transports receiving every JSON record. */
  transports: readonly LogTransport[];
  /** Use the legacy direct console logger instead of the structured pipeline (default: false). */
  useConsoleLogger?: boolean;
}

// ============================================================================
// Color Palette & Formatting Primitives
// ============================================================================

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
  teal: "\x1b[38;5;44m",

  // Gray scale
  gray: "\x1b[38;5;244m",
  darkGray: "\x1b[38;5;239m",
  lightGray: "\x1b[38;5;250m",
  message: "\x1b[38;5;189m",
  link: "\x1b[38;5;45m",

  // Backgrounds
  bgSuccess: "\x1b[48;5;46m",
  bgError: "\x1b[48;5;196m",
  bgWarning: "\x1b[48;5;226m",
  bgInfo: "\x1b[48;5;51m",
} as const;

const box = {
  tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│",
  htl: "┏", htr: "┓", hbl: "┗", hbr: "┛", hh: "━", hv: "┃",
  dtl: "╔", dtr: "╗", dbl: "╚", dbr: "╝", dh: "═", dv: "║",
} as const;

const icons = {
  check: "✓", cross: "✗", arrow: "→", arrowLeft: "←", dot: "●", circle: "○",
  square: "■", heart: "♥", info: "ℹ", warn: "⚠", error: "✖",
  success: "✔",
} as const;

const spinners = {
  dots: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

const LEVEL_VALUES: Record<LogLevel, number> = {
  silent: Number.POSITIVE_INFINITY,
  fatal: 60,
  error: 50,
  warn: 40,
  success: 35,
  info: 30,
  debug: 20,
  verbose: 15,
  trace: 10,
};

function normalizeLevel(raw: string): LogLevel {
  const lowered = raw.trim().toLowerCase();
  if (lowered in LEVEL_VALUES) {
    return lowered as LogLevel;
  }
  return "info";
}

function timestamp(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60000)}m ${((ms % 60000) / 1000).toFixed(0)}s`;
}

// ============================================================================
// Opt-in Console Logger
// ============================================================================

class ConsoleLogger {
  private _level: LogLevel;
  private readonly name: string;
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

  constructor(name: string, level: LogLevel = "info") {
    this.name = name;
    this._level = normalizeLevel(level);
    this.levelVal = LEVEL_VALUES[this._level] ?? LEVEL_VALUES.info;
  }

  get level(): string {
    return this._level;
  }

  set level(next: string) {
    this._level = normalizeLevel(next);
    this.levelVal = LEVEL_VALUES[this._level] ?? LEVEL_VALUES.info;
  }

  private can(level: LogLevel): boolean {
    return LEVEL_VALUES[level] >= LEVEL_VALUES[this._level];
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

  #contextSuffix(msg: string | Record<string, unknown>, message: string | undefined): string {
    if (typeof msg !== "object" || msg === null) {
      return message === undefined ? "" : ` ${message}`;
    }
    const sanitized = redactSensitive(msg);
    const text = safeStringify(sanitized);
    return text.length > 600 ? `${text.slice(0, 597)}...` : ` ${text}`;
  }

  fatal(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("fatal")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Fatal");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.error}${icons.error} FATAL${colors.reset}   ${colors.bold}${txt}${colors.reset}`);
    if (typeof msg === "object") console.log(`${colors.dim}${safeStringify(redactSensitive(msg))}${colors.reset}`);
  }

  error(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("error")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Error");
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.error}${icons.error} ERROR${colors.reset}   ${colors.bold}${txt}${colors.reset}`);
    if (typeof msg === "object") console.log(`${colors.dim}${safeStringify(redactSensitive(msg))}${colors.reset}`);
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
    console.log(`${colors.gray}[${timestamp()}]${colors.reset} ${colors.success}${icons.success} OK${colors.reset}      ${colors.bold}${txt}${colors.reset}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  debug(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("debug")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Debug");
    console.log(`${colors.darkGray}[${timestamp()}] ${icons.dot} DEBUG   ${txt}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
  }

  verbose(msg: string | Record<string, unknown>, message?: string): void {
    if (!this.can("verbose")) return;
    const txt = typeof msg === "string" ? msg : (message ?? "Verbose");
    console.log(`${colors.gray}[${timestamp()}] ${icons.arrow} VERB    ${txt}${colors.dim}${this.#contextSuffix(msg, message)}${colors.reset}`);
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
// Structured Redaction & Serialization
// ============================================================================

const REDACT_KEYS = new Set([
  "cookies",
  "appstate",
  "credentials",
  "credentialinput",
  "jar",
  "fb_dtsg",
  "fbdtsg",
  "ttstamp",
  "jazoest",
  "lsd",
  "token",
  "synctoken",
  "xs",
  "datr",
  "c_user",
  "password",
  "mqttusername",
  "cookieheader",
  "cookie",
  "set-cookie",
  "authorization",
]);

class MultiDestination {
  readonly #transports: readonly LogTransport[];
  constructor(transports: readonly LogTransport[]) {
    this.#transports = transports;
  }
  write(line: string): void {
    for (const t of this.#transports) {
      try {
        t.write(line);
      } catch {
        // Logging must never crash callers or propagate transport failures.
      }
    }
  }
}

/** JSON.stringify that never throws on circular or bigint/exotic values. */
function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return item.toString();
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

function serializeError(error: Error): Record<string, unknown> {
  const code = (error as { code?: unknown }).code;
  return {
    type: error.name || "Error",
    message: error.message,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(typeof error.stack === "string" ? { stack: error.stack } : {}),
  };
}

function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Error) return serializeError(value);
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((v) => redactSensitive(v, seen));
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lk = k.toLowerCase();
      if (REDACT_KEYS.has(lk)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSensitive(v, seen);
      }
    }
    return out;
  }
  return value;
}

// ============================================================================
// Panels & Built-in Colorized Output Destination
// ============================================================================

/**
 * A framed status block attached to a log record through the `panel` field.
 * JSON transports still receive the ordinary record; only the colorized
 * destination renders it as a clean framed box.
 */
export interface LogPanel {
  readonly title: string;
  readonly tone?: "success" | "info" | "warning" | "danger";
  readonly rows: ReadonlyArray<readonly [string, string | number | boolean | null]>;
  readonly footer?: string;
}

/** Semantic coloring so values read at a glance. */
function colorValue(value: unknown): string {
  if (typeof value === "boolean") return value ? colors.success : colors.error;
  if (typeof value === "number") return colors.warning;
  const text = String(value ?? "—");
  if (/^(true|enabled|connected|ready|active|ok|yes|closed|valid|established|healthy|restored)$/i.test(text)) {
    return colors.success;
  }
  if (/^(false|disabled|halted|down|no|expired|invalid|failed|revoked)$/i.test(text)) {
    return colors.error;
  }
  if (/^(https?:\/\/|wss?:\/\/|github\.com\/)/i.test(text)) {
    return colors.link;
  }
  if (/^(prn|pnb|vll|hkg|sin|ftw|ash|hil|frc|atn|lla|default)$/i.test(text)) {
    return colors.teal;
  }
  return colors.pink;
}

const LEVEL_STYLE: Record<number, { icon: string; iconColor: string; label: string; labelColor: string }> = {
  60: { icon: "✖", iconColor: colors.error, label: "FATAL", labelColor: colors.error },
  50: { icon: "✖", iconColor: colors.error, label: "ERROR", labelColor: colors.error },
  40: { icon: "⚠", iconColor: colors.warning, label: "WARN", labelColor: colors.warning },
  35: { icon: "✓", iconColor: colors.success, label: "OK", labelColor: colors.success },
  30: { icon: "ℹ", iconColor: colors.info, label: "INFO", labelColor: colors.info },
  20: { icon: "●", iconColor: colors.purple, label: "DEBUG", labelColor: colors.gray },
  15: { icon: "▸", iconColor: colors.teal, label: "VERB", labelColor: colors.gray },
  10: { icon: "›", iconColor: colors.darkGray, label: "TRACE", labelColor: colors.darkGray },
};

/** Epoch/ISO timestamp -> `12:11:41 PM` (12-hour clock, padded consistently). */
function formatClock(rawTime: unknown): string {
  const date = typeof rawTime === "number" || typeof rawTime === "string" ? new Date(rawTime) : new Date();
  if (Number.isNaN(date.getTime())) return "";
  const hours24 = date.getHours();
  const hours = hours24 % 12 || 12;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(hours)}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${hours24 >= 12 ? "PM" : "AM"}`;
}

/**
 * Built-in colorized stdout destination for structured JSON lines.
 *
 * Works cleanly across every host (local terminal, Render, Railway, Docker, PM2)
 * with zero external formatter dependencies. Set `prettyPrint: false` or
 * `PANINDIGAN_JSON_LOGS=true` for raw NDJSON log aggregation.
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
      const clock = formatClock(record["time"]);
      process.stdout.write(this.#renderPanel(panel as LogPanel, clock));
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

    let out = parts.length > 0 ? `${parts[0]}  ${parts.slice(1).join(" ")}` : "";
    if (typeof err === "string") {
      out += `  ${colors.dim}err${colors.reset}=${colors.error}${err}${colors.reset}`;
    } else if (errObject !== null) {
      const text = typeof errObject["message"] === "string" ? errObject["message"] : safeStringify(errObject);
      const code = typeof errObject["code"] === "string" || typeof errObject["code"] === "number" ? ` (${errObject["code"]})` : "";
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

    if (errObject !== null && typeof errObject["stack"] === "string") {
      for (const stackLine of errObject["stack"].split("\n")) {
        process.stdout.write(`${colors.dim}    ${stackLine}${colors.reset}\n`);
      }
    }
  }

  /** Renders a framed panel with clear status colors, aligned columns, and optional timestamp. */
  #renderPanel(panel: LogPanel, clock: string): string {
    const tones = {
      success: { icon: "✓", color: colors.success, border: colors.link },
      info: { icon: "ℹ", color: colors.info, border: colors.link },
      warning: { icon: "⚠", color: colors.warning, border: colors.warning },
      danger: { icon: "✖", color: colors.error, border: colors.error },
    } as const;
    const tone = tones[panel.tone ?? "info"];
    const rows = Array.isArray(panel.rows) ? panel.rows : [];
    const labelWidth = Math.max(12, ...rows.map(([label]) => String(label).length));
    const headingText = clock ? `  ${tone.icon} ${panel.title}  ·  ${clock}` : `  ${tone.icon} ${panel.title}`;
    const longest = Math.max(
      headingText.length + 4,
      (panel.footer?.length ?? 0) + 6,
      ...rows.map(([label, value]) => labelWidth + String(value ?? "").length + 8),
    );
    const width = Math.min(Math.max(58, longest), 112);

    const edge = (left: string, fill: string, right: string): string =>
      `${tone.border}${left}${fill.repeat(width - 2)}${right}${colors.reset}\n`;
    const bordered = (content: string): string =>
      `${tone.border}║${colors.reset}${content}${" ".repeat(Math.max(0, width - 2 - visibleLength(content)))}${tone.border}║${colors.reset}\n`;

    let out = edge("╔", "═", "╗");
    const titleRendered = clock
      ? `  ${tone.color}${colors.bold}${tone.icon} ${panel.title}${colors.reset}  ${colors.darkGray}·  ${clock}${colors.reset}`
      : `  ${tone.color}${colors.bold}${tone.icon} ${panel.title}${colors.reset}`;
    out += bordered(titleRendered);
    out += edge("╠", "═", "╣");
    for (const [label, value] of rows) {
      const key = String(label);
      const rawText = value === null || value === undefined ? "—" : String(value);
      const maxValLen = width - labelWidth - 8;
      const text = rawText.length > maxValLen && maxValLen > 6
        ? `${rawText.slice(0, maxValLen - 3)}...`
        : rawText;
      out += bordered(
        `  ${colors.lightGray}${key.padEnd(labelWidth)}${colors.reset}  ${colorValue(value)}${text}${colors.reset}`,
      );
    }
    if (typeof panel.footer === "string" && panel.footer !== "") {
      out += edge("╠", "═", "╣");
      out += bordered(`  ${colors.dim}${panel.footer}${colors.reset}`);
    }
    out += edge("╚", "═", "╝");
    return out;
  }
}

/** Visible length of a string containing ANSI escape codes. */
function visibleLength(text: string): number {
  return text.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// ============================================================================
// Native Structured Logger
// ============================================================================

interface LoggerCore {
  level: LogLevel;
  dest: { write(line: string): void };
}

class StructuredLogger implements Logger {
  readonly #core: LoggerCore;
  readonly #bindings: Readonly<Record<string, unknown>>;

  constructor(core: LoggerCore, bindings: Readonly<Record<string, unknown>>) {
    this.#core = core;
    this.#bindings = bindings;
  }

  get level(): string {
    return this.#core.level;
  }

  set level(next: string) {
    this.#core.level = normalizeLevel(next);
  }

  get levelVal(): number {
    return LEVEL_VALUES[this.#core.level] ?? LEVEL_VALUES.info;
  }

  trace(...args: unknown[]): this {
    return this.#emit("trace", args);
  }

  verbose(...args: unknown[]): this {
    return this.#emit("verbose", args);
  }

  debug(...args: unknown[]): this {
    return this.#emit("debug", args);
  }

  info(...args: unknown[]): this {
    return this.#emit("info", args);
  }

  success(...args: unknown[]): this {
    return this.#emit("success", args);
  }

  warn(...args: unknown[]): this {
    return this.#emit("warn", args);
  }

  error(...args: unknown[]): this {
    return this.#emit("error", args);
  }

  fatal(...args: unknown[]): this {
    return this.#emit("fatal", args);
  }

  child(bindings: Record<string, unknown>): Logger {
    const clean: Record<string, unknown> = { ...this.#bindings };
    for (const [k, v] of Object.entries(bindings)) {
      if (v !== undefined) {
        clean[k] = v;
      }
    }
    return new StructuredLogger(this.#core, clean);
  }

  #emit(level: Exclude<LogLevel, "silent">, args: unknown[]): this {
    const targetVal = LEVEL_VALUES[level];
    const minVal = LEVEL_VALUES[this.#core.level] ?? LEVEL_VALUES.info;
    if (this.#core.level === "silent" || targetVal < minVal) {
      return this;
    }

    let msg = "";
    let extraMeta: Record<string, unknown> = {};

    if (args.length === 1) {
      const [first] = args;
      if (first instanceof Error) {
        msg = first.message;
        extraMeta = { err: first };
      } else if (typeof first === "string") {
        msg = first;
      } else if (first !== null && typeof first === "object") {
        extraMeta = first as Record<string, unknown>;
      } else if (first !== undefined) {
        msg = String(first);
      }
    } else if (args.length >= 2) {
      const [first, second] = args;
      if (first instanceof Error) {
        extraMeta = { err: first };
        msg = typeof second === "string" ? second : first.message;
      } else if (first !== null && typeof first === "object" && typeof second === "string") {
        extraMeta = first as Record<string, unknown>;
        msg = second;
      } else if (typeof first === "string" && second !== null && typeof second === "object") {
        msg = first;
        extraMeta = second as Record<string, unknown>;
      } else if (typeof first === "string") {
        msg = second !== undefined ? `${first} ${String(second)}` : first;
      } else {
        msg = String(first ?? "");
        if (second !== null && typeof second === "object") {
          extraMeta = second as Record<string, unknown>;
        }
      }
    }

    const merged: Record<string, unknown> = { ...this.#bindings, ...extraMeta };
    const safeMeta = redactSensitive(merged) as Record<string, unknown>;
    const record: Record<string, unknown> = {
      time: Date.now(),
      level: targetVal,
      msg,
      ...safeMeta,
    };
    this.#core.dest.write(`${safeStringify(record)}\n`);
    return this;
  }

  [key: string]: unknown;
}

/**
 * Builds the root logger shared across one `MessengerClient` instance.
 */
export function createRootLogger(options: LoggerOptions): Logger {
  if (options.useConsoleLogger) {
    return new ConsoleLogger(LIBRARY_NAME, normalizeLevel(options.level)) as unknown as Logger;
  }

  const dests: { write(line: string): void }[] = [];
  if (options.prettyPrint) {
    dests.push(new ColorizedDestination());
  }
  if (options.logFile) {
    fs.mkdirSync(path.dirname(options.logFile), { recursive: true });
    const stream = fs.createWriteStream(options.logFile, { flags: "a" });
    let streamFailed = false;
    stream.on("error", (error: NodeJS.ErrnoException) => {
      streamFailed = true;
      process.stderr.write(`[panindigan-automate] log file write failed: ${error.message}\n`);
    });
    dests.push({
      write: (line: string) => {
        if (streamFailed) return;
        stream.write(line.endsWith("\n") ? line : `${line}\n`);
      },
    });
  }
  if (dests.length === 0 && options.transports.length === 0) {
    dests.push({
      write: (line: string) => process.stdout.write(line.endsWith("\n") ? line : `${line}\n`),
    });
  }
  if (options.transports.length > 0) {
    dests.push(new MultiDestination(options.transports));
  }

  const dest = dests.length === 1 ? dests[0]! : new MultiDestination(dests);
  const core: LoggerCore = {
    level: normalizeLevel(options.level),
    dest,
  };
  return new StructuredLogger(core, { library: LIBRARY_NAME });
}
