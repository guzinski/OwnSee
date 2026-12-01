import { readFileSync, statSync, writeFileSync } from "node:fs";
import { SOURCES_FILE, ensureDataDir } from "./config.ts";
import { DvripClient } from "./dvrip.ts";

/** A single viewable stream (one camera channel at one quality). */
export interface Stream {
  /** go2rtc stream name, e.g. "ch0_main". Must be unique. */
  id: string;
  quality: "main" | "sub";
  /** go2rtc source URL template with ${NVR_USER}/${NVR_PASS} placeholders. */
  src: string;
}

/** A camera: a logical device with one or more quality streams. */
export interface Camera {
  id: string;
  name: string;
  channel: number;
  streams: Stream[];
  /** Force pan/tilt controls on or off; unset means detect (see ptz.ts). */
  ptz?: boolean;
}

export interface Source {
  id: string;
  type: "nvr" | "onvif" | "rtsp";
  name: string;
  host: string;
  cameras: Camera[];
}

const DEFAULT_CHANNELS = 5;

/** First-run seed: one Xiongmai-style NVR with `channels` channels (0-based). */
function seedSources(channels: number): Source[] {
  const host = process.env.NVR_HOST ?? "192.168.1.100";
  const port = process.env.NVR_DVRIP_PORT ?? "34567";
  const cameras: Camera[] = [];
  for (let ch = 0; ch < channels; ch++) {
    const base = `dvrip://\${NVR_USER}:\${NVR_PASS}@${host}:${port}?channel=${ch}`;
    cameras.push({
      id: `cam${ch}`,
      name: `Camera ${ch + 1}`,
      channel: ch,
      streams: [
        { id: `ch${ch}_main`, quality: "main", src: `${base}&subtype=0` },
        { id: `ch${ch}_sub`, quality: "sub", src: `${base}&subtype=1` },
      ],
    });
  }
  return [{ id: "nvr0", type: "nvr", name: "NVR", host, cameras }];
}

/** NVR_CHANNELS, if it is a positive whole number. */
function channelsFromEnv(): number | null {
  const n = Number(process.env.NVR_CHANNELS);
  return Number.isInteger(n) && n > 0 ? n : null;
}

let sourcesCache: { mtimeMs: number; data: Source[] } | null = null;

function readSources(): Source[] | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(SOURCES_FILE).mtimeMs;
  } catch {
    sourcesCache = null;
    return null;
  }
  if (sourcesCache && sourcesCache.mtimeMs === mtimeMs) return sourcesCache.data;
  try {
    const data = JSON.parse(readFileSync(SOURCES_FILE, "utf8")) as Source[];
    sourcesCache = { mtimeMs, data };
    return data;
  } catch {
    sourcesCache = null;
    return null; // corrupt: re-seeded
  }
}

/** Run once at startup, before anything reads the sources. If there is no
 *  usable data/sources.json, seed it with NVR_CHANNELS cameras, or else as many
 *  channels as the NVR reports at login, or else DEFAULT_CHANNELS. An existing
 *  file is never touched. */
export async function ensureSources(): Promise<void> {
  ensureDataDir();
  if (readSources()) return;
  let channels = channelsFromEnv();
  if (!channels) {
    const host = process.env.NVR_HOST;
    if (host) {
      const client = new DvripClient(host, Number(process.env.NVR_DVRIP_PORT ?? 34567),
        process.env.NVR_USER ?? "", process.env.NVR_PASS ?? "");
      try {
        // A wrong or offline address can hang for minutes; don't hold up startup.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          client.connect(),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), 5000))),
        ]).finally(() => clearTimeout(timer));
        channels = client.channelCount;
      } catch (err) {
        console.warn(`[hub] could not ask the NVR for its channel count: ${(err as Error).message}`);
      } finally {
        client.close();
      }
    }
  }
  if (!channels) {
    channels = DEFAULT_CHANNELS;
    console.warn(`[hub] seeding ${channels} cameras; set NVR_CHANNELS and delete data/sources.json to change`);
  } else console.log(`[hub] seeding data/sources.json with ${channels} cameras`);
  saveSources(seedSources(channels));
}

export function loadSources(): Source[] {
  ensureDataDir();
  const existing = readSources();
  if (existing) return existing;
  // Only if the file vanished or broke after startup (ensureSources ran then).
  const seeded = seedSources(channelsFromEnv() ?? DEFAULT_CHANNELS);
  saveSources(seeded);
  return seeded;
}

export function saveSources(sources: Source[]): void {
  ensureDataDir();
  writeFileSync(SOURCES_FILE, JSON.stringify(sources, null, 2));
  try {
    sourcesCache = { mtimeMs: statSync(SOURCES_FILE).mtimeMs, data: sources };
  } catch {
    sourcesCache = null;
  }
}

/** Flatten every stream across all sources into go2rtc's streams map. */
export function toGo2rtcStreams(sources: Source[]): Record<string, string> {
  const streams: Record<string, string> = {};
  for (const s of sources)
    for (const cam of s.cameras)
      for (const st of cam.streams) streams[st.id] = expandEnv(st.src);
  return streams;
}

/** Replace ${VAR} with the env value, URL-encoding so passwords stay valid. */
export function expandEnv(tpl: string): string {
  return tpl.replace(/\$\{(\w+)\}/g, (_m, key: string) => {
    const v = process.env[key] ?? "";
    return encodeURIComponent(v).replace(
      /[!'()*~]/g,
      (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
    );
  });
}
