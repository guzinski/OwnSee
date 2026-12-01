package org.ownsee.app.ui

import android.view.LayoutInflater
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.Stable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.unit.toSize
import android.content.Context
import androidx.media3.ui.PlayerView
import org.ownsee.app.R

private const val ZOOM_MAX = 6f
private const val ZOOM_STEP = 2.5f // double tap

/** How far the viewer's picture is zoomed: scale, then offset from the centre in px. */
@Stable
class ZoomState {
    var scale by mutableFloatStateOf(1f)
        private set
    var offset by mutableStateOf(Offset.Zero)
        private set
    val zoomed get() = scale > 1.001f

    fun reset() {
        scale = 1f
        offset = Offset.Zero
    }

    /** Scale by [factor] keeping [point] (relative to the box centre) where it is, then move by [pan]. */
    fun transform(factor: Float, point: Offset, pan: Offset, size: Size) {
        val s = (scale * factor).coerceIn(1f, ZOOM_MAX)
        val k = s / scale
        val o = point - (point - offset) * k + pan
        // Keep the picture covering the box: no panning past its edges.
        val mx = (s - 1) * size.width / 2
        val my = (s - 1) * size.height / 2
        scale = s
        offset = Offset(o.x.coerceIn(-mx, mx), o.y.coerceIn(-my, my))
    }
}

/**
 * The viewer's video, zoomable like a photo: pinch to zoom, drag to look
 * around once zoomed, double tap to jump in on a spot or back out. A single
 * tap goes to [onTap]. One finger at normal size is left alone, so it
 * doesn't fight anything else. Only [content] scales; draw controls outside.
 */
@Composable
fun ZoomBox(
    state: ZoomState,
    modifier: Modifier = Modifier,
    onTap: () -> Unit = {},
    onDoubleTap: ((rightHalf: Boolean) -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    val tap by rememberUpdatedState(onTap)
    val doubleTap by rememberUpdatedState(onDoubleTap)
    Box(
        modifier
            .clipToBounds()
            .pointerInput(state) {
                var lastTapAt = 0L
                var lastTapPos = Offset.Zero
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val center = Offset(size.width / 2f, size.height / 2f)
                    var multi = false
                    var travelled = 0f
                    var upTime = down.uptimeMillis
                    do {
                        val event = awaitPointerEvent()
                        val fingers = event.changes.count { it.pressed }
                        if (fingers >= 2) multi = true
                        val pan = event.calculatePan()
                        travelled += pan.getDistance()
                        if (multi || state.zoomed) {
                            val zoom = if (fingers >= 2) event.calculateZoom() else 1f
                            val centroid = event.calculateCentroid(useCurrent = true)
                            val point = if (centroid == Offset.Unspecified) Offset.Zero else centroid - center
                            state.transform(zoom, point, pan, size.toSize())
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                        upTime = event.changes.maxOf { it.uptimeMillis }
                    } while (event.changes.any { it.pressed })
                    val quick = upTime - down.uptimeMillis < viewConfiguration.longPressTimeoutMillis
                    if (multi || !quick || travelled > viewConfiguration.touchSlop) return@awaitEachGesture
                    val now = upTime
                    if (now - lastTapAt < viewConfiguration.doubleTapTimeoutMillis &&
                        (down.position - lastTapPos).getDistance() < viewConfiguration.touchSlop * 3
                    ) {
                        val dt = doubleTap
                        if (dt != null) {
                            dt(down.position.x >= size.width / 2f)
                        } else if (state.zoomed) {
                            state.reset()
                        } else {
                            state.transform(ZOOM_STEP, down.position - center, Offset.Zero, size.toSize())
                        }
                        lastTapAt = 0L
                    } else {
                        lastTapAt = now
                        lastTapPos = down.position
                        tap()
                    }
                }
            },
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = state.scale
                    scaleY = state.scale
                    translationX = state.offset.x
                    translationY = state.offset.y
                },
        ) { content() }
    }
}

/** A PlayerView on a TextureView, so [ZoomBox] can scale it (a SurfaceView wouldn't follow). */
fun texturePlayerView(c: Context): PlayerView =
    LayoutInflater.from(c).inflate(R.layout.texture_player_view, null) as PlayerView
