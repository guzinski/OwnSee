import { spawn } from "node:child_process";
import type http from "node:http";
import { DvripClient, codecString, detectCodec, fmtTime, type Frame, type Recording } from "./dvrip.ts";
import { Retimer, TsWriter } from "./mpegts.ts";
import { expandEnv, loadSources } from "./sources.ts";

export interface Target { host: string; port: number; channel: number; name: string; user: string; pass: string }

/** Resolve a camera id (e.g. "cam0") to its NVR address, channel and login,
 *  from data/sources.json, the same place live view gets it. Port and login
 *  come from the camera's stream URL, so each source can have its own
 *  (`${NVR2_PASS}`, say); a URL without a login falls back to NVR_USER/NVR_PASS. */
export function targetOf(cameraId: string): Target | null {
  for (const s of loadSources())
    for (const c of s.cameras) {
      if (c.id !== cameraId) continue;
      // Expanded the way go2rtc gets it: placeholders filled in URL-encoded, so
      // a password containing ":" or "@" can't break the parse.
      const src = expandEnv(c.streams[0]?.src ?? "");
      const port = src.match(/@[^:/?]+:(\d+)/);
      const login = src.match(/^[a-z0-9+.-]+:\/\/([^:@/]*):([^@/]*)@/i);
      return {
        host: s.host,
        port: port ? Number(port[1]) : 34567,
        channel: c.channel,
        name: c.name,
        user: login ? decodeURIComponent(login[1]) : process.env.NVR_USER ?? "",
        pass: login ? decodeURIComponent(login[2]) : process.env.NVR_PASS ?? "",
      };
    }
  return null;
}

function parseLocal(s: string): Date | null {
  // "YYYY-MM-DD hh:mm:ss" or ISO — interpret as local wall-clock.
  const m = s.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

/** GET /api/recordings?camera=cam0&date=YYYY-MM-DD → segment list. */
export async function handleRecordings(
  url: URL,
  res: http.ServerResponse,
): Promise<void> {
  const camera = url.searchParams.get("camera") ?? "";
  const date = url.searchParams.get("date") ?? "";
  const target = targetOf(camera);
  const day = parseLocal(`${date} 00:00:00`);
  if (!target || !day) {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "bad camera or date" }));
    return;
  }
  const end = new Date(day.getTime() + 24 * 3600 * 1000);
  const client = new DvripClient(target.host, target.port, target.user, target.pass);
  try {
    await client.connect();
    // The NVR ignores the Type filter and returns every recording for the
    // channel (H.265 cameras included) with proper ".h264"-style filenames;
    // the real codec is detected from the stream at playback time. Querying a
    // second type only returns the same files with mangled (extension-less)
    // names, so one query is correct.
    const all = await client.fileQueryAll(target.channel, day, end, "h264");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(all));
  } catch (err) {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String((err as Error).message) }));
  } finally {
    client.close();
  }
}

/** A download filename like "Front_door_2026-11-05_22-25-00.mp4". */
function downloadName(camera: string, begin: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${safe(camera) || "camera"}_${safe(begin.replace(/:/g, "-").replace(" ", "_"))}.mp4`;
}

/** GET /api/playback?camera=cam0&file=<name>&begin=<t>&end=<t>[&download=1]
 *  Streams the recording as fragmented MP4 (video only, for now). With
 *  download=1 it is sent as a file attachment. */
export async function handlePlayback(
  url: URL,
  res: http.ServerResponse,
): Promise<void> {
  const camera = url.searchParams.get("camera") ?? "";
  const fileName = url.searchParams.get("file") ?? "";
  const begin = url.searchParams.get("begin") ?? "";
  const end = url.searchParams.get("end") ?? "";
  const download = url.searchParams.get("download") === "1";
  const sd = !download && url.searchParams.get("quality") === "sd";
  const target = targetOf(camera);
  if (!target || !fileName || !begin || !end) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("bad request");
    return;
  }

  // offset=N starts N seconds into the file (a seek past what the player has
  // received): the NVR honours a later StartTime within the same file. The
  // stream's own clock still starts at 0; the client adds the offset back.
  const fileBegin = parseLocal(begin);
  const fileEnd = parseLocal(end);
  const offset = download ? 0 : Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
  const start = fileBegin && offset > 0 ? new Date(fileBegin.getTime() + offset * 1000) : null;
  if (start && fileEnd && start >= fileEnd) {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("offset is past the end of the recording");
    return;
  }

  const rec: Recording = { fileName, begin: start ? fmtTime(start) : begin, end, disk: 0 };

  let client: DvripClient | null = null;
  let ffmpeg: ReturnType<typeof spawn> | null = null;
  let closed = false;
  const cleanup = () => {
    closed = true;
    client?.close();
    ffmpeg?.kill("SIGKILL");
  };
  res.on("close", cleanup);

  // When seeking over a remote/VPS connection, the previous playback session
  // on the NVR can still be tearing down for a moment and cause Claim to fail.
  // Retry once after a brief pause if nothing has been sent to the client yet.
  const startStream = async (attempt: number): Promise<void> => {
    if (closed) return;
    client = new DvripClient(target.host, target.port, target.user, target.pass);
    try {
      await client.connect();
      if (closed) {
        client.close();
        return;
      }
      const video = client.openPlayback(rec);

      // Frames are placed on the camera's clock (Retimer) and handed to ffmpeg
      // as MPEG-TS with a timestamp each, which it remuxes to fragmented MP4.
      // ffmpeg starts on the first keyframe, once the codec is known.
      let retimer: Retimer | null = null;
      let ts: TsWriter | null = null;
      // One "drain" wait at a time: a single NVR packet can hold several frames,
      // and a listener per write would pile up (MaxListenersExceededWarning).
      let draining = false;
      const write = (b: Buffer) => {
        if (ffmpeg?.stdin && !ffmpeg.stdin.write(b) && !draining) {
          draining = true;
          video.pause();
          ffmpeg.stdin.once("drain", () => {
            draining = false;
            video.resume();
          });
        }
      };
      video.on("data", (frame: Frame) => {
        if (!retimer) {
          if (!frame.key) return;
          // The client may have gone away while the NVR was starting up; don't
          // spawn an ffmpeg nobody will ever stop.
          if (closed) return;
          const fmt = detectCodec(frame.data) === "hevc" ? "hevc" : "h264";
          // What this response covers: from the (possibly offset) start to the end.
          const b = parseLocal(rec.begin), e = fileEnd;
          const duration = b && e ? Math.max(1, (e.getTime() - b.getTime()) / 1000) : 300;
          retimer = new Retimer(video.frameRate() ?? 20);
          ts = new TsWriter(fmt);
          ffmpeg = spawn("ffmpeg", [
            "-hide_banner", "-loglevel", "error",
            // Known single-track MPEG-TS input: skip ffmpeg's default 5 MB / 5 s
            // probe so playback and downloads start outputting immediately.
            "-probesize", "32768", "-analyzeduration", "0", "-fflags", "+nobuffer",
            // Gaps in the timeline are real (lost frames). Without this, ffmpeg
            // treats any jump over 10 s as a glitch and closes it up.
            "-dts_delta_threshold", "86400",
            "-f", "mpegts", "-i", "pipe:0",
            ...(sd
              ? [
                  // Low-bitrate H.264 for slower networks (and browsers without H.265).
                  "-vf", "scale=-2:'min(480,ih)'",
                  "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                  "-profile:v", "baseline", "-level", "3.1", "-pix_fmt", "yuv420p",
                  "-crf", "28", "-maxrate", "600k", "-bufsize", "1200k", "-g", "30",
                ]
              : ["-c", "copy"]),
            "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            // Streaming playback needs frequent flushes so the player can start
            // and seek while data arrives; file downloads skip the extra overhead.
            ...(!download ? ["-frag_duration", "500000", "-flush_packets", "1"] : []),
            "pipe:1",
          ]);
          res.writeHead(200, {
            "content-type": "video/mp4",
            "cache-control": "no-store",
            // The browser feeds this into MediaSource, which needs the exact codec
            // and the segment length up front (the stream itself has no duration).
            "x-codec": sd ? "avc1.42e01f" : codecString(frame.data, fmt),
            "x-duration": String(duration),
            ...(download && {
              "content-disposition": `attachment; filename="${downloadName(target.name, begin)}"`,
            }),
          });
          ffmpeg.stdout!.pipe(res);
          ffmpeg.stderr!.on("data", (d) => console.error("[ffmpeg]", d.toString().trim()));
          ffmpeg.on("error", (e) => res.destroyed || res.destroy(e));
          // When the client disconnects, cleanup() kills ffmpeg while NVR data is
          // still being written. The resulting EPIPE must be handled, or it is an
          // uncaught error that takes the whole hub down.
          ffmpeg.stdin!.on("error", () => {});
          ffmpeg.stdout!.on("error", () => {});
          write(ts.tables());
        }
        for (const f of retimer.push(frame)) write(ts!.frame(f));
      });
      video.on("error", (e) => {
        if (!res.headersSent && !closed && attempt === 0) {
          client?.close();
          setTimeout(() => void startStream(1), 400);
          return;
        }
        console.error("[playback]", e.message);
        ffmpeg?.kill("SIGKILL");
        if (!res.headersSent) {
          res.writeHead(502);
          res.end();
        } else {
          // Destroy after headers are sent so clients see an aborted transfer
          // instead of saving a truncated MP4 as a complete 200 OK response.
          res.destroy();
        }
      });
      video.on("end", () => {
        if (!ffmpeg?.stdin) {
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
          res.end("no video in this recording");
          return;
        }
        for (const f of retimer?.flush() ?? []) write(ts!.frame(f));
        ffmpeg.stdin.end();
      });
    } catch (err) {
      if (!res.headersSent && !closed && attempt === 0) {
        client?.close();
        setTimeout(() => void startStream(1), 400);
        return;
      }
      cleanup();
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(String((err as Error).message));
    }
  };
  await startStream(0);
}
