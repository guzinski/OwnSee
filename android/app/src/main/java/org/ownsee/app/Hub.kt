package org.ownsee.app

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.json.JSONArray

/** One viewable stream of a camera ("main" = HD, "sub" = low-res). */
data class StreamRef(val id: String, val quality: String)

data class CameraInfo(
    val id: String,
    val name: String,
    val channel: Int,
    val streams: List<StreamRef>,
    /** The hub found pan/tilt on this camera (see /api/ptz). */
    val ptz: Boolean = false,
) {
    /** The stream of the given quality, or any stream if that one is missing. */
    fun stream(quality: String): StreamRef? =
        streams.firstOrNull { it.quality == quality } ?: streams.firstOrNull()
}

/** One NVR recording segment (the NVR records 5-minute files, local time). */
/** `size` is the NVR file size in bytes (0 if unknown); the download is a
 *  little smaller, since audio is dropped. */
data class Segment(val fileName: String, val begin: String, val end: String, val size: Long = 0) {
    /** "HH" of the start time; begin is "YYYY-MM-DD HH:MM:SS". */
    val hour: String get() = begin.substring(11, 13)
    val minute: String get() = begin.substring(14, 16)

    /** Length in seconds from begin/end. The NVR stream carries no duration of
     *  its own, so the seek bar needs this; falls back to 5 min like the hub. */
    val durationSec: Long
        get() = runCatching {
            val f = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
            java.time.Duration.between(
                java.time.LocalDateTime.parse(begin, f),
                java.time.LocalDateTime.parse(end, f),
            ).seconds.coerceAtLeast(1)
        }.getOrDefault(300)
}

/**
 * Client for the Camera Hub HTTP API. Blocking calls: run them off the main
 * thread. The same endpoints serve the web UI, so this is the app's contract
 * with the hub.
 */
class HubClient(
    val baseUrl: String,
    /** Shown when the hub answers 401: on the home network it needs a login,
     *  which the app doesn't do; it uses its certificate instead. */
    private val notPaired: String = "HTTP 401",
) {

    fun cameras(): List<CameraInfo> {
        val sources = JSONArray(get("/api/sources"))
        val out = mutableListOf<CameraInfo>()
        for (i in 0 until sources.length()) {
            val cams = sources.getJSONObject(i).getJSONArray("cameras")
            for (j in 0 until cams.length()) {
                val c = cams.getJSONObject(j)
                val st = c.getJSONArray("streams")
                out += CameraInfo(
                    id = c.getString("id"),
                    name = c.getString("name"),
                    channel = c.optInt("channel"),
                    ptz = c.optBoolean("ptz", false),
                    streams = (0 until st.length()).map {
                        val s = st.getJSONObject(it)
                        StreamRef(s.getString("id"), s.getString("quality"))
                    },
                )
            }
        }
        return out
    }

    /** Segments for one local calendar day, date = "YYYY-MM-DD". */
    fun recordings(cameraId: String, date: String): List<Segment> {
        val arr = JSONArray(get("/api/recordings?camera=${enc(cameraId)}&date=${enc(date)}"))
        return (0 until arr.length()).map {
            val r = arr.getJSONObject(it)
            Segment(r.getString("fileName"), r.getString("begin"), r.getString("end"), r.optLong("size", 0))
        }
    }

    /**
     * Live stream as fragmented MP4 through the hub's go2rtc proxy. The bare
     * "mp4" flag lets go2rtc send H.265 as well; without it only H.264 is
     * offered and H.265 cameras never start.
     */
    fun liveUrl(streamId: String): String =
        "$baseUrl/go2rtc/api/stream.mp4?src=${enc(streamId)}&mp4"

    /** One JPEG frame of a live stream, from go2rtc. */
    fun snapshotUrl(streamId: String): String =
        "$baseUrl/go2rtc/api/frame.jpeg?src=${enc(streamId)}"

    /** A recording as a stream; [offsetSec] > 0 starts that far into the file. */
    fun playbackUrl(cameraId: String, seg: Segment, offsetSec: Long = 0, sd: Boolean = false): String =
        "$baseUrl/api/playback?camera=${enc(cameraId)}&file=${enc(seg.fileName)}" +
            "&begin=${enc(seg.begin)}&end=${enc(seg.end)}" +
            (if (offsetSec > 0) "&offset=$offsetSec" else "") +
            (if (sd) "&quality=sd" else "")

    /** The same recording as a file download (see Downloads). */
    fun downloadUrl(cameraId: String, seg: Segment): String = playbackUrl(cameraId, seg) + "&download=1"

    /**
     * Pan/tilt: move = "up", "down", "left", "right" or "stop". Repeat a move
     * while the button is held (the hub stops the camera if repeats stop
     * coming); send "stop" on release.
     */
    fun ptz(cameraId: String, move: String) {
        val conn = URL("$baseUrl/api/ptz?camera=${enc(cameraId)}&move=${enc(move)}").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 5_000
        conn.readTimeout = 8_000
        try {
            val code = conn.responseCode
            if (code == 401) throw IOException(notPaired)
            if (code !in 200..299) throw IOException("HTTP $code")
        } finally {
            conn.disconnect()
        }
    }

    private fun get(path: String): String {
        val conn = URL(baseUrl + path).openConnection() as HttpURLConnection
        conn.connectTimeout = 8_000
        // A day's recording list needs several NVR queries, so allow a while.
        conn.readTimeout = 30_000
        try {
            val code = conn.responseCode
            val body = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code == 401) throw IOException(notPaired)
            if (code !in 200..299) throw IOException("HTTP $code ${body.take(200)}".trim())
            return body
        } finally {
            conn.disconnect()
        }
    }

    private fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")
}
