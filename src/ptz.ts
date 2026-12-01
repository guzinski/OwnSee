import type http from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, ensureDataDir } from "./config.ts";
import { DvripClient, PTZ_COMMANDS, type PtzMove } from "./dvrip.ts";
import { targetOf, type Target } from "./playback.ts";
import { loadSources, type Camera } from "./sources.ts";

// Pan/tilt for cameras behind the NVR.
//
// Detection: the NVR knows the address of the camera on each channel. Each
// camera is asked, over ONVIF, what it can do (GetCapabilities, which these
// cameras answer without a login); a reply that lists a PTZ service marks it
// as PTZ. A camera that doesn't answer keeps its last known result, saved in
// data/ptz.json so a restart doesn't hide the controls. `"ptz": true|false` on
// a camera in data/sources.json overrides detection.
//
// Control goes through the NVR's own PTZ command, on the hub's NVR login, so
// no camera passwords are involved.

const CACHE_FILE = resolve(DATA_DIR, "ptz.json");
const RECHECK_MS = 30 * 60 * 1000;
/** A move stops by itself unless the client repeats it within this time, so a
 *  phone that drops off mid-press can't leave a camera turning. */
const MOVE_HOLD_MS = 1200;
const IDLE_CLOSE_MS = 15_000;

let detected: Record<string, boolean> = readCache();

function readCache(): Record<string, boolean> {
  try {
    return existsSync(CACHE_FILE) ? JSON.parse(readFileSync(CACHE_FILE, "utf8")) : {};
  } catch {
    return {};
  }
}

/** Whether a camera gets pan/tilt controls. */
export function hasPtz(cam: Camera): boolean {
  return cam.ptz ?? detected[cam.id] === true;
}

/** Ask a camera's ONVIF service whether it has PTZ: true or false if it
 *  answered, null if it couldn't be reached or wanted a login. */
async function onvifHasPtz(host: string, port: number): Promise<boolean | null> {
  const body =
    `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body>` +
    `<GetCapabilities xmlns="http://www.onvif.org/ver10/device/wsdl"><Category>All</Category></GetCapabilities>` +
    `</s:Body></s:Envelope>`;
  try {
    const r = await fetch(`http://${host}:${port}/onvif/device_service`, {
      method: "POST",
      headers: { "content-type": "application/soap+xml; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(4000),
    });
    const xml = await r.text();
    if (!r.ok || !/Capabilities/.test(xml)) return null;
    return /<(\w+:)?PTZ>[\s\S]*?<(\w+:)?XAddr>\s*http/.test(xml);
  } catch {
    return null;
  }
}

/** Check every NVR camera for PTZ. Never throws; results go to data/ptz.json. */
export async function detectPtz(): Promise<void> {
  const next = { ...detected };
  for (const source of loadSources()) {
    if (source.type !== "nvr" || !source.cameras.length) continue;
    const target = targetOf(source.cameras[0].id);
    if (!target) continue;
    const client = new DvripClient(target.host, target.port, target.user, target.pass);
    try {
      await withTimeout(client.connect(), 5000);
      const remote = await withTimeout(client.remoteCameras(), 5000);
      await Promise.all(
        source.cameras.map(async (cam) => {
          const r = remote[cam.channel];
          if (!r) return;
          const found = await onvifHasPtz(r.host, r.port);
          if (found !== null) next[cam.id] = found;
        }),
      );
    } catch (err) {
      console.warn(`[ptz] could not check ${source.name} for PTZ cameras: ${(err as Error).message}`);
    } finally {
      client.close();
    }
  }
  const ptzCams = Object.keys(next).filter((k) => next[k]).sort();
  if (JSON.stringify(next) !== JSON.stringify(detected)) {
    detected = next;
    try {
      ensureDataDir();
      writeFileSync(CACHE_FILE, JSON.stringify(detected, null, 2));
    } catch (err) {
      console.warn(`[ptz] could not save ${CACHE_FILE}: ${(err as Error).message}`);
    }
    console.log(`[ptz] cameras with pan/tilt: ${ptzCams.join(", ") || "none"}`);
  }
}

/** Detect now, then again every RECHECK_MS (cameras get swapped or re-addressed). */
export function startPtzDetection(): void {
  void detectPtz();
  setInterval(() => void detectPtz(), RECHECK_MS).unref();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), ms))),
  ]).finally(() => clearTimeout(timer));
}

// One NVR session per NVR, kept open briefly so a press-and-hold doesn't log
// in on every repeat. Commands on it run one at a time.
interface Session { client: DvripClient | null; queue: Promise<unknown>; idle?: NodeJS.Timeout }
const sessions = new Map<string, Session>();

function run<T>(t: Target, fn: (c: DvripClient) => Promise<T>): Promise<T> {
  const key = `${t.host}:${t.port}`;
  let s = sessions.get(key);
  if (!s) sessions.set(key, (s = { client: null, queue: Promise.resolve() }));
  const session = s;
  const job = session.queue.then(async () => {
    clearTimeout(session.idle);
    for (let attempt = 0; ; attempt++) {
      try {
        if (!session.client?.connected) {
          session.client?.close();
          session.client = new DvripClient(t.host, t.port, t.user, t.pass);
          await withTimeout(session.client.connect(), 5000);
        }
        return await withTimeout(fn(session.client), 5000);
      } catch (err) {
        // A session the NVR dropped fails once; retry on a fresh login.
        session.client?.close();
        session.client = null;
        if (attempt > 0) throw err;
      }
    }
  });
  session.queue = job
    .catch(() => {})
    .finally(() => {
      clearTimeout(session.idle);
      session.idle = setTimeout(() => {
        session.client?.close();
        session.client = null;
      }, IDLE_CLOSE_MS);
    });
  return job;
}

// Per camera: the move in progress and the timer that ends it.
const moving = new Map<string, { move: PtzMove; timer: NodeJS.Timeout }>();

function stop(cameraId: string, t: Target): Promise<void> {
  const m = moving.get(cameraId);
  if (!m) return Promise.resolve();
  clearTimeout(m.timer);
  moving.delete(cameraId);
  return run(t, (c) => c.ptz(t.channel, m.move, false));
}

/** POST /api/ptz?camera=cam2&move=left|right|up|down|stop. Repeat a move at
 *  least every MOVE_HOLD_MS while the button is held; send stop on release. */
export async function handlePtz(req: http.IncomingMessage, url: URL, res: http.ServerResponse): Promise<void> {
  const reply = (status: number, body: object) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "POST") return reply(405, { error: "use POST" });
  const cameraId = url.searchParams.get("camera") ?? "";
  const move = url.searchParams.get("move") ?? "";
  const cam = loadSources().flatMap((s) => s.cameras).find((c) => c.id === cameraId);
  const target = cam && targetOf(cam.id);
  if (!cam || !target) return reply(400, { error: "unknown camera" });
  if (!hasPtz(cam)) return reply(409, { error: "camera has no pan/tilt" });
  if (move !== "stop" && !(move in PTZ_COMMANDS)) return reply(400, { error: "bad move" });

  try {
    if (move === "stop") {
      await stop(cameraId, target);
      return reply(200, { ok: true });
    }
    const m = move as PtzMove;
    const current = moving.get(cameraId);
    if (current?.move === m) {
      // Still held: just push the automatic stop back.
      current.timer.refresh();
      return reply(200, { ok: true });
    }
    if (current) await stop(cameraId, target);
    const timer = setTimeout(() => void stop(cameraId, target).catch(() => {}), MOVE_HOLD_MS);
    const entry = { move: m, timer };
    moving.set(cameraId, entry);
    try {
      await run(target, (c) => c.ptz(target.channel, m, true));
    } catch (err) {
      if (moving.get(cameraId) === entry) {
        clearTimeout(entry.timer);
        moving.delete(cameraId);
      }
      throw err;
    }
    reply(200, { ok: true });
  } catch (err) {
    reply(502, { error: `NVR: ${(err as Error).message}` });
  }
}
