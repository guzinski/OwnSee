package org.ownsee.app.ui

import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.SeekPoint
import androidx.media3.extractor.mp4.FragmentedMp4Extractor
import androidx.media3.extractor.text.SubtitleParser

/**
 * Makes the hub's recording stream seekable in ExoPlayer.
 *
 * The hub sends each recording as fragmented MP4 generated on the fly, with
 * no index (sidx) and no length. ExoPlayer calls that unseekable, and turns
 * every seek into "start again from 0": a new request to the NVR, a stall,
 * and the video back at the beginning.
 *
 * Here the extractor reports a seek map that is seekable, with the segment's
 * known length. A seek into what has already arrived (ahead, or behind within
 * the back buffer) then just moves within the buffer. A seek outside it
 * restarts the download from the file's start and skips to the target, which
 * is slow but lands in the right place.
 */
@OptIn(UnstableApi::class)
class SeekableFmp4Factory(private val durationUs: Long) : ExtractorsFactory {
    override fun createExtractors(): Array<Extractor> =
        arrayOf(SeekableExtractor(FragmentedMp4Extractor(SubtitleParser.Factory.UNSUPPORTED), durationUs))
}

@OptIn(UnstableApi::class)
private class SeekableExtractor(private val inner: Extractor, private val durationUs: Long) : Extractor by inner {
    override fun init(output: ExtractorOutput) {
        inner.init(object : ExtractorOutput by output {
            override fun seekMap(seekMap: SeekMap) = output.seekMap(FromStart(durationUs))
        })
    }
}

/** Seekable anywhere; the only place to (re)start reading is the file's start. */
@OptIn(UnstableApi::class)
private class FromStart(private val durationUs: Long) : SeekMap {
    override fun isSeekable() = true
    override fun getDurationUs() = durationUs
    override fun getSeekPoints(timeUs: Long) = SeekMap.SeekPoints(SeekPoint.START)
}
