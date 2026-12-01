package org.ownsee.app.ui

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.unit.DpSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.material3.Icon
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.isActive
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.media3.exoplayer.ExoPlayer
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.time.LocalDate
import java.time.LocalDateTime
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.ownsee.app.CameraInfo
import org.ownsee.app.Downloads
import org.ownsee.app.HubClient
import org.ownsee.app.R
import org.ownsee.app.Segment
import org.ownsee.app.Snapshots

/**
 * A recording in progress: the day's segments, where playback started, and
 * how far into that first segment (seconds; set by a seek past the buffer).
 */
private data class Playback(val segments: List<Segment>, val start: Int, val offsetSec: Long = 0, val nonce: Int = 0)

/**
 * One camera. It opens live in HD; picking a day and hour below plays that
 * recording in the same place, and "Back to live" returns. In landscape the
 * video fills the screen and a tap shows its controls.
 */
@Composable
fun ViewerScreen(hub: HubClient, camera: CameraInfo, onBack: () -> Unit) {
    val activity = LocalActivity.current
    val ctx = LocalContext.current
    val prefs = remember { ctx.getSharedPreferences("ownsee", android.content.Context.MODE_PRIVATE) }
    val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val today = remember { LocalDate.now() }
    val nowHour = remember { LocalDateTime.now().hour }

    var date by remember { mutableStateOf(today) }
    var attempt by remember { mutableIntStateOf(0) }
    var segments by remember { mutableStateOf<Load<List<Segment>>>(Load.Loading) }
    var playback by remember { mutableStateOf<Playback?>(null) }
    var current by remember { mutableStateOf<Int?>(null) } // playing segment
    var paused by remember { mutableStateOf(false) }
    var ptzOn by remember { mutableStateOf(false) } // pan/tilt pad shown
    var sdMode by remember { mutableStateOf(prefs.getBoolean("sd_mode", false)) }

    LaunchedEffect(date, attempt) {
        segments = Load.Loading
        segments = runCatching { withContext(Dispatchers.IO) { hub.recordings(camera.id, date.toString()) } }
            .fold({ Load.Ok(it) }, { Load.Err(it.message ?: it.javaClass.simpleName) })
    }

    val goLive = {
        playback = null
        current = null
        paused = false
    }
    val forcedLandscape = {
        activity?.requestedOrientation == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    }
    val toggleFullScreen = {
        activity?.requestedOrientation = when {
            forcedLandscape() -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            // Landscape only because the phone was turned: hold portrait until leaving.
            landscape -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
            else -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        }
    }
    // Back from forced fullscreen returns to portrait first.
    val goBack = {
        if (forcedLandscape()) activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        else onBack()
    }

    BackHandler(onBack = goBack)
    DisposableEffect(Unit) {
        onDispose { activity?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
    }
    ViewerSystemBars(hidden = landscape)

    // Auto-hide controls after a few seconds of playback (like YouTube/Netflix);
    // tapping the video brings them back, and pausing or scrubbing keeps them up.
    var chrome by remember { mutableStateOf(true) }
    var chromeTick by remember { mutableIntStateOf(0) }
    var scrubbing by remember { mutableStateOf(false) }
    val showChrome = {
        chrome = true
        chromeTick++
    }
    LaunchedEffect(chrome, paused, scrubbing, playback, chromeTick) {
        if (chrome && !paused && !scrubbing) {
            delay(3_500)
            chrome = false
        }
    }
    LaunchedEffect(paused) {
        if (paused) chrome = true
    }

    val seg = current?.let { i -> playback?.segments?.getOrNull(i) }
    // The recording player publishes itself here so the control bar can show a
    // seek slider; null while live or between recordings.
    var recPlayer by remember { mutableStateOf<ExoPlayer?>(null) }
    // Brief "+10s" / "-10s" feedback badge on double-tap skip.
    var skipBadge by remember { mutableStateOf<Int?>(null) }
    var skipBadgeTick by remember { mutableIntStateOf(0) }
    LaunchedEffect(skipBadgeTick) {
        if (skipBadge != null) {
            delay(700)
            skipBadge = null
        }
    }

    Column(Modifier.fillMaxSize().background(Ground)) {
        Box(
            (if (landscape) Modifier.fillMaxSize() else Modifier.fillMaxWidth())
                .clip(if (landscape) RectangleShape else RoundedCornerShape(bottomStart = 28.dp, bottomEnd = 28.dp))
                .background(Color.Black),
        ) {
            val videoModifier =
                if (landscape) Modifier.fillMaxSize()
                else Modifier.fillMaxWidth().statusBarsPadding().aspectRatio(16f / 9f)
            val p = playback
            val offsetMs = if (p != null && current == p.start) p.offsetSec * 1000L else 0L
            // Pinch to zoom, like a photo. Starts unzoomed for each new stream
            // and when the phone turns. A tap shows or hides the controls; on
            // recordings, double-tapping left/right skips -10s/+10s.
            val zoom = remember(p, landscape) { ZoomState() }
            ZoomBox(
                zoom,
                videoModifier,
                onTap = { chrome = !chrome },
                onDoubleTap = if (p != null) {
                    { right ->
                        val deltaSec = if (right) 10 else -10
                        skipBadge = deltaSec
                        skipBadgeTick++
                        val i = current
                        val player = recPlayer
                        if (i != null && i in p.segments.indices && player != null) {
                            val durMs = p.segments[i].durationSec * 1000L
                            val nowMs = offsetMs + player.currentPosition.coerceAtLeast(0L)
                            val bufMs = offsetMs + player.bufferedPosition.coerceAtLeast(0L)
                            val lastMs = (durMs - 2_000L).coerceAtLeast(0L)
                            val target = (nowMs + deltaSec * 1000L).coerceIn(0L, lastMs)
                            if (target in (nowMs - 115_000L).coerceAtLeast(offsetMs)..(bufMs - 500L)) {
                                player.seekTo(target - offsetMs)
                            } else {
                                player.stop()
                                playback = Playback(p.segments, i, target / 1000L, p.nonce + 1)
                                paused = false
                            }
                        }
                    }
                } else null,
            ) {
                if (p == null) {
                    camera.stream(if (sdMode) "sub" else "main")?.let {
                        LiveVideo(hub.liveUrl(it.id), Modifier.fillMaxSize(), keepScreenOn = true, zoomable = true)
                    }
                } else {
                    RecordingPlayer(hub, camera, p.segments, p.start, paused, p.offsetSec, sd = sdMode, nonce = p.nonce, onSegment = { current = it }, onPlayer = { recPlayer = it }, modifier = Modifier.fillMaxSize())
                }
            }
            skipBadge?.let { delta ->
                Text(
                    if (delta > 0) "+${delta}s" else "${delta}s",
                    Modifier
                        .align(if (delta > 0) Alignment.CenterEnd else Alignment.CenterStart)
                        .padding(horizontal = 36.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0xB80A1414))
                        .padding(horizontal = 14.dp, vertical = 7.dp),
                    style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                    color = Color.White,
                )
            }
            val showPad = ptzOn && camera.ptz && playback == null
            if (chrome) {
                VideoControls(
                    hub, camera,
                    seg = seg,
                    date = date,
                    today = today,
                    paused = paused,
                    sd = sdMode,
                    player = if (seg != null) recPlayer else null,
                    // The player's clock starts at the offset only in the segment it began in.
                    offsetMs = offsetMs,
                    onSeekFar = { ms ->
                        showChrome()
                        val i = current
                        if (p != null && i != null && i in p.segments.indices) {
                            // Close the old HTTP/DVRIP stream immediately before the new offset connects.
                            recPlayer?.stop()
                            val last = (p.segments[i].durationSec - 2).coerceAtLeast(0L) // the hub needs some file left
                            playback = Playback(p.segments, i, (ms / 1000).coerceIn(0L, last), p.nonce + 1)
                            paused = false
                        }
                    },
                    onScrubbing = { scrubbing = it; if (!it) showChrome() },
                    onToggleSd = {
                        sdMode = !sdMode
                        prefs.edit().putBoolean("sd_mode", sdMode).apply()
                        showChrome()
                        val i = current
                        if (p != null && i != null && i in p.segments.indices) {
                            val posSec = (offsetMs + (recPlayer?.currentPosition?.coerceAtLeast(0L) ?: 0L)) / 1000L
                            recPlayer?.stop()
                            val last = (p.segments[i].durationSec - 2).coerceAtLeast(0L)
                            playback = Playback(p.segments, i, posSec.coerceIn(0L, last), p.nonce + 1)
                        }
                    },
                    onBack = goBack,
                    onPause = { paused = !paused; showChrome() },
                    onLive = { goLive(); showChrome() },
                    onFullScreen = { toggleFullScreen(); showChrome() },
                    ptzOn = ptzOn,
                    onPtz = { ptzOn = !ptzOn; showChrome() },
                    modifier = Modifier.matchParentSize(),
                )
            }
            // Landscape: over the right edge, and kept while the other controls
            // hide, so a held move isn't cut off.
            if (landscape && showPad) {
                PtzPad(hub, camera, Modifier.align(Alignment.CenterEnd).padding(end = 16.dp))
            }
        }

        if (!landscape) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // Portrait: below the video, which is too short to hold it
                // without covering the controls.
                if (playback == null && ptzOn && camera.ptz) {
                    PtzPad(hub, camera, Modifier.align(Alignment.CenterHorizontally))
                }
                DayStrip(date, today) {
                    date = it
                    goLive()
                }
                RecordingPicker(
                    segments, date, today, nowHour, current,
                    onPlay = { list, index ->
                        playback = Playback(list, index)
                        current = index
                        paused = false
                    },
                    onRetry = { attempt++ },
                )
                DownloadStatus()
            }
        }
    }
}

/** What sits on the video: back and live state on top, the rest along the bottom. */
@Composable
private fun VideoControls(
    hub: HubClient,
    camera: CameraInfo,
    seg: Segment?,
    date: LocalDate,
    today: LocalDate,
    paused: Boolean,
    sd: Boolean,
    player: ExoPlayer?,
    offsetMs: Long,
    onSeekFar: (Long) -> Unit,
    onScrubbing: (Boolean) -> Unit,
    onToggleSd: () -> Unit,
    onBack: () -> Unit,
    onPause: () -> Unit,
    onLive: () -> Unit,
    onFullScreen: () -> Unit,
    ptzOn: Boolean,
    onPtz: () -> Unit,
    modifier: Modifier,
) {
    Box(modifier) {
        Row(
            Modifier.fillMaxWidth().statusBarsPadding().padding(12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RoundIconButton(Icons.Back, stringResource(R.string.back), onBack, size = 44.dp)
            if (seg == null) LivePill()
            else Text(
                stringResource(R.string.back_to_live),
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(Color.White)
                    .clickable(onClick = onLive)
                    .padding(horizontal = 14.dp, vertical = 9.dp),
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold),
                color = LiveGreen,
            )
        }
        Column(
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .background(Brush.verticalGradient(listOf(Color.Transparent, Color(0xB80A1414))))
                .padding(start = 12.dp, end = 12.dp, top = 24.dp, bottom = 12.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (seg != null) {
                    RoundIconButton(
                        if (paused) Icons.Play else Icons.Pause,
                        stringResource(if (paused) R.string.play else R.string.pause),
                        onPause,
                    )
                }
                // No title over the video (the user asked for it gone); the
                // panel below shows a recording's time.
                Spacer(Modifier.weight(1f))
                QualityButton(sd = sd, onClick = onToggleSd)
                if (seg == null && camera.ptz) {
                    RoundIconButton(Icons.Move, stringResource(R.string.move_camera), onPtz, selected = ptzOn)
                }
                if (seg == null) SaveFrameButton(hub, camera) else DownloadButton(hub, camera, seg)
                RoundIconButton(Icons.FullScreen, stringResource(R.string.full_screen), onFullScreen)
            }
            if (player != null && seg != null) RecordingSeekBar(player, seg.durationSec * 1000L, offsetMs, onSeekFar, onScrubbing)
        }
    }
}

@Composable
private fun QualityButton(sd: Boolean, onClick: () -> Unit) {
    val label = stringResource(if (sd) R.string.quality_hd else R.string.quality_sd)
    Box(
        Modifier
            .size(40.dp)
            .clip(CircleShape)
            .background(if (sd) Ink else Color.White)
            .semantics {
                contentDescription = label
                role = Role.Button
            }
            .clickable(onClick = onClick),
        Alignment.Center,
    ) {
        Text(
            if (sd) "SD" else "HD",
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold),
            color = if (sd) Color.White else Ink,
        )
    }
}

/**
 * Progress + scrubber for the playing recording. The NVR stream has no
 * duration of its own, so [durationMs] (the segment's known length) is the
 * denominator for the position. Seeking is clamped to what's buffered, since
 * the stream is generated forward and the far end isn't there to jump to yet.
 */
@Composable
@OptIn(ExperimentalMaterial3Api::class) // custom slider track
private fun RecordingSeekBar(
    player: ExoPlayer,
    durationMs: Long,
    offsetMs: Long,
    onSeekFar: (Long) -> Unit,
    onScrubbing: (Boolean) -> Unit,
) {
    // Positions here are in the whole file's time: the player's own clock
    // starts at [offsetMs] when playback began partway in.
    var position by remember(player, offsetMs) { mutableStateOf(offsetMs) }
    var buffered by remember(player, offsetMs) { mutableStateOf(offsetMs) }
    var scrub by remember { mutableStateOf<Float?>(null) }
    LaunchedEffect(player, offsetMs) {
        while (true) {
            if (scrub == null) {
                position = offsetMs + player.currentPosition.coerceAtLeast(0L)
                buffered = offsetMs + player.bufferedPosition.coerceAtLeast(0L)
            }
            delay(300)
        }
    }
    val denom = durationMs.coerceAtLeast(1L)
    val value = (scrub ?: position.toFloat() / denom).coerceIn(0f, 1f)
    val loaded = (maxOf(buffered, position).toFloat() / denom).coerceIn(0f, 1f)
    val interaction = remember { MutableInteractionSource() }
    val colors = SliderDefaults.colors(thumbColor = Color.White)
    Slider(
        value = value,
        onValueChange = {
            if (scrub == null) onScrubbing(true)
            scrub = it
        },
        onValueChangeFinished = {
            onScrubbing(false)
            scrub?.let {
                val target = (it * denom).toLong()
                val now = position
                position = target
                // Already here (ahead, or within the 2 minutes kept behind):
                // move within the buffer. Anywhere else: load from that point.
                if (target in (now - 115_000L).coerceAtLeast(offsetMs)..(buffered - 500L)) {
                    player.seekTo(target - offsetMs)
                } else {
                    onSeekFar(target)
                }
            }
            scrub = null
        },
        interactionSource = interaction,
        colors = colors,
        thumb = { SliderDefaults.Thumb(interaction, colors = colors, thumbSize = DpSize(16.dp, 16.dp)) },
        // Played (white), arrived (light), not received yet (faint), as on the web.
        track = {
            Canvas(Modifier.fillMaxWidth().height(6.dp)) {
                val r = CornerRadius(size.height / 2)
                drawRoundRect(Color.White.copy(alpha = 0.2f), cornerRadius = r)
                drawRoundRect(Color.White.copy(alpha = 0.55f), size = size.copy(width = size.width * loaded), cornerRadius = r)
                drawRoundRect(Color.White, size = size.copy(width = size.width * value), cornerRadius = r)
            }
        },
        modifier = Modifier.fillMaxWidth().height(28.dp),
    )
}

/** Up, left/right, down. Hold a button to move the camera. */
@Composable
private fun PtzPad(hub: HubClient, camera: CameraInfo, modifier: Modifier = Modifier) {
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        PtzButton(hub, camera, "up", Icons.Up, stringResource(R.string.move_up))
        Row(horizontalArrangement = Arrangement.spacedBy(48.dp)) {
            PtzButton(hub, camera, "left", Icons.Left, stringResource(R.string.move_left))
            PtzButton(hub, camera, "right", Icons.Right, stringResource(R.string.move_right))
        }
        PtzButton(hub, camera, "down", Icons.Down, stringResource(R.string.move_down))
    }
}

/**
 * Moves while pressed. The move is repeated every 400 ms because the hub stops
 * the camera by itself when repeats stop coming; release sends "stop" after
 * the last request has finished, so the stop can't overtake the start.
 */
@Composable
private fun PtzButton(hub: HubClient, camera: CameraInfo, move: String, icon: ImageVector, label: String) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var held by remember { mutableStateOf(false) }
    val failed = stringResource(R.string.move_failed)
    Box(
        Modifier
            .size(48.dp)
            .clip(CircleShape)
            .background(if (held) Ink else Color.White.copy(alpha = 0.9f))
            .semantics {
                contentDescription = label
                role = Role.Button
            }
            .pointerInput(camera.id, move) {
                detectTapGestures(onPress = {
                    held = true
                    val job = scope.launch(Dispatchers.IO) {
                        val ok = runCatching { hub.ptz(camera.id, move) }.isSuccess
                        if (!ok) {
                            withContext(Dispatchers.Main) { Toast.makeText(ctx, failed, Toast.LENGTH_SHORT).show() }
                            return@launch
                        }
                        while (isActive) {
                            delay(400)
                            runCatching { hub.ptz(camera.id, move) }
                        }
                    }
                    try {
                        tryAwaitRelease()
                    } finally {
                        held = false
                        scope.launch(Dispatchers.IO + NonCancellable) {
                            job.cancelAndJoin()
                            runCatching { hub.ptz(camera.id, "stop") }
                        }
                    }
                })
            },
        Alignment.Center,
    ) {
        Icon(icon, null, tint = if (held) Color.White else Ink, modifier = Modifier.size(22.dp))
    }
}

@Composable
private fun LivePill() {
    Row(
        Modifier
            .background(Color.White, RoundedCornerShape(999.dp))
            .padding(horizontal = 10.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(8.dp).background(LiveGreen, CircleShape))
        Text(
            stringResource(R.string.live),
            style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.SemiBold),
            color = LiveGreen,
        )
    }
}

/** Saves the current live frame to the phone (Pictures/OwnSee). */
@Composable
private fun SaveFrameButton(hub: HubClient, camera: CameraInfo) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var saving by remember { mutableStateOf(false) }
    RoundIconButton(
        Icons.Camera,
        stringResource(R.string.save_photo),
        enabled = !saving,
        onClick = {
            val stream = camera.stream("main") ?: return@RoundIconButton
            saving = true
            scope.launch {
                val name = Downloads.fileName(camera.name, LocalDateTime.now().toString().take(19).replace('T', ' '))
                    .removeSuffix(".mp4") + ".jpg"
                val result = runCatching { Snapshots.save(ctx, hub.snapshotUrl(stream.id), name) }
                saving = false
                val message = result.fold(
                    { ctx.getString(R.string.photo_saved) },
                    { ctx.getString(R.string.photo_failed, it.message ?: it.javaClass.simpleName) },
                )
                Toast.makeText(ctx, message, Toast.LENGTH_SHORT).show()
            }
        },
    )
}

/**
 * The video runs under the status bar, so its icons go light while this screen
 * shows. When [hidden], status and navigation bars hide; a swipe from an edge
 * shows them briefly.
 */
@Composable
private fun ViewerSystemBars(hidden: Boolean) {
    val activity = LocalActivity.current
    val view = LocalView.current
    DisposableEffect(hidden) {
        val window = activity?.window
        val controller = window?.let { WindowCompat.getInsetsController(it, view) }
        if (controller != null) {
            controller.isAppearanceLightStatusBars = false
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (hidden) controller.hide(WindowInsetsCompat.Type.systemBars())
            else controller.show(WindowInsetsCompat.Type.systemBars())
        }
        onDispose {
            controller?.show(WindowInsetsCompat.Type.systemBars())
            controller?.isAppearanceLightStatusBars = true
        }
    }
}
