// SPDX-License-Identifier: MIT
/**
 * DeckMedia — drives the synth/media effect's imageTex uniform from a
 * camera stream or a local file (image / video).
 *
 * The util programs "Camera Input" and "Media Input" both compile to
 *
 *     search synth
 *     media().write(o0)
 *     render(o0)
 *
 * Same DSL, different source — DeckMedia is what tells the renderer
 * which pixels to upload into that media() call's imageTex texture.
 *
 * Reuses the same updateTextureFromSource pattern the mixer uses to
 * pull deck canvases into its imageTex inputs (see js/mixer.js); the
 * call is cheap to repeat per frame on a stable source.
 */

import { createSyncCameraSession } from './sync/cameraSession.js'
import { canQueueSyncCamera } from './sync/cameraFrameQueue.js'

import { extractEffectsFromDsl } from './noisemaker/bundle.js'

// The bundle resolves `media()` (with `search synth`) to "synth.media".
// Some other call sites in the noisemaker code use "synth/media"; we
// accept either to be defensive against future bundle changes.
const MEDIA_EFFECT_KEYS = new Set(['synth.media', 'synth/media'])

export class DeckMedia {
    constructor({ deck, onError = () => {} }) {
        this._onError = onError
        this._generation = 0
        this._frameQueue = null
        this._frameCleanup = Promise.resolve()
        this._queuedCamera = false
        this._frameError = null
        this.deck = deck
        this._source = null         // 'camera' | 'file' | null
        this._label = ''            // device label or file name
        this._cameraDeviceId = ''   // settled deviceId of the live camera
        this._video = null          // <video>
        this._stream = null         // MediaStream
        this._objectUrl = null      // active blob: URL for a file source
        this._mediaStepIndex = null // discovered from compiled pipeline
        this._endedTrack = null     // track watched for a device loss
        this._endedListener = null  // its ended handler
    }

    get active() { return this._source }
    get hasLiveMedia() { return this._source === 'camera' || (this._source === 'file' && Boolean(this._objectUrl)) }
    get currentLabel() { return this._label }
    /** Best-effort deviceId of the currently-running camera. Empty
     *  when no camera is active or the browser didn't report one. */
    get currentCameraDeviceId() { return this._cameraDeviceId }

    /** True if the deck is currently running a program with media(). */
    isMediaProgram() {
        return this._discoverMediaStep() != null
    }

    /** Walk the deck's compiled pipeline to find the synth/media step
     *  index. Returns null if no media() in the current DSL. */
    _discoverMediaStep() {
        const dsl = this.deck._currentDsl
        if (!dsl) return null
        try {
            const effects = extractEffectsFromDsl(dsl) || []
            for (const e of effects) {
                if (MEDIA_EFFECT_KEYS.has(e.effectKey)) return e.temp ?? e.stepIndex
            }
        } catch { /* ignore */ }
        return null
    }

    async listCameras() {
        if (!navigator.mediaDevices?.enumerateDevices) return []
        try {
            const devs = await navigator.mediaDevices.enumerateDevices()
            return devs.filter(d => d.kind === 'videoinput')
        } catch (err) {
            console.warn('[DeckMedia] enumerateDevices failed', err)
            return []
        }
    }

    async setCamera(deviceId = '') {
        const stopping = this.stop()
        const generation = this._generation
        await stopping
        if (generation !== this._generation) return
        const constraints = {
            video: deviceId ? { deviceId: { exact: deviceId } } : true,
            audio: false
        }
        let stream
        try {
            stream = await navigator.mediaDevices.getUserMedia(constraints)
        } catch (err) {
            if (generation !== this._generation) return
            throw new Error(`camera access failed: ${err?.message || err.name}`)
        }
        if (generation !== this._generation) {
            stream.getTracks().forEach(track => track.stop())
            return
        }
        const track = stream.getVideoTracks()[0]
        this._stream = stream
        this._label = track?.label || 'camera'
        // A camera that disappears ends its track. Send that loss to the
        // same failure surface the Sync camera path uses, so the deck stops
        // presenting the last frame as a live camera.
        if (track) {
            this._endedTrack = track
            this._endedListener = () => {
                // The track can end while the open is still settling: the
                // video element carries the stream before the open marks the
                // source. Accept that loss too, so a camera that dies during
                // the open never becomes an active source. stop() advances
                // the generation, which aborts the rest of the open.
                if (generation !== this._generation || this._stream !== stream) return
                const error = new Error('camera track ended')
                void this.stop()
                this._onError(error)
            }
            track.addEventListener('ended', this._endedListener)
        }
        // After getUserMedia, the track settles to a real deviceId
        // even when called with no constraint — use that so the UI
        // can re-select the active device after the next refresh.
        this._cameraDeviceId = track?.getSettings?.().deviceId || deviceId || ''
        this._ensureVideo()
        this._video.srcObject = stream
        await this._video.play().catch(() => { /* autoplay may need retry */ })
        if (generation !== this._generation) return
        this._source = 'camera'
        this._queuedCamera = canQueueSyncCamera(track)
        if (this._queuedCamera) {
            let queue
            try { queue = await createSyncCameraSession(track, {
                stream,
                isCurrent: () => generation === this._generation && this._source === 'camera' && this._stream === stream,
                upload: frame => this._uploadSource(frame),
                onError: error => {
                    if (generation !== this._generation) return
                    void this.stop()
                    this._frameError = error
                    this._onError(error)
                }
            }) } catch (error) {
                if (generation !== this._generation) return
                await this.stop()
                throw error
            }
            if (generation !== this._generation) { await queue?.stop(); return }
            this._frameQueue = queue
        }
    }

    async setFile(file) {
        if (!file) return
        const stopping = this.stop()
        const generation = this._generation
        await stopping
        if (generation !== this._generation) return
        if (!file.type.startsWith('video/')) {
            const result = await this.deck.setImage(file)
            if (generation !== this._generation || result.superseded) return
            if (!result.success) throw new Error(result.error || 'Could not load image')
            this._source = 'file'
            this._label = file.name
            return
        }
        const url = URL.createObjectURL(file)
        this._objectUrl = url
        this._label = file.name
        this._ensureVideo()
        this._stopVideoEl()
        this._video.src = url
        this._video.loop = true
        await this._video.play().catch(() => {})
        if (generation !== this._generation) return
        this._source = 'file'
    }

    /** Stop the camera stream + clear any video src. Idempotent. */
    stop() {
        this._generation++
        const queue = this._frameQueue
        this._frameQueue = null
        if (queue) this._frameCleanup = Promise.all([this._frameCleanup, queue.stop()]).then(() => {})
        this._queuedCamera = false
        this._frameError = null
        this._stopStream()
        this._stopVideoEl()
        this._revokeUrl()
        this._source = null
        this._label = ''
        this._cameraDeviceId = ''
        return this._frameCleanup
    }

    /** Push the current source into the renderer. Cheap to call per
     *  frame; safe to call when there's no source — it just no-ops. */
    tick() {
        if (this._discoverMediaStep() == null) return
        if (this._queuedCamera) {
            if (!this._frameError) this._frameQueue?.consume()
            return
        }
        const src = this._video?.readyState >= 2 ? this._video : null
        if (!src) return
        try { this._uploadSource(src) } catch { /* mid-recompile */ }
    }

    _uploadSource(source) {
        const step = this._discoverMediaStep()
        if (step == null) throw new Error('Camera media effect is unavailable')
        const result = this.deck._renderer.updateTextureFromSource?.(
            `imageTex_step_${step}`, source, { flipY: false }
        )
        const w = this.deck.canvas.width
        const h = this.deck.canvas.height
        if (w > 0 && h > 0 && (this._lastImageW !== w || this._lastImageH !== h || this._lastImageStep !== step)) {
            this.deck._renderer.applyStepParameterValues?.({ [`step_${step}`]: { imageSize: [w, h] } })
            this._lastImageW = w
            this._lastImageH = h
            this._lastImageStep = step
        }
        return result
    }

    _stopStream() {
        const track = this._endedTrack
        if (track && this._endedListener) {
            try { track.removeEventListener('ended', this._endedListener) } catch { /* ignore */ }
        }
        this._endedTrack = null
        this._endedListener = null
        if (this._stream) {
            for (const t of this._stream.getTracks()) {
                try { t.stop() } catch { /* ignore */ }
            }
            this._stream = null
        }
    }

    /** Revoke the active file blob URL, if any. */
    _revokeUrl() {
        if (this._objectUrl) {
            try { URL.revokeObjectURL(this._objectUrl) } catch { /* ignore */ }
            this._objectUrl = null
        }
    }

    /** Halt and clear the reused <video> without removing it from the DOM,
     *  so it stops decoding but stays available for the next video/camera. */
    _stopVideoEl() {
        if (!this._video) return
        try { this._video.pause() } catch { /* ignore */ }
        this._video.removeAttribute('src')
        this._video.srcObject = null
        try { this._video.load() } catch { /* ignore */ }
    }

    _ensureVideo() {
        if (!this._video) {
            const v = document.createElement('video')
            v.autoplay = true
            v.playsInline = true
            v.muted = true
            v.crossOrigin = 'anonymous'
            v.style.cssText = 'position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;'
            document.body.appendChild(v)
            this._video = v
        }
    }

}
