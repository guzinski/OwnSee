import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyNvrTimezone, go2rtcApi, hubHost, hubPort, loadEnv } from "./config.ts";
import { startGo2rtc, stopGo2rtc } from "./go2rtc.ts";
import { ensureSources, loadSources } from "./sources.ts";
import { handleRecordings, handlePlayback } from "./playback.ts";
import { handlePtz, hasPtz, startPtzDetection } from "./ptz.ts";
import { handlePairing } from "./pairing.ts";
import { handleAppDist } from "./appdist.ts";
import { handleAuth, isLoggedIn, isOpenPath } from "./auth.ts";
import { ensurePki } from "./pki.ts";
import { createTlsServer, isPairedRequest } from "./tls-server.ts";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "../public");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
};

/** Public camera list for the UI — no credentials, just ids/names/qualities. */
function sourcesView() {
  return loadSources().map((s) => ({
    id: s.id,
    name: s.name,
    type: s.type,
    cameras: s.cameras.map((c) => ({
      id: c.id,
      name: c.name,
      channel: c.channel,
      ptz: hasPtz(c),
      streams: c.streams.map((st) => ({ id: st.id, quality: st.quality })),
    })),
  }));
}

/** go2rtc's API as [host, port]; the host may be a bracketed IPv6 literal. */
function go2rtcTarget(): [string, number] {
  const api = go2rtcApi();
  const i = api.lastIndexOf(":");
  return [api.slice(0, i).replace(/^\[|\]$/g, ""), Number(api.slice(i + 1))];
}

function proxyToGo2rtc(req: http.IncomingMessage, res: http.ServerResponse) {
  const [host, port] = go2rtcTarget();
  const path = req.url!.replace(/^\/go2rtc/, "") || "/";
  // Never leak the hub's admin session cookie to go2rtc.
  const headers: http.IncomingHttpHeaders = { ...req.headers };
  delete headers.cookie;
  const upstream = http.request(
    { host, port, path, method: req.method, headers },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
      // A stream cut off on go2rtc's side surfaces here; unhandled, it would
      // crash the hub.
      up.on("error", () => res.destroy());
    },
  );
  upstream.on("socket", (s) => s.setNoDelay(true));
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("go2rtc unavailable");
  });
  // Live streams never end on their own. When the client goes away, cancel the
  // upstream request too, or go2rtc keeps pulling the camera for nobody.
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  let urlPath: string;
  try {
    urlPath = decodeURIComponent((req.url ?? "/").split("?")[0]);
  } catch {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("Bad request");
    return;
  }
  const rel = normalize(urlPath === "/" ? "/index.html" : urlPath).replace(/^(\.\.[/\\])+/, "");
  const file = join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + sep)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
    return;
  }
  let st;
  try {
    st = await stat(file);
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
    return;
  }
  const etag = `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  // no-cache + ETag: browsers revalidate on reload and get a fast 304 when
  // unchanged, so updates still show up immediately without re-downloading fonts/JS.
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag, "cache-control": "no-cache" });
    res.end();
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "content-length": String(st.size),
    etag,
    "cache-control": "no-cache",
  });
  res.end(await readFile(file));
}

/** Requests from both listeners. `secure` = arrived on the HTTPS listener
 *  from a paired device; LAN-only admin endpoints (pairing) are hidden there. */
async function handle(req: http.IncomingMessage, res: http.ServerResponse, secure: boolean) {
  // Re-check on every request: keep-alive connections outlive the handshake,
  // so a device revoked mid-connection must not get further requests through.
  if (secure && !isPairedRequest(req)) {
    req.socket.destroy();
    return;
  }
  try {
    const path = (req.url ?? "/").split("?")[0];
    // Home network: the API and video need a login (the page itself is just
    // static files; it sends you to /login.html when the API says 401).
    if (!secure) {
      if (await handleAuth(req, res, path)) return;
      if ((path.startsWith("/api/") || path.startsWith("/go2rtc/")) && !isOpenPath(path) && !isLoggedIn(req)) {
        res.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "login" }));
        return;
      }
    }
    if (path === "/api/sources") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(sourcesView()));
      return;
    }
    if (path === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, secure }));
      return;
    }
    if (path === "/api/recordings") {
      await handleRecordings(new URL(req.url!, "http://localhost"), res);
      return;
    }
    if (path === "/api/playback") {
      await handlePlayback(new URL(req.url!, "http://localhost"), res);
      return;
    }
    if (path === "/api/ptz") {
      await handlePtz(req, new URL(req.url!, "http://localhost"), res);
      return;
    }
    if (!secure && (path.startsWith("/api/pair/") || path.startsWith("/api/devices")))
      if (await handlePairing(req, res, path)) return;
    if ((path === "/api/app" || path.startsWith("/app/")) && handleAppDist(req, res, path, secure)) return;
    if (path.startsWith("/go2rtc/")) return proxyToGo2rtc(req, res);
    await serveStatic(req, res);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end("Internal error");
  }
}

/** Proxy the WebSocket upgrade go2rtc uses for MSE/WebRTC playback. */
function handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer) {
  if (!req.url?.startsWith("/go2rtc/")) {
    socket.destroy();
    return;
  }
  const path = req.url.replace(/^\/go2rtc/, "") || "/";
  const [host, port] = go2rtcTarget();
  const up = net.connect(port, host, () => {
    socket.setNoDelay(true);
    up.setNoDelay(true);
    const headers = Object.entries(req.headers)
      .filter(([k]) => k.toLowerCase() !== "cookie")
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
      .join("\r\n");
    up.write(`GET ${path} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if (head.length) up.write(head);
    socket.pipe(up);
    up.pipe(socket);
  });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
  up.on("close", () => socket.destroy());
  socket.on("close", () => up.destroy());
}

/**
 * The plain-HTTP listener is protected only by the admin password (auth.ts),
 * so it must only serve the home network. Clients arriving through the WireGuard tunnel (the VPS, old
 * phone peers) are refused; from outside, the only way in is the HTTPS
 * listener with a paired client certificate.
 */
function fromTunnel(sock: net.Socket): boolean {
  // Read per call: .env.local is loaded after this module is imported. Unset
  // means no tunnel, so nothing is refused; the tunnel setup sets it.
  const prefix = process.env.HUB_TUNNEL_PREFIX ?? "";
  const ip = (sock.remoteAddress ?? "").replace(/^::ffff:/, "");
  return prefix !== "" && ip.startsWith(prefix);
}

const server = http.createServer((req, res) => {
  if (fromTunnel(req.socket)) {
    res.writeHead(403, { "content-type": "text/plain" });
    res.end("Use the HTTPS address with a paired device.");
    return;
  }
  handle(req, res, false);
});
server.on("upgrade", (req, socket, head) => {
  if (fromTunnel(socket as net.Socket) || !isLoggedIn(req)) return socket.destroy();
  handleUpgrade(req, socket as net.Socket, head);
});

/** HTTPS listener for remote access; see tls-server.ts. */
function startTlsServer(): https.Server | null {
  if (process.env.HUB_TLS === "0") return null;
  const port = Number(process.env.HUB_TLS_PORT ?? 8443);
  try {
    ensurePki();
  } catch (err) {
    console.error("[hub] HTTPS disabled: could not set up certificates (is openssl installed?)", (err as Error).message);
    return null;
  }
  const tlsServer = createTlsServer((req, res) => handle(req, res, true), handleUpgrade);
  tlsServer.listen(port, hubHost(), () => {
    console.log(`[hub] HTTPS (paired devices only) on https://${hubHost()}:${port}`);
  });
  return tlsServer;
}

loadEnv();
applyNvrTimezone();
if (!process.env.NVR_USER || !process.env.NVR_PASS)
  console.warn("[hub] NVR_USER/NVR_PASS not set in .env.local — streams will fail to authenticate");

await ensureSources();
void startGo2rtc();
startPtzDetection();
server.listen(hubPort(), hubHost(), () => {
  console.log(`[hub] listening on http://${hubHost()}:${hubPort()}`);
});
const tlsServer = startTlsServer();

// Shut down promptly: open browser connections (live WebSockets, playback
// streams) would otherwise keep server.close() waiting forever, so the hub
// never exited and go2rtc was left behind.
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    console.log(`[hub] ${sig} — shutting down`);
    stopGo2rtc();
    server.close(() => process.exit(0));
    server.closeAllConnections();
    tlsServer?.close();
    tlsServer?.closeAllConnections();
    setTimeout(() => process.exit(0), 1500).unref();
  });
