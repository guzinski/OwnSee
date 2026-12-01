package org.ownsee.app.ui

import android.graphics.Color as AndroidColor
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.delay
import org.ownsee.app.R

private const val STATUS_NONE = 0
private const val STATUS_CONNECTING = 1
private const val STATUS_RECONNECTING = 2

/**
 * A live camera stream (fragmented MP4 from go2rtc) in a native ExoPlayer,
 * decoded by the phone's hardware decoder (H.264 and H.265).
 *
 * The player only exists while the app is in the foreground, so a
 * backgrounded app stops pulling video over mobile data.
 *
 * `stretch` fills the box instead of letterboxing. The grid uses it because
 * some cameras send their sub stream at 720x576 (5:4) with a squeezed 16:9
 * picture; the tile is already the camera's real 16:9 shape.
 */
@OptIn(UnstableApi::class)
@Composable
fun LiveVideo(
    url: String,
    modifier: Modifier = Modifier,
    keepScreenOn: Boolean = false,
    stretch: Boolean = false,
    zoomable: Boolean = false, // draw on a TextureView so a ZoomBox can scale it
) {
    val ctx = LocalContext.current
    val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    val started = lifecycleState.isAtLeast(Lifecycle.State.STARTED)
    var status by remember(url) { mutableStateOf(STATUS_CONNECTING) }

    val player = remember(url, started) {
        if (!started) null
        else ExoPlayer.Builder(ctx)
            // Small buffers: start fast and stay close to real time.
            .setLoadControl(
                DefaultLoadControl.Builder()
                    .setBufferDurationsMs(500, 2_000, 100, 250)
                    .build(),
            )
            .build()
            .apply {
                volume = 0f
                setMediaItem(MediaItem.fromUri(url))
                prepare()
                playWhenReady = true
            }
    }

    DisposableEffect(player) {
        val p = player ?: return@DisposableEffect onDispose {}
        val listener = object : Player.Listener {
            override fun onPlaybackStateChanged(state: Int) {
                status = when (state) {
                    Player.STATE_READY -> STATUS_NONE
                    Player.STATE_BUFFERING -> if (p.currentPosition == 0L) STATUS_CONNECTING else STATUS_NONE
                    else -> status
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                status = STATUS_RECONNECTING
            }
        }
        p.addListener(listener)
        onDispose {
            p.removeListener(listener)
            p.release()
        }
    }

    // Keep the stream live: reconnect after errors, and play slightly faster
    // when video piles up in the buffer (network bursts), so delay doesn't grow.
    LaunchedEffect(player) {
        val p = player ?: return@LaunchedEffect
        while (true) {
            delay(1_000)
            if (p.playerError != null || p.playbackState == Player.STATE_ENDED) {
                delay(1_500)
                p.setMediaItem(MediaItem.fromUri(url))
                p.prepare()
                p.play()
                continue
            }
            val ahead = p.totalBufferedDuration
            val speed = p.playbackParameters.speed
            when {
                ahead > 2_500 && speed < 1.5f -> p.setPlaybackSpeed(1.5f)
                ahead > 1_000 && speed == 1f -> p.setPlaybackSpeed(1.2f)
                ahead < 350 && speed != 1f -> p.setPlaybackSpeed(1f)
            }
        }
    }

    Box(modifier.background(Color.Black)) {
        if (player != null) {
            AndroidView(
                factory = { c ->
                    (if (zoomable) texturePlayerView(c) else PlayerView(c)).apply {
                        useController = false
                        resizeMode = if (stretch) AspectRatioFrameLayout.RESIZE_MODE_FILL
                        else AspectRatioFrameLayout.RESIZE_MODE_FIT
                        setShutterBackgroundColor(AndroidColor.BLACK)
                        isClickable = false
                        isFocusable = false
                    }
                },
                update = {
                    it.player = player
                    it.keepScreenOn = keepScreenOn
                },
                onRelease = { it.player = null },
                modifier = Modifier.fillMaxSize(),
            )
        }
        if (status != STATUS_NONE) {
            Text(
                stringResource(if (status == STATUS_CONNECTING) R.string.connecting else R.string.reconnecting),
                Modifier.align(Alignment.Center),
                style = MaterialTheme.typography.bodySmall,
                color = Color.White,
            )
        }
    }
}
