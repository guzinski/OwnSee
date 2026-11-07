import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = resolve(ROOT, "data");
export const SOURCES_FILE = resolve(DATA_DIR, "sources.json");

// Settings are read when used, not at import, so .env.local (loaded by
// loadEnv() at startup) applies to all of them.

export function hubPort(): number {
  return Number(process.env.HUB_PORT ?? 3000);
}

export function hubHost(): string {
  return process.env.HUB_HOST ?? "0.0.0.0";
}

const DEFAULT_GO2RTC_API = "127.0.0.1:1984";
let warnedApi = false;
function badApi(why: string): string {
  if (!warnedApi) console.error(`[hub] GO2RTC_API ${why}; using ${DEFAULT_GO2RTC_API}`);
  warnedApi = true;
  return DEFAULT_GO2RTC_API;
}
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;

/** go2rtc's API address, host:port. The hub is the only public listener, so
 *  when the hub spawns go2rtc this must be a loopback address; another host is
 *  allowed only with HUB_EXTERNAL_GO2RTC (go2rtc in its own container). */
export function go2rtcApi(): string {
  const v = process.env.GO2RTC_API;
  if (!v) return DEFAULT_GO2RTC_API;
  const host = v.slice(0, v.lastIndexOf(":"));
  if (!/:\d+$/.test(v)) return badApi("must be host:port");
  if (!process.env.HUB_EXTERNAL_GO2RTC && !LOOPBACK.test(host))
    return badApi("must be a loopback address when the hub runs go2rtc");
  return v;
}

/** The go2rtc binary: bin/go2rtc by default. A path is taken relative to the
 *  repo; a bare name (e.g. "go2rtc") is looked up on PATH. */
export function go2rtcBin(): string {
  const v = process.env.GO2RTC_BIN || "bin/go2rtc";
  return v.includes("/") ? resolve(ROOT, v) : v;
}

/** NVR_TZ, if set, becomes the hub's time zone. Recording search treats times
 *  as the NVR's wall clock in the hub's local zone, so a hub whose zone differs
 *  from the NVR's (a container or server left on UTC) needs this. */
export function applyNvrTimezone(): void {
  const tz = process.env.NVR_TZ;
  if (!tz) return;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    console.error(`[hub] NVR_TZ "${tz}" is not a known time zone; ignored`);
    return;
  }
  process.env.TZ = tz;
}

/** Load KEY=VALUE pairs from .env.local into process.env (no external dep). */
export function loadEnv(): void {
  const file = resolve(ROOT, ".env.local");
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    if (!(key in process.env)) process.env[key] = line.slice(i + 1);
  }
}

export function ensureDataDir(): void {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}
