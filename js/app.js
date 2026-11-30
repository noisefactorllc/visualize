import { curatedRuntimeDsl } from './noisemaker/curatedEffects.js'
import { connectSyncAudio, refreshSyncAudioDevices } from './sync/audioInput.js'
/**
 * Visualize — main entry point.
 *
 * Wires together: two Decks, the SharedAudio analyzer, SharedMidi router,
 * BeatScheduler, MainCompositor (with FX), Library, AutoMix, Recorder,
 * and OutputWindow. Also owns keyboard shortcuts and the settings drawer.
 *
 * Boot flow:
 *   1. Render boot overlay; wait for user gesture (required for audio).
 *   2. Initialize both decks (loads shader manifest from CDN).
 *   3. Load library and pre-fill A/B with the last saved working set
 *      (or two random programs when none was saved).
 *   4. Start compositor + scheduler. Audio/MIDI stay opt-in (settings).
 */

import { Deck, isHeavyDsl } from './noisemaker/deck.js'
import {
    SharedAudio,
    loadAudioSensitivity,
    persistAudioSensitivity
} from './audio.js'
import { SharedMidi, transportAction } from './midi.js'
import { MainCompositor } from './compositor.js'
import { MixerRenderer, MIXERS, DEFAULT_MIXER_ID } from './mixer.js'
import { MixerControls } from './ui/mixerControls.js'
import { Library } from './library.js'
import { AutoMix, clampBarsPerScene } from './automix.js'
import { Recorder, formatRecTime } from './recorder.js'
import { OutputWindow } from './output.js'
import { confirmAction } from './confirm-dialog.js'
import {
    initializeSyncOutputController,
    createSyncOutputConnectionProvider
} from './syncOutput.js'
import { createSyncOutputDialog } from './syncOutputDialog.js'
import { Scenes, MAX_SCENES } from './scenes.js'
import { loadWorkingSet, saveWorkingSet } from './workingSet.js'
import { getSceneImage, migrateSceneImages, sceneImagesMigrated, storeSceneImages } from './sceneImages.js'
import * as rebind from './rebind.js'
import { AutoXfade } from './autoxfade.js'
import { DeckMedia } from './deckMedia.js'
import { mountThemePicker } from './handfish-theme.js'
import { APP_VERSION, aboutDialog } from './about-dialog.js'
import { setupTooltips, setTooltip, migrateBelow } from './tooltips.js'
import { calculateCrossfadeNudge, CrossfadeNudgeTracker, parseCrossfadeCurve } from './crossfader.js'
import { PORTABLE_IMAGES_URL, clearCodeFromUrl, fileInlineImages, loadSharedImages } from './sharingLoader.js'
import { getUserEffectsManager, isQuotaExceededError } from './userEffects.js'
import {
    handleEscapeKey,
    isDrawerOpen,
    lockFullscreenEscape,
    unlockFullscreenEscape
} from './drawerEscape.js'
import { keepScreenAwakeInFullscreen } from './fullscreenWakeLock.js'
import { DECK_DOC_IDS, createVisualizeOnlineCollaboration } from './onlineCollaboration.js'
import { bootstrapAgent, createSeanceAgentRelay, markAgentReady } from './agent/index.js'
import { RESOLUTIONS } from './agent/schemas.js'
// Pulls handfish's <code-editor> custom element (auto-registers on import)
// plus the DSL syntax tokenizer, the Seance logo graphic (for the go-online
// toolbar button), and the <seance-dialog> element (declared in index.html;
// registers automatically once this module evaluates).
import { SEANCE_LOGO_SVG, dslTokenizer } from 'handfish'
// A namespace import: an older handfish without the connect-agent dialog
// still loads the app, and the "connect agent..." button stays hidden.
import * as handfish from 'handfish'

const ONLINE_COLLABORATION_FEATURE = 'onlineCollaboration'
const $ = (id) => document.getElementById(id)

const RENDERER_STORAGE_KEY = 'visualize.renderer.v1'

function loadRendererPrefs() {
    try {
        const raw = localStorage.getItem(RENDERER_STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : {}
        return { preferWebGPU: parsed?.preferWebGPU === true }
    } catch {
        return { preferWebGPU: false }
    }
}

function persistRendererPrefs() {
    try {
        localStorage.setItem(RENDERER_STORAGE_KEY, JSON.stringify({
            preferWebGPU: state.preferWebGPU === true
        }))
    } catch {}
}

// The main output resolution, restored before the decks, the mixer and the
// compositor are built. Only a value the resolution dropdown offers is used.
const RESOLUTION_STORAGE_KEY = 'visualize.resolution.v1'

function loadMainResolution() {
    try {
        const raw = localStorage.getItem(RESOLUTION_STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        if (RESOLUTIONS.includes(`${parsed?.width}x${parsed?.height}`)) {
            return { width: parsed.width, height: parsed.height }
        }
    } catch {}
    return { width: 1280, height: 720 }
}

function persistMainResolution() {
    try {
        localStorage.setItem(RESOLUTION_STORAGE_KEY, JSON.stringify({
            width: state.mainRes.width,
            height: state.mainRes.height
        }))
    } catch {}
}

const state = {
    decks: { A: null, B: null },
    mainRes: loadMainResolution(),
    loopDuration: 10,
    preferWebGPU: loadRendererPrefs().preferWebGPU,
    crossfade: 0,
    // Per-deck pixel density. `mode='auto'` lets loadProgram choose
    // (drops to 0.5 for compute-heavy DSLs); `mode='manual'` pins to
    // the user's chosen value across loads. `value` is whichever is
    // currently applied to the underlying renderer. Default is a
    // manual 50% pin — playable on modest GPUs out of the box; the
    // operator cycles up via the deck zoom button when they want
    // more pixels.
    deckDensity: {
        A: { mode: 'manual', value: 0.5 },
        B: { mode: 'manual', value: 0.5 }
    },
    // Seconds for the manual auto-fade (X key) AND auto-VJ scene
    // transitions. Read by the auto-fade button and pushed into
    // AutoMix; UI source of truth is #fade-duration in the mixer
    // controls panel.
    fadeDurSec: 3,
    curve: 'dipped'
}

// Cycle order for the deck-density button. AUTO → 100 → 75 → 50 → 25 → AUTO.
const DENSITY_CYCLE = ['auto', 1.0, 0.75, 0.5, 0.25]
function nextDensity(curMode, curValue) {
    if (curMode === 'auto') return { mode: 'manual', value: 1.0 }
    const idx = DENSITY_CYCLE.indexOf(curValue)
    const next = idx === -1 || idx >= DENSITY_CYCLE.length - 1 ? 'auto' : DENSITY_CYCLE[idx + 1]
    return next === 'auto' ? { mode: 'auto', value: 1.0 } : { mode: 'manual', value: next }
}

function toast(msg, timeoutMs = 2200) {
    const el = $('toast')
    if (!el) return
    el.textContent = msg
    el.classList.add('show')
    clearTimeout(toast._t)
    toast._t = setTimeout(() => el.classList.remove('show'), timeoutMs)
}

function isFeatureEnabled(name) {
    // onlineCollaboration ships enabled by default (2026-07-05); the flag
    // machinery stays as a code-level kill-switch — remove the default to
    // re-gate it. ?features= / localStorage still force-enable other flags.
    const DEFAULTS = { onlineCollaboration: true }
    if (DEFAULTS[name]) return true
    const params = new URLSearchParams(window.location.search)
    const fromUrl = (params.get('features') || '').split(',').map(s => s.trim()).filter(Boolean)
    if (fromUrl.includes(name)) return true
    try {
        return localStorage.getItem(`feature.${name}`) === 'true'
    } catch {
        return false
    }
}

function setOnlineCollaborationUiVisible(visible) {
    // The go-online toolbar button is the only entry point now — the
    // seance-dialog itself is modal and stays out of the grid entirely, so
    // there's no bar/row to collapse when the flag is off.
    const button = $('go-online-btn')
    if (button) {
        if (!button.innerHTML) button.innerHTML = SEANCE_LOGO_SVG
        button.hidden = !visible
    }
    const agentButton = $('connect-agent-btn')
    if (agentButton) agentButton.hidden = !visible || !customElements.get('agent-connect-dialog')
    if (visible && !document.querySelector('link[rel="preconnect"][href="https://seance.noisefactor.io"]')) {
        const link = document.createElement('link')
        link.rel = 'preconnect'
        link.href = 'https://seance.noisefactor.io'
        link.crossOrigin = ''
        document.head.append(link)
    }
    if (!visible) $('seance-dialog')?.hide?.()
}

function disabledOnlineCollaboration() {
    return {
        ready: false,
        getStatus: () => 'offline',
        getSessionId: () => null,
        getShareUrl: () => null,
        updateLocalText: () => null,
        joinFromUrlIfPresent: async () => null,
        goOffline: () => {},
    }
}

function setStatusPill(id, text, state) {
    const el = $(id)
    if (!el) return
    el.dataset.state = state
    el.querySelector('.status-text').textContent = text
}

/**
 * Resolve the share-loader UI as soon as the composition title arrives.
 *
 * The inline boot script in index.html (a) detects `?code=`, (b) flips
 * the boot card from default → share variant, (c) kicks off the fetch
 * to sharing.noisedeck.app and stashes the promise on window. This
 * function runs in parallel with deck init: it awaits that fetch and
 * either populates the prompt + enables the A/B buttons, or surfaces
 * the failure inline so the user can still click "start set" via a
 * graceful fallback.
 *
 * Returns the composition payload (or null) so post-gesture code can
 * load it into the chosen deck without re-fetching.
 */
async function prepareShareDialog() {
    const code = window.__visualizeShareCode
    const promise = window.__visualizeSharePromise
    if (!code || !promise) return null

    const prompt = $('boot-share-prompt')
    const hint = $('boot-share-hint')
    const btnA = $('boot-share-a')
    const btnB = $('boot-share-b')

    let composition
    try {
        composition = await loadSharedImages(await promise)
    } catch (err) {
        if (prompt) prompt.textContent = `couldn't load shared program (${code})`
        if (hint) hint.textContent = String(err.message || err)
        // Graceful fallback (see this function's doc): the boot overlay is
        // only dismissed by a boot button, and the share A/B buttons stay
        // disabled on failure. Without this, a bad/expired code or CDN hiccup
        // traps the user behind the full-viewport overlay with no clickable
        // control. Re-reveal the default "start set" path so the app stays
        // reachable. (The share buttons stay disabled — no half-loaded state.)
        const bootDefault = $('boot-default')
        if (bootDefault) bootDefault.hidden = false
        return null
    }

    const title = composition?.title || `code ${code}`

    if (prompt) {
        prompt.innerHTML = ''
        prompt.appendChild(document.createTextNode('Load program '))
        const em = document.createElement('strong')
        em.textContent = `"${title}"`
        prompt.appendChild(em)
        prompt.appendChild(document.createTextNode(' from sharing into which deck?'))
    }
    if (hint) {
        // hasEffects=true means the composition bundles portable custom
        // shaders. Visualize now accepts these via the user-effects
        // manager — call out the install behavior so the operator knows
        // the effects are being persisted, not just transiently loaded.
        if (composition?.hasEffects) {
            const n = composition.effects?.length || 0
            hint.textContent = `bundles ${n} custom effect${n === 1 ? '' : 's'} — they'll be installed into your library`
        } else {
            hint.textContent = 'pick a deck to load it; the other deck gets a random program'
        }
    }
    if (btnA) btnA.disabled = false
    if (btnB) btnB.disabled = false
    return composition
}

async function boot() {
    // When the boot overlay shows (a shared program or a small screen), it
    // stays up while everything below initializes and starts rendering —
    // the user sees the app's first two decks playing (blurred + dimmed by
    // the overlay's backdrop-filter) before they click a boot button. The
    // click handler is wired by an inline script in index.html that runs
    // before any module imports; we await its promise at the very end of
    // boot() so a fast click doesn't race the deferred module graph.
    // Otherwise that promise has already resolved and boot runs straight
    // through.

    // If the URL carries ?code=, prepareShareDialog races the sharing
    // API fetch in parallel with deck init and populates the boot
    // card's share-loader UI as soon as the title lands. The promise
    // is held so post-gesture code can load the composition without
    // re-fetching.
    const sharePromise = prepareShareDialog()

    // The working set is the last live state this browser saw (deck DSLs,
    // crossfader, FX, BPM, …). Read it once: it decides both the boot
    // hint (shown on small screens) and whether boot restores that set
    // instead of pre-filling two random programs.
    const bootWorkingSet = loadWorkingSet()
    if (bootWorkingSet) {
        const hint = document.querySelector('.boot-default .boot-hint')
        if (hint) hint.textContent = 'press start to restore your last set, then enable audio input'
    }

    // Construct decks
    state.decks.A = new Deck($('deck-a-canvas'), {
        id: 'deckA', width: state.mainRes.width, height: state.mainRes.height,
        loopDuration: state.loopDuration, preferWebGPU: state.preferWebGPU,
        storedImage: getSceneImage,
        onError: (err) => console.error('[deckA]', err)
    })
    state.decks.B = new Deck($('deck-b-canvas'), {
        id: 'deckB', width: state.mainRes.width, height: state.mainRes.height,
        loopDuration: state.loopDuration, preferWebGPU: state.preferWebGPU,
        storedImage: getSceneImage,
        onError: (err) => console.error('[deckB]', err)
    })

    toast('initializing shaders…')
    try {
        await Promise.all([state.decks.A.init(), state.decks.B.init()])
    } catch (err) {
        console.error('Deck init failed', err)
        toast('shader engine failed to load — check console')
        return
    }

    // User effects — hydrate from IndexedDB and register with deck A's
    // renderer BEFORE library.load(). The engine's effect registry is a
    // module-level singleton, so registering against one renderer
    // (deck A's) lights up the effects globally for the compiler. We
    // do this before library.load() so user effects participate in the
    // defaultPrograms scan and show up in the library's "user" section.
    const userEffects = getUserEffectsManager()
    try {
        await userEffects.initialize(state.decks.A.inner)
    } catch (err) {
        console.error('User effects init failed', err)
    }

    // Library
    const library = new Library()
    try {
        // Pass deck A's renderer so the library can synthesize the
        // user section from user-namespace effects via getAllEffects().
        await library.load('data/programs.json', { renderer: state.decks.A.inner })
    } catch (err) {
        console.error('Library load failed', err)
        toast('failed to load programs.json')
        return
    }

    // Re-render the library whenever the user installs or deletes an
    // effect, so the "user" section reflects the new state immediately
    // without a reload. We rebuild defaults from the renderer's current
    // effect set, then re-render the grid.
    userEffects.onChange(async () => {
        try {
            await library.reloadDefaults(state.decks.A.inner)
            library.render()
        } catch (err) {
            console.error('library reloadDefaults failed:', err)
        }
    })

    // Mixer (third pipeline) — blends deck A + deck B through any of
    // the noisemaker mixer/* effects. Created here, initialized
    // asynchronously (loads manifest + media effect + default mixer);
    // the compositor falls back to the 2D equal-power crossfade while
    // we wait for compile.
    const mixer = new MixerRenderer({
        width: state.mainRes.width,
        height: state.mainRes.height,
        preferWebGPU: state.preferWebGPU,
    })
    mixer.bindDecks(state.decks.A, state.decks.B)

    // Compositor (main)
    const compositor = new MainCompositor(
        $('main-canvas'),
        state.decks.A,
        state.decks.B,
        { width: state.mainRes.width, height: state.mainRes.height }
    )
    compositor.start()

    // Noisedeck Sync is an additional target for the mixer renderer's
    // selected output texture. Construction stays passive: discovery and
    // pairing happen only after the operator opens the dialog and acts.
    const syncOutputController = initializeSyncOutputController({
        renderer: mixer.renderer,
        getCanvas: () => mixer.canvas,
        connectionProvider: createSyncOutputConnectionProvider({
            transport: window.__VISUALIZE_SYNC_TRANSPORT__
        })
    })
    const syncOutputDialog = createSyncOutputDialog({ controller: syncOutputController })
    const disposeSyncOutput = (event) => {
        if (event.persisted) return
        window.removeEventListener('pagehide', disposeSyncOutput)
        syncOutputController.dispose()
    }
    window.addEventListener('pagehide', disposeSyncOutput)

    // Mirror the crossfader value into a CSS variable that drives the
    // topbar logotype gradient — 0 (deck A live) reads as blue,
    // 1 (deck B live) as red, with the middle landing on yellow when
    // the mixer is dominant. Wrapping setCrossfade rather than hooking
    // each call site means every path (slider input, MIDI, MIDI clock
    // automation, AutoMix, AutoXfade, scenes, keyboard shortcuts)
    // updates the gradient with no further plumbing.
    const _originalSetCrossfade = compositor.setCrossfade.bind(compositor)
    compositor.setCrossfade = (v01) => {
        _originalSetCrossfade(v01)
        const clamped = Math.max(0, Math.min(1, Number(v01) || 0))
        document.documentElement.style.setProperty('--brand-mix', `${clamped * 100}%`)
    }
    // Set the initial position so the gradient doesn't snap on first
    // change — defaults to deck A live (xfade=0) at boot.
    compositor.setCrossfade(state.crossfade)

    // Bring the mixer online in the background — manifest fetch +
    // shader compile takes a beat, and we don't want to block the
    // boot path on it. Once it's up, swap the compositor onto the
    // mixer's output canvas. The agent API waits on this before it reads or
    // changes the mixer.
    const mixerStartup = mixer.init()
        .then(() => {
            // Restore last-picked mixer (and overrides) from localStorage
            let stored = null
            try { stored = JSON.parse(localStorage.getItem('visualize.mixer.v1') || 'null') } catch {}
            const id = stored?.id && MIXERS.some(m => m.id === stored.id) ? stored.id : DEFAULT_MIXER_ID
            return mixer.setMixerEffect(id, stored?.overrides || {})
        })
        .then(() => {
            mixer.start()
            compositor.setMixer(mixer)
            wireMixerPicker(mixer)
            wireMixerControls(mixer)
        })
        .catch(err => {
            console.warn('[mixer] init failed; staying on 2D crossfade:', err?.message || err)
        })

    // Audio
    setStatusPill('audio-status', 'audio off', 'off')
    const savedAudioSens = loadAudioSensitivity()
    const audio = new SharedAudio({ sensitivity: savedAudioSens })
    let audioSelectionGeneration = 0
    let audioDeviceRefreshGeneration = 0
    window.addEventListener('pagehide', event => {
        if (!event.persisted) void audio.disable()
    })
    audio.addDeck(state.decks.A)
    audio.addDeck(state.decks.B)
    audio.onStatusChange((msg, enabled, error) => {
        setStatusPill('audio-status', enabled ? `audio: ${audio.currentDeviceLabel.slice(0, 14)}` : 'audio off', enabled ? 'on' : 'off')
        if (error && !enabled) {
            audioSelectionGeneration++
            $('audio-device').value = ''
        }
        if (msg) toast(msg)
    })
    audio.onMeters((m) => {
        $('meter-low').firstElementChild.style.width = `${m.low * 100}%`
        $('meter-mid').firstElementChild.style.width = `${m.mid * 100}%`
        $('meter-high').firstElementChild.style.width = `${m.high * 100}%`
    })

    // MIDI
    const midi = new SharedMidi()
    midi.addDeck(state.decks.A)
    midi.addDeck(state.decks.B)
    midi.onStatusChange((msg, enabled) => {
        setStatusPill('midi-status', enabled ? `midi: ${midi.inputCount} in` : 'midi off', enabled ? 'on' : 'off')
        $('midi-info').textContent = enabled ? `${midi.inputCount} input(s)` : 'not connected'
        if (msg) toast(msg)
    })

    // Test / debug hook — lets Playwright drive audio + MIDI flows
    // without scraping the DOM. Set as soon as the inputs exist so
    // boot races (initial deck compile, etc.) can't strand the test
    // waiting for a handle. Other entries (scheduler, autoMix, ...)
    // are attached below once they're constructed.
    const xfadeNudgeTracker = new CrossfadeNudgeTracker()

    window.__visualize = {
        audio,
        midi,
        compositor,
        decks: state.decks,
        rebind,
        state,
        mixer,
        syncOutputController,
        syncOutputDialog,
        get xfadeNudgeTracker() { return xfadeNudgeTracker },
        get autoXfade() { return autoXfade },
        get autoMix() { return autoMix },
        toggleFx: (fx, forceState) => toggleFx(fx, null, forceState)
    }
    let online = null
    const onlineCollaborationEnabled = isFeatureEnabled(ONLINE_COLLABORATION_FEATURE)
    setOnlineCollaborationUiVisible(onlineCollaborationEnabled)

    // Wire handfish tooltips early so static title attributes migrate immediately
    setupTooltips()

    // Cached DOM refs — declared before any callbacks that capture them
    // so we don't risk TDZ if a callback fires between declaration and
    // first use (e.g. compositor frame hook firing during boot).
    const deckEls = {
        A: document.querySelector('.deck.deck-a'),
        B: document.querySelector('.deck.deck-b')
    }
    const xfaderEl = $('crossfader')
    const fpsEl = $('fps-value')
    const flashOverlayEl = $('main-fx-overlay')

    // Shared handfish <led-matrix> micro-OLED status readout. Created via the
    // CDN-registered custom element (no local component) and seated in the
    // top-bar cluster, just left of the settings/info icons. It mirrors the
    // live deck: which deck is on-air (LIVE A / LIVE B) + that deck's program.
    const led = document.createElement('led-matrix')
    led.className = 'vz-led'
    document.querySelector('.hf-topbar-cluster')?.prepend(led)

    // Read the on-air deck (crossfade < 0.5 ⇒ A live, matching the live
    // indicator above) and show its program; fall back to the idle default
    // before any program has loaded (deck.currentName starts empty).
    function updateLed() {
        const aLive = state.crossfade < 0.5
        const deckId = aLive ? 'A' : 'B'
        const name = state.decks[deckId]?.currentName
        if (name) led.show({ label: `LIVE ${deckId}`, value: name })
        else led.show({ label: 'VISUALIZE', value: 'READY' })
    }
    updateLed()

    function updateLiveIndicator() {
        const aLive = state.crossfade < 0.5
        deckEls.A.classList.toggle('live', aLive)
        deckEls.B.classList.toggle('live', !aLive)
        updateLed()
    }

    // BPM / scheduler. The <tempo-bar> handfish component owns the tap / BPM /
    // divider / beat-dots / phase UI and bundles the BeatScheduler that was
    // originally extracted from this app's js/bpm.js. We drive deck loop timing
    // off that same scheduler: Divider × BPM sets both decks' base loop duration
    // so animations stay sized to the music (mirrors polymorphic). The element
    // auto-started its scheduler on connect; start() is idempotent.
    const tempoBar = document.getElementById('tempo')
    const scheduler = tempoBar.scheduler
    // Attach to the test hook now that it exists (built above at boot).
    // Tests drive deterministic tap-tempo via scheduler.tap(timestamp).
    window.__visualize.scheduler = scheduler
    window.__visualize.tempoBar = tempoBar
    const bpmLabelEl = tempoBar.querySelector('.tempo-bar__label')
    const tapBtn = tempoBar.querySelector('.tempo-bar__tap')
    if (tapBtn) setTooltip(tapBtn, 'Tap tempo (T)')
    const mainLoopDerivedEl = $('main-loop-derived')
    function schedulerBeatOriginMs(nowMs = performance.now()) {
        if (typeof scheduler.beatPhase === 'function' && Number.isFinite(scheduler.beatIntervalMs)) {
            const frac = scheduler.beatPhase(nowMs)
            if (Number.isFinite(frac)) {
                return nowMs - frac * scheduler.beatIntervalMs
            }
        }
        return nowMs
    }
    let loopAnchorMs = schedulerBeatOriginMs()

    function applyPhaseToDecks(phase, { reset = false, anchorMs = null } = {}) {
        const nextAnchor = reset
            ? (Number.isFinite(anchorMs) ? anchorMs : schedulerBeatOriginMs())
            : loopAnchorMs
        if (reset) loopAnchorMs = nextAnchor
        state.decks.A.setPhaseOffset(phase, { reset, anchorMs: nextAnchor })
        state.decks.B.setPhaseOffset(phase, { reset, anchorMs: nextAnchor })
    }

    function applyLoopFromBpm() {
        const sec = scheduler.barSeconds()
        state.loopDuration = sec
        if (state.decks.A.phaseOffset === 0 && state.decks.B.phaseOffset === 0) {
            loopAnchorMs = schedulerBeatOriginMs()
        }
        state.decks.A.setBaseLoopDuration(sec)
        state.decks.B.setBaseLoopDuration(sec)
        state.decks.A.syncTimeOrigin(loopAnchorMs)
        state.decks.B.syncTimeOrigin(loopAnchorMs)
        if (mainLoopDerivedEl) {
            mainLoopDerivedEl.textContent =
                `${sec.toFixed(2)}s — ${scheduler.bpm.toFixed(1)} BPM ÷ ${scheduler.divider} (one bar = ${(60 / scheduler.bpm).toFixed(2)}s)`
        }
    }
    applyLoopFromBpm()
    if (Number.isFinite(scheduler.phaseOffset) && scheduler.phaseOffset !== 0) {
        applyPhaseToDecks(scheduler.phaseOffset, { reset: false })
    }
    // tempo-bar mirrors bpm/divider into its own DOM + fires change/dividerchange;
    // we only need the deck-loop side effect (the component handles the inputs).
    scheduler.onChange(() => applyLoopFromBpm())
    scheduler.onDividerChange(() => applyLoopFromBpm())
    if (typeof scheduler.onPhaseChange === 'function') {
        scheduler.onPhaseChange((phase, meta) => {
            const reset = Boolean(meta?.reset)
            applyPhaseToDecks(phase, {
                reset,
                anchorMs: reset ? schedulerBeatOriginMs() : loopAnchorMs,
            })
        })
    }

    midi.onBpm((bpm) => {
        if (!midi.followClock) return
        // Routed through the component so its BPM field + change listeners
        // (incl. applyLoopFromBpm) stay the single source of truth.
        tempoBar.bpm = bpm
    })
    // MIDI transport: Start repositions to bar zero only from a stopped
    // scheduler; Continue resumes from the current position; either way a
    // running scheduler is never phase-stomped mid-fade (transportAction).
    midi.onTransport((kind) => {
        if (!midi.followClock) return
        const action = transportAction(kind, { running: scheduler.running })
        if (action === 'restart') {
            scheduler.resetPhase()
            if (typeof scheduler.onPhaseChange !== 'function') {
                applyPhaseToDecks(0, { reset: true, anchorMs: schedulerBeatOriginMs() })
            }
            scheduler.start()
        } else if (action === 'resume') {
            scheduler.start()
        } else if (action === 'pause') {
            scheduler.stop()
        }
    })
    midi.onClockStatus((status) => {
        // Reflect MIDI-clock status in the tempo-bar's bpm label so users can
        // see why the BPM stopped updating without opening DevTools.
        const showStatus = midi.followClock && status !== 'synced'
        if (bpmLabelEl) bpmLabelEl.textContent = showStatus ? `midi: ${status}` : 'bpm'
        tempoBar.classList.toggle('midi-sync', midi.followClock && status === 'synced')
    })

    // Auto-mix
    const autoMix = new AutoMix({
        library, decks: state.decks, compositor, scheduler, rebind, audio, midi,
        getXfade: () => state.crossfade,
        setXfade: (v) => {
            state.crossfade = v
            compositor.setCrossfade(v)
            xfaderEl.value = String(v)
            updateLiveIndicator()
        },
        onStatus: (msg) => toast(msg),
        // Refresh deck name/tagline + audio routing whenever AutoMix
        // swaps a program in. Otherwise the topbar label stays stuck on
        // whatever was loaded manually before AutoMix took over.
        onLoad: (deckId, program) => {
            setCollaborativeDeckText(deckId, program.dsl, { syncOpen: false })
            clearDeckEditorError(deckId)
            audio.refreshDeckStates()
            const labels = deckLabels[deckId]
            if (labels) {
                labels.name.textContent = program.title
                labels.tag.textContent = program.tagline || ''
            }
            updateLed()
            refreshDeckMediaUi(deckId)
            publishDeckDsl(deckId, `automix:${program.title || deckId}`)
        }
    })
    // Drive the AutoMix fade per-frame for smooth interpolation
    // (per-beat would only give ~4 visible steps across a 1-bar fade).
    compositor.onFrame(() => autoMix.tickFrame())

    // ── Auto-Mix (crossfader automation) ─────────────────────────────
    // Mutually exclusive with Auto-VJ — each side calls setEnabled(false)
    // on the other when it turns on.
    const AUTOXFADE_STORAGE_KEY = 'visualize.autoxfade.v1'
    const autoXfade = new AutoXfade({
        scheduler, audio, midi,
        setXfade: (v) => {
            state.crossfade = v
            compositor.setCrossfade(v)
            xfaderEl.value = String(v)
            updateLiveIndicator()
        },
        // Share Auto-VJ's cycle length so the operator picks one
        // "musical cycle" knob (the cycle dropdown) that drives
        // either automation mode.
        getBarsPerCycle: () => autoMix.barsPerScene
    })
    autoXfade.onEnableChange(on => { if (on) autoMix.setEnabled(false) })

    function persistAutoXfade() {
        try {
            localStorage.setItem(
                AUTOXFADE_STORAGE_KEY,
                JSON.stringify(autoXfade.snapshot())
            )
        } catch {}
    }
    function loadAutoXfade() {
        try {
            const raw = localStorage.getItem(AUTOXFADE_STORAGE_KEY)
            if (raw) autoXfade.restore(JSON.parse(raw))
        } catch {}
    }
    loadAutoXfade()

    // Drive autoXfade every frame; honours its own enabled flag.
    compositor.onFrame(() => autoXfade.tick(performance.now()))

    // Recorder
    const recorder = new Recorder($('main-canvas'), {
        onTick: (ms) => { $('record-time').textContent = formatRecTime(ms) },
        onStateChange: (recording, { saved = true } = {}) => {
            const btn = $('record-toggle')
            btn.dataset.state = recording ? 'on' : 'off'
            setTooltip(btn, recording ? 'Stop recording (R)' : 'Record main output (R)')
            if (!recording) $('record-time').textContent = '0:00'
            toast(recording ? 'recording…' : saved ? 'recording saved' : 'recording too short to save')
        },
        onWarning: (msg) => toast(msg, 6000)
    })
    if (!Recorder.isSupported()) {
        $('record-toggle').disabled = true
        setTooltip($('record-toggle'), 'MediaRecorder not supported')
    }

    // Output window
    const outputWin = new OutputWindow($('main-canvas'), {
        onWarning: (msg) => toast(msg, 6000)
    })

    // ── Wire UI ───────────────────────────────────────────────────────────

    // Crossfader
    let xfadeAnimId = null
    function cancelXfadeAnimation() {
        if (xfadeAnimId !== null) {
            cancelAnimationFrame(xfadeAnimId)
            xfadeAnimId = null
        }
    }

    xfaderEl.addEventListener('input', (e) => {
        cancelXfadeAnimation()
        xfadeNudgeTracker.reset()
        state.crossfade = parseFloat(e.target.value)
        compositor.setCrossfade(state.crossfade)
        updateLiveIndicator()
        autoMix.noteUserOverride()
    })
    // Jump the crossfader to a position, like the cut buttons and a
    // MIDI-mapped crossfader: a running fade stops and Auto-VJ backs off.
    function moveCrossfader(v01) {
        cancelXfadeAnimation()
        xfadeNudgeTracker.reset()
        state.crossfade = v01
        compositor.setCrossfade(v01)
        xfaderEl.value = String(v01)
        updateLiveIndicator()
        autoMix.noteUserOverride()
    }
    $('cut-a').addEventListener('click', () => moveCrossfader(0))
    $('cut-b').addEventListener('click', () => moveCrossfader(1))
    // Fade to the deck that is not live over the fade time.
    function autoFade() {
        xfadeNudgeTracker.reset()
        const target = state.crossfade < 0.5 ? 1 : 0
        animateXfade(target, state.fadeDurSec)
        return { target, seconds: state.fadeDurSec }
    }
    $('auto-fade').addEventListener('click', () => autoFade())

    function animateXfade(target, durSec = state.fadeDurSec) {
        cancelXfadeAnimation()
        autoMix.noteUserOverride()
        const dur = Math.max(0, Number(durSec) || 0)
        if (dur <= 0) {
            state.crossfade = target
            compositor.setCrossfade(target)
            xfaderEl.value = String(target)
            updateLiveIndicator()
            return
        }
        const start = state.crossfade
        const startMs = performance.now()
        const durMs = dur * 1000
        const step = () => {
            const t = Math.min(1, (performance.now() - startMs) / durMs)
            const eased = 0.5 - 0.5 * Math.cos(t * Math.PI)
            state.crossfade = start + (target - start) * eased
            compositor.setCrossfade(state.crossfade)
            xfaderEl.value = String(state.crossfade)
            updateLiveIndicator()
            if (t < 1) {
                xfadeAnimId = requestAnimationFrame(step)
            } else {
                xfadeAnimId = null
            }
        }
        step()
    }

    // Speed sliders
    function bindSpeed(deckId, sliderId, valId) {
        const slider = $(sliderId)
        const val = $(valId)
        slider.addEventListener('input', () => {
            const v = parseFloat(slider.value)
            state.decks[deckId].setSpeed(v)
            val.textContent = `${v.toFixed(1)}×`
        })
    }
    bindSpeed('A', 'speed-a', 'speed-a-val')
    bindSpeed('B', 'speed-b', 'speed-b-val')

    // Set a deck's speed and its slider, like a MIDI-mapped speed control.
    function setDeckSpeed(deckId, speed) {
        state.decks[deckId].setSpeed(speed)
        $(`speed-${deckId.toLowerCase()}`).value = String(speed)
        $(`speed-${deckId.toLowerCase()}-val`).textContent = `${speed.toFixed(1)}×`
    }

    // Random load per deck
    document.querySelectorAll('.deck-load-random').forEach(btn => {
        btn.addEventListener('click', async () => {
            const id = btn.dataset.deck
            const exclude = state.decks[id].currentName
            const p = library.randomExcept(exclude)
            if (!p) return
            await loadProgram(id, p)
        })
    })

    // Library mount
    library.mount({
        rootEl: $('library-panel'),
        gridEl: $('library-grid'),
        countEl: $('library-count'),
        searchEl: $('library-search'),
        onLoadToDeck: async (deckId, program) => {
            if (deckId === 'auto') {
                // Load into the deck that's currently "less visible"
                deckId = state.crossfade < 0.5 ? 'B' : 'A'
            }
            await loadProgram(deckId, program)
        },
        onRandomBoth: async () => {
            const a = library.random()
            const b = library.randomExcept(a?.title)
            await Promise.all([loadProgram('A', a), loadProgram('B', b)])
        }
    })
    library.setRandomBothButton($('library-random'))

    // Cache deck label refs — these are touched on every program load
    // and on every Auto-VJ scene swap. Looking them up by id each time
    // shows up in the profiler under heavy auto-VJ use.
    const deckLabels = {
        A: { name: $('deck-a-name'), tag: $('deck-a-tagline') },
        B: { name: $('deck-b-name'), tag: $('deck-b-tagline') }
    }
    const deckEditorText = { A: null, B: null }

    function deckEditorElements(deckId) {
        const deckEl = document.querySelector(`.deck[data-deck="${deckId}"]`)
        return {
            deckEl,
            panel: deckEl?.querySelector('.deck-editor'),
            editor: deckEl?.querySelector('code-editor'),
            errorEl: deckEl?.querySelector('.deck-editor-error')
        }
    }

    function collaborativeDeckText(deckId) {
        return deckEditorText[deckId] ?? state.decks[deckId]?._currentDsl ?? state.decks[deckId]?.currentDsl ?? ''
    }

    function setCollaborativeDeckText(deckId, text, { syncOpen = true } = {}) {
        deckEditorText[deckId] = String(text ?? '')
        if (!syncOpen) return
        const { panel, editor } = deckEditorElements(deckId)
        if (panel && !panel.hidden && editor) editor.value = curatedRuntimeDsl(deckEditorText[deckId])
    }

    function resetCollaborativeDeckText(deckId, { syncOpen = true } = {}) {
        setCollaborativeDeckText(deckId, state.decks[deckId]?._currentDsl || '', { syncOpen })
    }

    function showDeckEditorError(deckId, msg) {
        const { errorEl } = deckEditorElements(deckId)
        if (!errorEl) return
        errorEl.innerHTML = ''
        const span = document.createElement('span')
        span.textContent = msg
        errorEl.appendChild(span)
        errorEl.hidden = false
    }

    function clearDeckEditorError(deckId) {
        const { errorEl } = deckEditorElements(deckId)
        if (!errorEl) return
        errorEl.hidden = true
        errorEl.innerHTML = ''
    }

    function publishDeckDsl(deckId, source) {
        const docId = DECK_DOC_IDS[deckId]
        const dsl = state.decks[deckId]?.currentDsl || ''
        if (!docId || !dsl) return
        Promise.resolve(online?.updateLocalText(docId, dsl, { source })).catch(error => toast(error.message, 5000))
    }

    function publishAllDecks(source) {
        publishDeckDsl('A', source)
        publishDeckDsl('B', source)
    }

    async function applyOnlineDsl(deckId, dsl, context = {}) {
        const deck = state.decks[deckId]
        if (!deck || !String(dsl || '').trim()) return
        setCollaborativeDeckText(deckId, dsl)
        if (/\burl\b/.test(dsl)) await deckMedia[deckId].stop()
        const res = await deck.load(dsl, '(online)')
        if (res.superseded) return
        if (!res.success) {
            showDeckEditorError(deckId, res.error || 'compile failed')
            toast(`${deckId}: ${res.error.slice(0, 60)}`, 4200)
            return
        }
        clearDeckEditorError(deckId)
        audio.refreshDeckStates()
        const labels = deckLabels[deckId]
        if (labels) {
            labels.name.textContent = '(online)'
            labels.tag.textContent = context?.source === 'snapshot'
                ? 'loaded from Seance session'
                : 'updated from Seance session'
        }
        updateLed()
        refreshDeckMediaUi(deckId)
    }

    // Resolves to the deck's load result: { success, error?, superseded? }.
    async function loadProgram(deckId, program) {
        if (!program) return
        const deck = state.decks[deckId]
        if (program.images) deck.images = program.images
        if (/\burl\b/.test(program.dsl)) await deckMedia[deckId].stop()

        // Pixel density auto-step-down: any DSL that invokes points/* or
        // sim-tagged effects (cellular automata, reaction-diffusion,
        // MNCA, etc.) gets a half-res render buffer so it stays playable
        // alongside the other deck. Honored only in 'auto' mode; manual
        // density choices stick across loads.
        const density = state.deckDensity[deckId]
        if (density.mode === 'auto') {
            const heavy = isHeavyDsl(program.dsl, deck.inner.manifest)
            density.value = heavy ? 0.5 : 1.0
        }
        deck.setPixelDensity(density.value)
        updateDensityButton(deckId)

        const res = await deck.load(program.dsl, program.title)
        if (res.superseded) return res
        if (!res.success) {
            toast(`${deckId}: ${res.error.slice(0, 60)}`)
            return res
        }
        setCollaborativeDeckText(deckId, program.dsl, { syncOpen: false })
        clearDeckEditorError(deckId)
        // Refresh audio routing in case renderer recreated audioState
        audio.refreshDeckStates()
        const labels = deckLabels[deckId]
        if (labels) {
            labels.name.textContent = program.title
            labels.tag.textContent = program.tagline || ''
        }
        publishDeckDsl(deckId, `load:${program.title || deckId}`)
        // Keep the OLED readout in step with the live deck's program.
        updateLed()
        // If the editor is open for this deck, sync its content to the
        // newly loaded program — otherwise the editor would still show
        // the previous program's DSL.
        syncDeckEditor(deckId)
        // Toggle the per-deck media picker row (Camera Input / Media
        // Input show their picker here; other programs hide it).
        refreshDeckMediaUi(deckId)
        return res
    }

    // The program a deck runs, as loadProgram and the rebind buttons left it,
    // so that restoreDeckProgram can put it back after a failed load.
    function captureDeckProgram(deckId) {
        const deck = state.decks[deckId]
        return {
            title: deck.currentName,
            tagline: deckLabels[deckId]?.tag.textContent || '',
            dsl: deck.rebind.originalDsl || deck.currentDsl,
            running: deck.currentDsl,
            overrides: JSON.parse(JSON.stringify(deck.rebind.overrides || {})),
        }
    }

    // Load a captured program again: its title, tagline and text, then its
    // rebound parameters. Resolves to the load result.
    async function restoreDeckProgram(deckId, saved) {
        const deck = state.decks[deckId]
        const res = await loadProgram(deckId, { title: saved.title, tagline: saved.tagline, dsl: saved.dsl })
        if (!res?.success || !Object.keys(saved.overrides).length) return res
        deck.rebind.overrides = saved.overrides
        if (await rebind.applyRebinds(deck)) {
            resetCollaborativeDeckText(deckId, { syncOpen: false })
            publishDeckDsl(deckId, 'restore')
            syncDeckEditor(deckId)
        }
        return res
    }

    function updateDensityButton(deckId) {
        const btn = $(`deck-${deckId.toLowerCase()}-density`)
        if (!btn) return
        const d = state.deckDensity[deckId]
        const label = btn.querySelector('.density-value')
        const pct = `${Math.round(d.value * 100)}%`
        if (d.mode === 'auto') {
            label.textContent = `auto ${pct}`
            btn.dataset.mode = 'auto'
        } else {
            label.textContent = pct
            btn.dataset.mode = 'manual'
        }
    }

    // Apply a deck's pixel density ({ mode, value }), like its density button.
    function setDeckDensity(deckId, next) {
        state.deckDensity[deckId] = next

        // For auto mode, re-classify against the currently
        // loaded DSL; for manual, just apply the chosen value.
        // Use the rebind's pristine original DSL so a
        // mid-roll re-classify doesn't get fooled by the
        // override map (the effect set is the same either way).
        if (next.mode === 'auto') {
            const dsl = state.decks[deckId].rebind.originalDsl
                || state.decks[deckId]._currentDsl
            const heavy = dsl && isHeavyDsl(dsl, state.decks[deckId].inner.manifest)
            next.value = heavy ? 0.5 : 1.0
        }
        state.decks[deckId].setPixelDensity(next.value)
        updateDensityButton(deckId)
        toast(`Deck ${deckId} pixel density: ${next.mode === 'auto' ? 'auto ' : ''}${Math.round(next.value * 100)}%`, 1400)
    }

    function wireDensityButtons() {
        for (const deckId of ['A', 'B']) {
            const btn = $(`deck-${deckId.toLowerCase()}-density`)
            if (!btn) continue
            btn.addEventListener('click', () => {
                const cur = state.deckDensity[deckId]
                setDeckDensity(deckId, nextDensity(cur.mode, cur.value))
            })
            updateDensityButton(deckId)
        }
    }
    wireDensityButtons()

    // ── Rebind (EQ + MIDI) ───────────────────────────────────────────
    // Per-deck operator-triggered reshuffle of audio/MIDI parameter
    // bindings. The rebind module rewrites the deck's currently
    // running DSL via compile()/unparse(), substituting fresh Audio
    // or Midi automations on 2-4 random numeric params. Bandpass on
    // (default) keeps EQ rebind inside the program's tagged bands;
    // off picks any band.
    const REBIND_STORAGE_KEY = 'visualize.rebind.v1'

    function loadRebindUiState() {
        try {
            const raw = localStorage.getItem(REBIND_STORAGE_KEY)
            const parsed = raw ? JSON.parse(raw) : {}
            const pick = (side) => {
                // Forward-compat with older shape: { A: bool, B: bool }
                const e = (parsed[side] && typeof parsed[side] === 'object')
                    ? parsed[side] : { bandpass: parsed[side] }
                return {
                    bandpass: e.bandpass !== false,
                    oscillatorCount: Math.max(0, Math.min(4, e.oscillatorCount | 0))
                }
            }
            return { A: pick('A'), B: pick('B') }
        } catch {
            return {
                A: { bandpass: true, oscillatorCount: 0 },
                B: { bandpass: true, oscillatorCount: 0 }
            }
        }
    }
    function persistRebindUiState() {
        try {
            localStorage.setItem(REBIND_STORAGE_KEY, JSON.stringify({
                A: {
                    bandpass: state.decks.A.rebind.bandpass,
                    oscillatorCount: state.decks.A.rebind.oscillatorCount
                },
                B: {
                    bandpass: state.decks.B.rebind.bandpass,
                    oscillatorCount: state.decks.B.rebind.oscillatorCount
                }
            }))
        } catch {}
    }
    function programForDeck(deckId) {
        const title = state.decks[deckId].currentName
        return library.byTitle(title) || { tags: [] }
    }
    function flashRebindBtn(btn) {
        if (!btn) return
        btn.classList.add('flash')
        setTimeout(() => btn.classList.remove('flash'), 250)
    }
    function updateBandpassBtn(deckId) {
        const btn = document.querySelector(`.deck-bandpass[data-deck="${deckId}"]`)
        if (!btn) return
        const on = state.decks[deckId].rebind.bandpass
        btn.classList.toggle('lit', on)
        setTooltip(btn, on
            ? "Bandpass on: EQ rebind stays in this program's bands"
            : 'Bandpass off: EQ rebind picks any band')
        btn.setAttribute('aria-label', btn.dataset.title)
    }

    function updateOscCountBtn(deckId) {
        const btn = document.querySelector(`.deck-osc-count[data-deck="${deckId}"]`)
        if (!btn) return
        const n = state.decks[deckId].rebind.oscillatorCount || 0
        const label = btn.querySelector('.osc-value')
        if (label) label.textContent = `×${n}`
        btn.dataset.active = n > 0 ? '1' : '0'
        setTooltip(btn, n === 0
            ? 'Oscillator count for rebind (click to cycle 0–4)'
            : `Rebind uses ${n} oscillator${n === 1 ? '' : 's'} (click to cycle 0–4)`)
    }

    // Reshuffle a deck's audio ('eq') or MIDI ('midi') bindings, like its
    // rebind buttons. Resolves true when the deck runs the rebound program.
    async function rebindDeck(deckId, kind) {
        const btn = document.querySelector(`.deck-rebind-${kind}[data-deck="${deckId}"]`)
        const ok = kind === 'eq'
            ? await rebind.rebindEq(state.decks[deckId], programForDeck(deckId))
            : await rebind.rebindMidi(state.decks[deckId])
        if (ok) {
            flashRebindBtn(btn)
            if (kind === 'eq') audio.refreshDeckStates()
            resetCollaborativeDeckText(deckId, { syncOpen: false })
            clearDeckEditorError(deckId)
            publishDeckDsl(deckId, `rebind:${kind}`)
            syncDeckEditor(deckId)
        } else {
            toast(`${deckId}: no rebindable params`)
        }
        return ok
    }

    // Set a deck's rebind options, like its bandpass and oscillator-count
    // buttons. Fields left undefined keep their value. `persist: false`
    // leaves the stored options alone.
    function setRebindOptions(deckId, { bandpass, oscillatorCount }, { persist = true } = {}) {
        const r = state.decks[deckId].rebind
        if (bandpass !== undefined) {
            r.bandpass = bandpass
            updateBandpassBtn(deckId)
        }
        if (oscillatorCount !== undefined) {
            r.oscillatorCount = oscillatorCount
            updateOscCountBtn(deckId)
        }
        if (persist) persistRebindUiState()
    }

    function wireRebindButtons() {
        const persisted = loadRebindUiState()
        for (const deckId of ['A', 'B']) {
            state.decks[deckId].rebind.bandpass = persisted[deckId].bandpass
            state.decks[deckId].rebind.oscillatorCount = persisted[deckId].oscillatorCount
            const eqBtn = document.querySelector(`.deck-rebind-eq[data-deck="${deckId}"]`)
            const midiBtn = document.querySelector(`.deck-rebind-midi[data-deck="${deckId}"]`)
            const bpBtn = document.querySelector(`.deck-bandpass[data-deck="${deckId}"]`)
            const oscBtn = document.querySelector(`.deck-osc-count[data-deck="${deckId}"]`)
            if (eqBtn) eqBtn.addEventListener('click', () => rebindDeck(deckId, 'eq'))
            if (midiBtn) midiBtn.addEventListener('click', () => rebindDeck(deckId, 'midi'))
            if (bpBtn) bpBtn.addEventListener('click', () => {
                setRebindOptions(deckId, { bandpass: !state.decks[deckId].rebind.bandpass })
            })
            if (oscBtn) oscBtn.addEventListener('click', () => {
                const r = state.decks[deckId].rebind
                setRebindOptions(deckId, { oscillatorCount: ((r.oscillatorCount || 0) + 1) % 5 })
            })
            updateBandpassBtn(deckId)
            updateOscCountBtn(deckId)
        }
    }
    wireRebindButtons()

    // ── Per-deck media (Camera Input / Media Input util programs) ─────
    // One DeckMedia per deck. The picker UI is shown only when the
    // currently-loaded program contains a synth/media call; the
    // operator selects a camera device or a local file from the deck's
    // own row, and we push it into the renderer's imageTex each frame.
    const deckMedia = {
        A: new DeckMedia({ deck: state.decks.A, onError: error => handleCameraFailure('A', error) }),
        B: new DeckMedia({ deck: state.decks.B, onError: error => handleCameraFailure('B', error) })
    }
    const cameraSelectionGeneration = { A: 0, B: 0 }
    function handleCameraFailure(deckId, error) {
        cameraSelectionGeneration[deckId]++
        $(`deck-${deckId.toLowerCase()}-media-camera`).value = ''
        $(`deck-${deckId.toLowerCase()}-media-label`).textContent = ''
        toast(`${deckId}: ${error.message}. Select the camera again.`)
    }
    window.addEventListener('pagehide', event => {
        if (event.persisted) return
        void deckMedia.A.stop()
        void deckMedia.B.stop()
    })
    compositor.onFrame(() => {
        deckMedia.A.tick()
        deckMedia.B.tick()
    })

    // Which canvases can show live camera or video pixels, for the agent API,
    // which keeps them out of a session. A deck counts from the frame its
    // live source first uploads until it runs a program without media(): a
    // media() program keeps showing the last frame after its source stops. A
    // frozen output keeps the frame it froze on until it runs again.
    const liveTaint = { A: false, B: false }
    let frozenTaint = false
    function liveMedia() {
        for (const id of ['A', 'B']) {
            if (deckMedia[id].hasLiveMedia) liveTaint[id] = true
            else if (liveTaint[id] && !deckMedia[id].isMediaProgram()) liveTaint[id] = false
        }
        if (!compositor.freeze) frozenTaint = false
        else if (liveTaint.A || liveTaint.B) frozenTaint = true
        return { A: liveTaint.A, B: liveTaint.B, frozen: frozenTaint }
    }
    compositor.onFrame(() => liveMedia())
    const _originalSetFreeze = compositor.setFreeze.bind(compositor)
    compositor.setFreeze = (active) => {
        liveMedia()
        _originalSetFreeze(active)
        liveMedia()
    }

    function getProgramForDeck(deckId) {
        const title = state.decks[deckId].currentName
        return library.byTitle(title)
    }

    async function refreshDeckMediaUi(deckId) {
        const dm = deckMedia[deckId]
        const wrap = $(`deck-${deckId.toLowerCase()}-media`)
        const cameraSel = $(`deck-${deckId.toLowerCase()}-media-camera`)
        const fileBtn = $(`deck-${deckId.toLowerCase()}-media-file-btn`)
        const labelEl = $(`deck-${deckId.toLowerCase()}-media-label`)
        if (!wrap) return
        const program = getProgramForDeck(deckId)
        const isMedia = dm.isMediaProgram()
        wrap.hidden = !isMedia
        if (!isMedia) {
            dm.stop()
            if (cameraSel) cameraSel.hidden = true
            if (fileBtn) fileBtn.hidden = true
            if (labelEl) labelEl.textContent = ''
            return
        }
        const kind = program?.mediaSource || 'file'
        if (kind === 'camera') {
            if (fileBtn) fileBtn.hidden = true
            if (cameraSel) {
                cameraSel.hidden = false
                const devices = await dm.listCameras()
                // Build the option list. Rules:
                //   1. Placeholder always at index 0 (value="").
                //   2. Every labelled enumerated device gets its own
                //      option keyed by deviceId.
                //   3. If no labelled devices AND no camera is live,
                //      render a "Enable camera" sentinel that prompts
                //      for permission.
                //   4. If a camera IS live, ALWAYS include its label
                //      (under either its real deviceId or an
                //      __active__ pseudo-id when the browser doesn't
                //      report one), so the trigger can stay on the
                //      operator's picked device across refreshes.
                const labelled = devices.filter(d => d.label && d.deviceId)
                const opts = [{ value: '', text: '— pick camera —' }]
                const seen = new Set([''])
                for (const d of labelled) {
                    if (seen.has(d.deviceId)) continue
                    opts.push({ value: d.deviceId, text: d.label })
                    seen.add(d.deviceId)
                }
                if (dm.active === 'camera' && dm.currentLabel) {
                    const liveId = dm.currentCameraDeviceId || '__active__'
                    if (!seen.has(liveId)) {
                        opts.push({ value: liveId, text: dm.currentLabel })
                        seen.add(liveId)
                    }
                } else if (labelled.length === 0) {
                    opts.push({ value: '__default__', text: 'Enable camera (default device)' })
                }
                cameraSel.setOptions(opts)
                const liveSel = dm.active === 'camera'
                    ? (dm.currentCameraDeviceId || '__active__')
                    : ''
                cameraSel.setAttribute('value', liveSel)
            }
        } else {
            if (cameraSel) cameraSel.hidden = true
            if (fileBtn) fileBtn.hidden = false
        }
        if (labelEl) labelEl.textContent = dm.currentLabel || ''
    }

    function wireDeckMediaControls() {
        for (const deckId of ['A', 'B']) {
            const cameraSel = $(`deck-${deckId.toLowerCase()}-media-camera`)
            const fileBtn = $(`deck-${deckId.toLowerCase()}-media-file-btn`)
            const fileInput = $(`deck-${deckId.toLowerCase()}-media-file-input`)
            const labelEl = $(`deck-${deckId.toLowerCase()}-media-label`)
            if (cameraSel) cameraSel.addEventListener('change', async () => {
                const generation = ++cameraSelectionGeneration[deckId]
                const v = cameraSel.value
                // Placeholder (empty) or __active__ (already-running
                // camera) are no-ops.
                if (!v || v === '__active__') return
                // '__default__' = no labelled devices yet; pass empty
                // deviceId to getUserMedia so it prompts for permission
                // on whatever default camera the browser picks.
                const deviceId = v === '__default__' ? '' : v
                try {
                    await deckMedia[deckId].setCamera(deviceId)
                    if (generation !== cameraSelectionGeneration[deckId]) return
                    if (labelEl) labelEl.textContent = deckMedia[deckId].currentLabel
                    // Re-render so post-permission enumerated labels
                    // appear AND so the trigger picks up the live
                    // camera's __active__ option if the browser
                    // didn't report a deviceId.
                    await refreshDeckMediaUi(deckId)
                } catch (err) {
                    if (generation !== cameraSelectionGeneration[deckId]) return
                    cameraSel.value = ''
                    toast(`${deckId}: ${err.message || err}`)
                }
            })
            if (fileBtn && fileInput) {
                fileBtn.addEventListener('click', () => fileInput.click())
                fileInput.addEventListener('change', async () => {
                    const f = fileInput.files?.[0]
                    if (!f) return
                    try {
                        await deckMedia[deckId].setFile(f)
                        if (labelEl) labelEl.textContent = deckMedia[deckId].currentLabel
                        if (!f.type.startsWith('video/')) {
                            resetCollaborativeDeckText(deckId)
                            publishDeckDsl(deckId, 'image-selection')
                        }
                    } catch (err) {
                        toast(`${deckId}: ${err.message || err}`)
                    }
                })
            }
        }
    }
    wireDeckMediaControls()

    // Persist the active mixer effect + its overrides so a reload (and the
    // boot-time restore near the top of boot()) reproduces the operator's
    // tweaks. Both the dropdown AND the controls panel feed this; before the
    // panel fed it, panel-set overrides were never written and the restore
    // only ever saw an empty override map.
    function persistMixer() {
        const m = mixer.currentMixer
        const payload = { id: m.id, overrides: { ...mixer._currentOverrides } }
        try { localStorage.setItem('visualize.mixer.v1', JSON.stringify(payload)) } catch {}
    }
    // The controls panel fires on every slider `input` tick — debounce so a
    // drag doesn't hammer synchronous localStorage writes.
    let _mixerPersistTimer = null
    function persistMixerDebounced() {
        if (_mixerPersistTimer) clearTimeout(_mixerPersistTimer)
        _mixerPersistTimer = setTimeout(persistMixer, 250)
    }

    /**
     * Populate + wire the mixer-effect dropdown. Per-effect mode
     * (e.g. blend's blendMode param) is now exposed by the
     * MixerControls panel like any other parameter, so the old
     * sibling #mixer-mode dropdown was retired.
     */
    function wireMixerPicker(mixer) {
        const sel = $('mixer-effect')
        if (!sel) return

        // <select-dropdown> parses <option> children only on
        // connectedCallback, so post-connect population goes through
        // its programmatic setOptions API instead.
        sel.setOptions(MIXERS.map(m => ({ value: m.id, text: m.label })))
        sel.setAttribute('value', mixer.currentMixer.id)

        sel.addEventListener('change', () => selectMixerEffect(sel.value))
    }

    // Switch to a mixer effect at its defaults, like the mixer picker.
    // `persist: false` leaves the stored mixer choice alone.
    async function selectMixerEffect(id, { persist = true } = {}) {
        await mixer.setMixerEffect(id)
        mixerControlsPanel?.show(mixer.currentMixer.id)
        const sel = $('mixer-effect')
        if (sel && sel.value !== mixer.currentMixer.id) sel.value = mixer.currentMixer.id
        if (persist) persistMixer()
    }

    // Set one parameter of the current mixer effect, like its control.
    function setMixerParam(name, value, { persist = true } = {}) {
        mixer.setOverride(name, value)
        mixerControlsPanel?.show(mixer.currentMixer.id)
        if (persist) persistMixerDebounced()
    }

    let mixerControlsPanel = null

    /**
     * Mount the per-mixer-effect control panel below the main canvas.
     * Reads the noisemaker effect definition + builds a noisedeck-
     * style row per non-driver parameter. Refreshes whenever the
     * mixer-effect dropdown changes via wireMixerPicker().
     */
    function wireMixerControls(mixer) {
        const root = $('mixer-controls')
        if (!root) return
        // Pass a persist hook so panel-set overrides survive a reload (the
        // dropdown's own persist only fires on effect switch).
        mixerControlsPanel = new MixerControls(root, mixer, persistMixerDebounced)
        mixerControlsPanel.show(mixer.currentMixer.id)
    }

    /** Wire the per-deck DSL editor toggle, hot reload, and Cmd+Enter. */
    function wireDeckEditors() {
        for (const deckId of ['A', 'B']) {
            const deckEl = document.querySelector(`.deck[data-deck="${deckId}"]`)
            const panel = deckEl.querySelector('.deck-editor')
            const editor = deckEl.querySelector('code-editor')
            const toggleBtn = deckEl.querySelector('.deck-edit-toggle')

            editor.setTokenizer?.(dslTokenizer)

            toggleBtn.addEventListener('click', () => {
                const opening = panel.hidden
                panel.hidden = !opening
                toggleBtn.classList.toggle('active', opening)
                if (opening) {
                    editor.value = curatedRuntimeDsl(collaborativeDeckText(deckId))
                    requestAnimationFrame(() => editor.focus?.())
                }
            })

            let hotReloadTimer = null
            async function compileFromEditor() {
                const dsl = editor.value
                if (!dsl.trim()) return
                setCollaborativeDeckText(deckId, dsl, { syncOpen: false })
                const res = await state.decks[deckId].load(dsl, '(custom)')
                if (res.superseded || editor.value !== dsl) return
                if (!res.success) {
                    showDeckEditorError(deckId, res.error || 'compile failed')
                    return
                }
                clearDeckEditorError(deckId)
                audio.refreshDeckStates()
                const labels = deckLabels[deckId]
                if (labels) {
                    labels.name.textContent = '(custom)'
                    labels.tag.textContent = ''
                }
                publishDeckDsl(deckId, 'editor-compile')
                updateLed()
            }

            // Hot reload — recompile 500ms after the user stops typing.
            // Mirrors polymorphic's behavior; no compile button needed.
            editor.addEventListener('input', () => {
                setCollaborativeDeckText(deckId, editor.value, { syncOpen: false })
                if (hotReloadTimer) clearTimeout(hotReloadTimer)
                hotReloadTimer = setTimeout(() => {
                    hotReloadTimer = null
                    compileFromEditor()
                }, 500)
            })
            // Cmd/Ctrl+Enter forces an immediate recompile.
            editor.addEventListener('forcerecompile', () => {
                if (hotReloadTimer) {
                    clearTimeout(hotReloadTimer)
                    hotReloadTimer = null
                }
                compileFromEditor()
            })
        }
    }

    /** Keep an open editor in sync with the deck's currently loaded DSL.
     *  Reads directly from the deck — the renderer is the single source
     *  of truth (this covers post-load, post-rebind, and post-scene-
     *  recall all in one path). */
    function syncDeckEditor(deckId) {
        const { panel, editor } = deckEditorElements(deckId)
        if (!panel || !editor || panel.hidden) return
        editor.value = curatedRuntimeDsl(collaborativeDeckText(deckId))
    }

    wireDeckEditors()

    // Drag-drop on deck panel. Bound to the .deck root rather than
    // the canvas-wrap (which is now absolute-positioned + z-index:0
    // behind the head/content/meta strips, so it never receives
    // dragover/drop on its own).
    document.querySelectorAll('.deck').forEach(deck => {
        const deckId = deck.dataset.deck
        deck.addEventListener('dragover', (e) => { e.preventDefault(); deck.classList.add('drag-over') })
        deck.addEventListener('dragleave', () => deck.classList.remove('drag-over'))
        deck.addEventListener('drop', async (e) => {
            e.preventDefault()
            deck.classList.remove('drag-over')
            const title = e.dataTransfer.getData('text/program-title')
            const p = library.byTitle(title)
            if (p) await loadProgram(deckId, p)
        })
    })

    // BPM / tap / divider / phase controls all live inside <tempo-bar>: the
    // component wires its own BPM field (input/change → scheduler.bpm), divider
    // (→ scheduler.divider), tap button (→ scheduler.tap()), reset button
    // (→ resetPhase) and phase slider (→ setPhaseOffset), and mirrors bpm/divider
    // back into its own DOM. We only layer on the app-specific side effects.

    // The 'T' keyboard shortcut taps through the component so its tap-button
    // flash + scheduler.tap() (→ onChange → applyLoopFromBpm) all fire.
    function doTap() { tempoBar.tap() }

    // Phase controls — when <tempo-bar> provides scheduler.onPhaseChange, both
    // slider input and phase reset route through the public callback wired
    // above. Keep a transitional DOM-event fallback for older shared bundles
    // without onPhaseChange so decks never depend on private scheduler fields.
    if (typeof scheduler.onPhaseChange !== 'function') {
        const phaseResetBtn = tempoBar.querySelector('.tempo-bar__reset')
        const phaseSlider = tempoBar.querySelector('.tempo-bar__phase-slider')
        if (phaseResetBtn) {
            phaseResetBtn.addEventListener('click', () => {
                applyPhaseToDecks(0, { reset: true, anchorMs: schedulerBeatOriginMs() })
            })
        }
        if (phaseSlider) {
            phaseSlider.addEventListener('input', () => {
                applyPhaseToDecks(Number(phaseSlider.value), { reset: false })
            })
        }
    }

    // Per-beat side effects (the beat dots are now internal to <tempo-bar>):
    // beat-driven strobe + the live deck's quarter-note pulse glow. Driven by
    // the component's 'beat' event, whose detail is the BeatScheduler payload.
    const deckPanelA = document.querySelector('.deck.deck-a')
    const deckPanelB = document.querySelector('.deck.deck-b')
    tempoBar.addEventListener('beat', () => {
        // Beat-driven strobe
        if (compositor.strobe) compositor.strobeBlink()
        // Pulse the live deck's glow on each quarter note. The pulse
        // class re-adds via rAF so a brief class-removal + re-add
        // restarts the CSS transition every beat (otherwise the
        // browser elides the no-op toggle).
        for (const deckEl of [deckPanelA, deckPanelB]) {
            if (!deckEl || !deckEl.classList.contains('live')) continue
            deckEl.classList.remove('beat-pulse')
            // Force a reflow so the class re-add triggers the keyframe
            // animation cleanly from t=0 each beat.
            void deckEl.offsetWidth
            deckEl.classList.add('beat-pulse')
        }
    })

    // Main FX buttons
    document.querySelectorAll('.fx-button').forEach(btn => {
        const fx = btn.dataset.fx
        btn.addEventListener('click', () => toggleFx(fx, btn))
    })

    function toggleFx(fx, btnEl, forceState) {
        const btn = btnEl || document.querySelector(`.fx-button[data-fx="${fx}"]`)
        if (fx === 'flash') {
            compositor.flash()
            // Also pulse the CSS overlay for a soft "screen flash" feel
            // on top of the canvas-level white frame
            if (flashOverlayEl) {
                flashOverlayEl.classList.add('flash')
                setTimeout(() => flashOverlayEl.classList.remove('flash'), 300)
            }
            if (btn) {
                btn.classList.add('flash-active')
                setTimeout(() => btn.classList.remove('flash-active'), 150)
            }
            return
        }
        const active = typeof forceState === 'boolean'
            ? forceState
            : (btn ? !btn.classList.contains('active') : !compositor[fx])
        if (fx === 'strobe') compositor.setStrobe(active)
        else if (fx === 'invert') compositor.setInvert(active)
        else if (fx === 'bw') compositor.setBW(active)
        else if (fx === 'zoom') compositor.setZoom(active)
        else if (fx === 'freeze') compositor.setFreeze(active)
        if (btn) {
            btn.classList.toggle('active', active)
            btn.setAttribute('aria-pressed', active ? 'true' : 'false')
            btn.dataset.state = active ? 'on' : 'off'
        }
    }

    // Auto-VJ toggle (with mutual exclusion against Auto-Mix below)
    function setAutoVj(on) {
        if (autoMix.enabled === on) return
        autoMix.setEnabled(on)
        $('automix-toggle').dataset.state = on ? 'on' : 'off'
        if (on && autoXfade.enabled) {
            autoXfade.setEnabled(false)
            updateAutoXfadeToggleUi()
            persistAutoXfade()
        }
    }
    $('automix-toggle').addEventListener('click', () => setAutoVj(!autoMix.enabled))

    // ── Auto-Mix UI wiring ───────────────────────────────────────────
    const autoXfadeToggleEl = $('automixer-toggle')
    const autoXfadeSourceEl = $('automixer-source')

    function updateAutoXfadeToggleUi() {
        autoXfadeToggleEl.dataset.state = autoXfade.enabled ? 'on' : 'off'
    }
    function syncAutoXfadeSourceUi() {
        const s = autoXfade.source
        let key = 'osc:0'
        if (s.kind === 'osc') key = `osc:${s.oscType}`
        else if (s.kind === 'audio') key = `audio:${s.band}`
        else if (s.kind === 'midi') key = `midi:${s.channel}`
        if (autoXfadeSourceEl) autoXfadeSourceEl.value = key
    }
    syncAutoXfadeSourceUi()
    updateAutoXfadeToggleUi()

    function setAutoXfadeEnabled(on, { persist = true } = {}) {
        autoXfade.setEnabled(on)
        updateAutoXfadeToggleUi()
        // The onEnableChange wiring above already disables autoMix when
        // autoXfade goes on; mirror its pill state here.
        $('automix-toggle').dataset.state = autoMix.enabled ? 'on' : 'off'
        if (persist) persistAutoXfade()
    }
    autoXfadeToggleEl.addEventListener('click', () => setAutoXfadeEnabled(!autoXfade.enabled))

    // `v` is a source control value: 'osc:0', 'audio:low', 'midi:0'.
    function setAutoXfadeSource(v, { persist = true } = {}) {
        const [kind, rest] = v.split(':')
        if (kind === 'osc') autoXfade.setSource({ kind: 'osc', oscType: parseInt(rest, 10) })
        else if (kind === 'audio') autoXfade.setSource({ kind: 'audio', band: rest })
        else if (kind === 'midi') autoXfade.setSource({ kind: 'midi', channel: parseInt(rest, 10) })
        if (persist) persistAutoXfade()
    }
    autoXfadeSourceEl.addEventListener('change', () => setAutoXfadeSource(autoXfadeSourceEl.value))
    $('automix-bars').addEventListener('change', (e) => {
        autoMix.setBarsPerScene(clampBarsPerScene(e.target.value))
    })
    function setCrossfadeCurve(value, { persist = true } = {}) {
        state.curve = parseCrossfadeCurve(value)
        autoMix.setCurve(state.curve)
        compositor.setCurve(state.curve)
        if (persist) persistCurve()
    }
    $('automix-curve').addEventListener('change', (e) => setCrossfadeCurve(e.target.value))

    // Crossfade curve persistence — the VJ's preferred curve feel
    // (linear / dipped / sharp / cut) survives a page reload so a gig
    // setup doesn't silently snap back to 'dipped'. Invalid or missing
    // values fall back to the default via parseCrossfadeCurve. Restoring
    // goes through the same three targets as the dropdown change path
    // (state, compositor, autoMix) and never touches the crossfader
    // value or MIDI bindings (soft-takeover neutrality).
    const CURVE_STORAGE_KEY = 'visualize.curve.v1'
    function persistCurve() {
        try {
            localStorage.setItem(CURVE_STORAGE_KEY, JSON.stringify({ curve: state.curve }))
        } catch {}
    }
    function loadCurvePrefs() {
        let parsed
        try {
            parsed = JSON.parse(localStorage.getItem(CURVE_STORAGE_KEY) || 'null')
        } catch {
            return
        }
        const curve = parseCrossfadeCurve(parsed && parsed.curve)
        if (curve === state.curve) return
        state.curve = curve
        compositor.setCurve(curve)
        autoMix.setCurve(curve)
        const sel = $('automix-curve')
        if (sel) sel.value = curve
    }
    loadCurvePrefs()

    // Fade duration — single source of truth for both the manual
    // auto-fade button and auto-VJ scene transitions. Stored on
    // state and pushed into AutoMix so its tickFrame uses the
    // user-set number of seconds instead of a bars-derived value.
    const fadeDurEl = $('fade-duration')
    if (fadeDurEl) {
        fadeDurEl.querySelector('.slider')?.setAttribute('aria-label', 'Fade time in seconds')
        fadeDurEl.value = state.fadeDurSec
        fadeDurEl.addEventListener('input', () => {
            const v = Number(fadeDurEl.value)
            if (!Number.isFinite(v) || v <= 0) return
            state.fadeDurSec = v
            autoMix.setFadeDurationSec(v)
        })
        autoMix.setFadeDurationSec(state.fadeDurSec)
    }

    // Record
    $('record-toggle').addEventListener('click', () => recorder.toggle())
    $('output-window').addEventListener('click', () => outputWin.toggle())

    // Fullscreen
    $('fullscreen-toggle').addEventListener('click', () => toggleFullscreen())
    $('about-btn').addEventListener('click', () => aboutDialog.show())
    $('seance-dialog')?.querySelector('.hf-seance-join-input')?.setAttribute('aria-label', 'Session ID')
    $('go-online-btn').addEventListener('click', () => $('seance-dialog')?.show())
    // "connect agent..." shows where an agent can be answered: offline, or
    // online in a session this tab took online.
    function refreshConnectAgentButton() {
        const button = $('connect-agent-btn')
        if (!button) return
        button.hidden = !onlineCollaborationEnabled || !customElements.get('agent-connect-dialog')
            || !(online?.canConnectAgent?.() ?? true)
    }
    // Online, the session button offers the way back: it opens the session,
    // where Go Offline is.
    function refreshGoOnlineButton() {
        const button = $('go-online-btn')
        if (!button) return
        const live = ['online', 'readonly'].includes(online?.getStatus?.())
        button.dataset.title = live ? 'go offline...' : 'Collaborate online'
        button.setAttribute('aria-label', live ? 'go offline...' : 'Online collaboration')
    }
    $('connect-agent-btn').addEventListener('click', () => {
        online?.syncStatusUi?.()
        $('agent-connect-dialog')?.show?.()
    })
    document.addEventListener('fullscreenchange', () => {
        const inFullscreen = !!document.fullscreenElement
        document.getElementById('app').classList.toggle('fullscreen-main', inFullscreen)
        if (inFullscreen) {
            lockFullscreenEscape()
        } else {
            unlockFullscreenEscape()
        }
    })
    keepScreenAwakeInFullscreen()

    function toggleFullscreen() {
        const app = document.getElementById('app')
        if (!document.fullscreenElement) {
            app.classList.add('fullscreen-main')
            app.requestFullscreen?.()
                .then(() => lockFullscreenEscape())
                .catch(() => app.classList.remove('fullscreen-main'))
        } else {
            unlockFullscreenEscape()
            document.exitFullscreen?.()
            app.classList.remove('fullscreen-main')
        }
    }

    // Theme picker (Handfish themes; the inline <script> in index.html
    // already applied the saved theme before paint, so this just wires the
    // dropdown UI).
    const themeHost = $('theme-picker-host')
    if (themeHost) mountThemePicker({ container: themeHost, storageKey: 'visualize.theme.v1' })

    // Settings drawer
    const drawer = $('settings-drawer')
    // Reflect the renderer ACTUALLY running (read from the deck's live
    // pipeline via activeBackend), not just the saved preference: a
    // WebGPU preference silently falls back to WebGL2 on browsers/GPUs
    // without support, and the operator deserves to see that rather than
    // a switch that looks honored when it wasn't.
    function refreshActiveRenderer() {
        const el = $('active-renderer')
        if (!el) return
        const deck = state.decks.A   // both decks share one preference
        const active = deck.activeBackend
        const label = active === 'webgpu' ? 'WebGPU' : 'WebGL2'
        // `deck.preferWebGPU` is the preference applied at boot — the live
        // toggle/`state` may have changed since, but that only takes
        // effect on reload. Flag a genuine fallback only: asked for WebGPU
        // this session yet WebGL2 is what's running.
        const fellBack = deck.preferWebGPU && active !== 'webgpu'
        el.textContent = fellBack ? `active: ${label} (WebGPU unavailable)` : `active: ${label}`
    }
    function openSettings() {
        if (typeof closeScenesDrawer === 'function') closeScenesDrawer()
        drawer.setAttribute('aria-hidden', 'false')
        refreshAudioDevices()
        refreshActiveRenderer()
    }
    function closeSettings({ restoreFocus = false } = {}) {
        const wasOpen = drawer.getAttribute('aria-hidden') === 'false'
        drawer.setAttribute('aria-hidden', 'true')
        if (wasOpen && (restoreFocus || drawer.contains(document.activeElement))) {
            $('settings-toggle')?.focus?.()
        }
    }
    $('settings-toggle').addEventListener('click', () => {
        if (isDrawerOpen(drawer)) closeSettings({ restoreFocus: true }); else openSettings()
    })
    $('settings-close').addEventListener('click', () => closeSettings({ restoreFocus: true }))

    // User effects panel — import + delete affordances. The list
    // re-renders from IndexedDB on each onChange so the operator's
    // view stays in sync with whatever the share-loader path or other
    // tabs of the same app are doing.
    setupUserEffectsPanel(userEffects, state.decks.A.inner)

    async function refreshAudioDevices() {
        const selectionGeneration = audioSelectionGeneration
        const refreshGeneration = ++audioDeviceRefreshGeneration
        // <select-dropdown> exposes setOptions() for programmatic
        // population. We use that rather than appending <option>
        // children because the component's children-parser remaps
        // empty-value options to their textContent (so our
        // <option value=""> placeholder would lose its sentinel).
        const sel = $('audio-device')
        const cur = sel.value
        const devices = await audio.listDevices()
        const nativeDevices = await refreshSyncAudioDevices()
        if (selectionGeneration !== audioSelectionGeneration || refreshGeneration !== audioDeviceRefreshGeneration) return
        const opts = [{ value: '', text: '— pick to enable —' }]
        // Pre-permission browsers return entries with empty deviceId
        // + empty label. Safari returns an empty list. Either way:
        // fall back to a single sentinel entry that maps to
        // getUserMedia({audio:true}); the next refresh shows labels.
        const labelled = devices.filter(d => d.label && d.deviceId)
        if (labelled.length > 0) {
            for (const d of labelled) {
                opts.push({ value: d.deviceId, text: d.label })
            }
        } else {
            opts.push({ value: '__default__', text: 'Enable audio (default device)' })
        }
        for (const device of nativeDevices) {
            if (device.connected) opts.push({ value: device.id, text: device.name })
        }
        sel.setOptions(opts)
        // Pick initial value: live device preferred, else what was
        // selected before the refresh, else the placeholder.
        let initialValue = ''
        const validValues = new Set(opts.map(o => o.value))
        if (audio.enabled && audio.currentDeviceId && validValues.has(audio.currentDeviceId)) {
            initialValue = audio.currentDeviceId
        } else if (cur && validValues.has(cur)) {
            initialValue = cur
        }
        sel.setAttribute('value', initialValue)
    }

    async function handleAudioDeviceChange(e) {
        const generation = ++audioSelectionGeneration
        const sel = e.target
        const value = sel.value
        if (!value) {
            await audio.disable()
            return
        }
        // '__default__' is the sentinel we render when no device labels
        // are visible (pre-permission). enable('') falls through to the
        // browser's default audioinput, which prompts for permission and
        // gives us labels on the next refresh.
        const deviceId = value === '__default__' ? '' : value
        const ok = await audio.enable(deviceId)
        if (generation !== audioSelectionGeneration) return
        if (ok) {
            await refreshAudioDevices()
        } else {
            // enable() failed (likely permission denied). Reset to the
            // placeholder so re-selecting the same option dispatches
            // 'change' again — otherwise the user is stuck.
            sel.value = ''
        }
    }
    $('audio-device').addEventListener('change', handleAudioDeviceChange)
    $('sync-audio-connect').addEventListener('click', async () => {
        const button = $('sync-audio-connect')
        const status = $('sync-audio-status')
        button.disabled = true
        status.textContent = 'Connecting to Sync. Approve audio access in the companion.'
        try {
            const devices = await connectSyncAudio()
            await refreshAudioDevices()
            status.textContent = devices.length ? 'Select a Sync input from the device list.' : 'Sync has no audio inputs.'
        } catch (error) {
            status.textContent = error.message || 'Sync audio could not connect.'
        } finally {
            button.disabled = false
        }
    })
    const audioSensInput = $('audio-sensitivity')
    const audioSensVal = $('audio-sensitivity-val')
    if (audioSensInput) {
        audioSensInput.value = String(audio.sensitivity)
    }
    if (audioSensVal) {
        audioSensVal.textContent = `${audio.sensitivity.toFixed(1)}×`
    }
    let _audioPersistTimer = null
    function persistAudioSensitivityDebounced(v) {
        if (_audioPersistTimer) clearTimeout(_audioPersistTimer)
        _audioPersistTimer = setTimeout(() => {
            persistAudioSensitivity(v)
            _audioPersistTimer = null
        }, 200)
    }

    audioSensInput?.addEventListener('input', (e) => {
        const v = parseFloat(e.target.value)
        audio.setSensitivity(v)
    })
    audioSensInput?.addEventListener('change', () => {
        if (_audioPersistTimer) {
            clearTimeout(_audioPersistTimer)
            _audioPersistTimer = null
        }
        persistAudioSensitivity(audio.sensitivity)
    })
    audio.onSensitivityChange((v) => {
        persistAudioSensitivityDebounced(v)
        if (audioSensInput && parseFloat(audioSensInput.value) !== v) {
            audioSensInput.value = String(v)
        }
        if (audioSensVal) {
            audioSensVal.textContent = `${v.toFixed(1)}×`
        }
    })

    // MIDI
    $('midi-enable').addEventListener('click', async () => {
        const on = await midi.toggle()
        $('midi-enable').textContent = on ? 'disable MIDI' : 'enable MIDI'
    })

    // Quick-toggle audio/MIDI from the topbar pills. Audio enable falls
    // back to the OS default mic — once permission is granted, the device
    // dropdown in settings repopulates with labelled devices so users can
    // pick a specific input. setAudioInput resolves to whether audio input
    // is on.
    async function setAudioInput(on) {
        if (!on) {
            if (audio.enabled) await audio.disable()
        } else if (!audio.enabled) {
            const ok = await audio.enable('')
            if (!ok) toast('audio: enable failed (check mic permission)')
            else await refreshAudioDevices()
        }
        return audio.enabled
    }
    $('audio-status').addEventListener('click', () => setAudioInput(!audio.enabled))
    $('midi-status').addEventListener('click', async () => {
        const on = await midi.toggle()
        $('midi-enable').textContent = on ? 'disable MIDI' : 'enable MIDI'
    })
    $('midi-clock-enable').checked = midi.followClock
    function setFollowMidiClock(on, { persist = true } = {}) {
        if (!persist) {
            withoutStoring(['visualize.midi.clock.v1'], () => setFollowMidiClock(on))
            return
        }
        midi.followClock = on
        if ($('midi-clock-enable').checked !== on) $('midi-clock-enable').checked = on
        toast(midi.followClock ? 'following MIDI clock for BPM' : 'BPM is manual / tap')
    }
    $('midi-clock-enable').addEventListener('change', (e) => setFollowMidiClock(e.target.checked))
    // <label>-for-input association doesn't work with custom elements,
    // so forward clicks on the row's text span to the inner toggle.
    for (const row of document.querySelectorAll('.checkbox-row')) {
        row.querySelector('[role="switch"]')?.setAttribute('aria-labelledby', row.querySelector('span').id)
        row.addEventListener('click', (e) => {
            const toggle = row.querySelector('toggle-switch')
            if (!toggle || toggle.disabled) return
            if (e.target === toggle || toggle.contains(e.target)) return
            toggle.checked = !toggle.checked
            toggle.dispatchEvent(new Event('change', { bubbles: true }))
        })
    }

    // MIDI learn rows
    registerMidiControls(midi, {
        crossfader: moveCrossfader,
        crossfaderValue: () => state.crossfade,
        speedA: (v01) => setDeckSpeed('A', 0.1 + v01 * 3.9),
        speedAValue: () => (state.decks.A.speed - 0.1) / 3.9,
        speedB: (v01) => setDeckSpeed('B', 0.1 + v01 * 3.9),
        speedBValue: () => (state.decks.B.speed - 0.1) / 3.9,
        fxToggle: (name) => toggleFx(name),
        fxFlash: () => toggleFx('flash'),
    })
    midi.onLearnUpdate((rows) => renderLearnRows(rows, midi))
    renderLearnRows(midi.getLearnView(), midi)

    // Live value bars — engine fires per message; coalesce to one DOM
    // update per frame to avoid thrash.
    let _activityPending = null
    midi.onControlActivity((controlId, payload) => {
        if (!renderLearnRows._bars) return
        const entry = renderLearnRows._bars.get(controlId)
        if (!entry) return
        _activityPending = _activityPending || new Map()
        _activityPending.set(controlId, payload)
        if (_activityPending._scheduled) return
        _activityPending._scheduled = true
        requestAnimationFrame(() => {
            const batch = _activityPending; _activityPending = null
            if (!batch || !renderLearnRows._bars) return
            for (const [id, p] of batch) {
                const e = renderLearnRows._bars.get(id)
                if (!e) continue
                e.fill.style.width = `${Math.round((p.value01 || 0) * 100)}%`
                e.row.classList.toggle('pickup', !!p.pickup)
                // Pickup direction arrow
                if (p.pickup && p.armSide != null) {
                    if (e.dir) e.dir.textContent = p.armSide > 0 ? '◂' : '▸'
                } else {
                    if (e.dir) e.dir.textContent = ''
                }
                // Engage pulse: transition from pickup→engaged
                if (e.prevPickup && !p.pickup) {
                    clearTimeout(e._flashTimer)
                    e.row.classList.remove('ml-engaged-flash')
                    // Force reflow so re-adding the class restarts the animation
                    void e.row.offsetWidth
                    e.row.classList.add('ml-engaged-flash')
                    e._flashTimer = setTimeout(() => e.row.classList.remove('ml-engaged-flash'), 300)
                }
                e.prevPickup = !!p.pickup
            }
        })
    })

    $('midi-learn-clear').addEventListener('click', () => midi.clearAllAssignments())

    // Main resolution / loop / WebGPU
    // `persist: false` leaves the stored resolution alone.
    function setMainResolution(w, h, { persist = true } = {}) {
        state.mainRes = { width: w, height: h }
        state.decks.A.resize(w, h)
        state.decks.B.resize(w, h)
        mixer.resize(w, h)
        compositor.resize(w, h)
        $('main-res').textContent = `${w}×${h}`
        toast(`main: ${w}×${h}`)
        if (persist) persistMainResolution()
    }
    $('main-resolution').value = `${state.mainRes.width}x${state.mainRes.height}`
    $('main-res').textContent = `${state.mainRes.width}×${state.mainRes.height}`
    $('main-resolution').addEventListener('change', (e) => {
        const [w, h] = e.target.value.split('x').map(Number)
        setMainResolution(w, h)
    })
    const webgpuToggle = $('prefer-webgpu')
    webgpuToggle.checked = state.preferWebGPU
    function setPreferWebGPU(on) {
        state.preferWebGPU = on === true
        if (webgpuToggle.checked !== state.preferWebGPU) webgpuToggle.checked = state.preferWebGPU
        persistRendererPrefs()
        toast(state.preferWebGPU
            ? 'WebGPU preferred on next reload'
            : 'WebGL2 preferred on next reload')
        // The change only lands on reload, so the active backend is
        // unchanged for now — repaint anyway so the indicator stays
        // truthful if the operator toggles with the drawer open.
        refreshActiveRenderer()
    }
    webgpuToggle.addEventListener('change', (e) => setPreferWebGPU(e.target.checked === true))
    // FPS readout
    setInterval(() => {
        fpsEl.textContent = String(compositor.fps)
    }, 500)

    // ── Scenes ───────────────────────────────────────────────────────────
    const scenes = new Scenes()
    // Scenes saved before images had their own storage hold them as text in
    // localStorage. Move the bytes to IndexedDB; non-blocking, but saves
    // wait for it (sceneImagesMigrated).
    migrateSceneImages(scenes).catch(err => console.error('[Scenes] could not move scene images', err))
    const scenesDrawer = $('scenes-drawer')
    const scenesList = $('scenes-list')
    const sceneNameInput = $('scene-name-input')

    /** Snapshot accessor — passed to Scenes.snapshot(). */
    function snapshotAccessors() {
        return {
            decks: state.decks,
            getXfade: () => state.crossfade,
            getCurve: () => state.curve,
            scheduler,
            getFxState: () => ({
                strobe: compositor.strobe,
                invert: compositor.invert,
                bw: compositor.bw,
                zoom: compositor.zoom,
                freeze: compositor.freeze
            }),
            getAutoMixConfig: () => ({
                enabled: autoMix.enabled,
                barsPerScene: autoMix.barsPerScene,
                curve: $('automix-curve').value
            }),
            // Mixer effect + per-effect overrides have major visual
            // impact (different blend modes look wildly different).
            // Captured so a scene round-trip reproduces what the
            // operator was looking at.
            getMixerState: () => mixerControlsPanel ? {
                id: mixer.currentMixer.id,
                overrides: { ...mixer._currentOverrides }
            } : null,
            // Per-deck pixel density — manual choice affects sharpness
            // and the visual feel.
            getDeckDensity: () => ({
                A: { ...state.deckDensity.A },
                B: { ...state.deckDensity.B }
            }),
            getAutoXfadeConfig: () => autoXfade.snapshot()
        }
    }

    /** Applicator — passed to Scenes.apply(). */
    function applyAccessors() {
        return {
            decks: state.decks,
            setXfade: (v) => {
                state.crossfade = v
                compositor.setCrossfade(v)
                xfaderEl.value = String(v)
                updateLiveIndicator()
            },
            setCurve: (c) => {
                state.curve = c
                compositor.setCurve(c)
                autoMix.setCurve(c)
                const sel = $('automix-curve')
                if (sel) sel.value = c
            },
            scheduler,
            setFx: (fx) => {
                // Match each toggle to the saved state; call toggleFx
                // only when the active state differs.
                for (const name of ['strobe', 'invert', 'bw', 'zoom', 'freeze']) {
                    const want = !!fx[name]
                    const have = compositor[name]
                    if (want !== have) {
                        const btn = document.querySelector(`.fx-button[data-fx="${name}"]`)
                        toggleFx(name, btn, want)
                    }
                }
            },
            setAutoMixConfig: (cfg) => {
                if (cfg.barsPerScene != null) {
                    const clamped = clampBarsPerScene(cfg.barsPerScene)
                    autoMix.setBarsPerScene(clamped)
                    const sel = $('automix-bars')
                    if (sel) {
                        const strVal = String(clamped)
                        const opts = sel.getOptions ? sel.getOptions().map(o => o.value) : Array.from(sel.querySelectorAll('option')).map(o => o.value)
                        if (opts.includes(strVal)) {
                            sel.value = strVal
                        } else {
                            const nums = opts.map(Number).filter(Number.isFinite)
                            if (nums.length > 0) {
                                const closest = nums.reduce((prev, curr) => Math.abs(curr - clamped) < Math.abs(prev - clamped) ? curr : prev)
                                sel.value = String(closest)
                            }
                        }
                    }
                }
                if (cfg.curve) {
                    autoMix.setCurve(cfg.curve)
                    state.curve = cfg.curve
                    compositor.setCurve(cfg.curve)
                }
                // Sync the auto-VJ button without toggling (only flip if
                // saved state differs from current)
                if (autoMix.enabled !== !!cfg.enabled) {
                    autoMix.setEnabled(!!cfg.enabled)
                    $('automix-toggle').dataset.state = cfg.enabled ? 'on' : 'off'
                }
            },
            setMixerState: async (m) => {
                if (!m || !m.id || !mixerControlsPanel) return
                await mixer.setMixerEffect(m.id, m.overrides || {})
                mixerControlsPanel.show(mixer.currentMixer.id)
                const sel = $('mixer-effect')
                if (sel) sel.value = mixer.currentMixer.id
            },
            setDeckDensity: (d) => {
                if (!d) return
                for (const id of ['A', 'B']) {
                    const saved = d[id]
                    if (!saved) continue
                    state.deckDensity[id] = { mode: saved.mode, value: saved.value }
                    state.decks[id].setPixelDensity(saved.value)
                }
            },
            setAutoXfadeConfig: (cfg) => {
                autoXfade.restore(cfg)
                syncAutoXfadeSourceUi()
                updateAutoXfadeToggleUi()
                persistAutoXfade()
            },
            refreshAudio: () => audio.refreshDeckStates(),
            refreshRebind: () => {
                // After a scene recall the deck's _currentDsl is the
                // regenerated rebind DSL — push it back into any open
                // editor and refresh the per-deck UI chrome too.
                updateBandpassBtn('A')
                updateBandpassBtn('B')
                updateOscCountBtn('A')
                updateOscCountBtn('B')
                updateDensityButton('A')
                updateDensityButton('B')
                resetCollaborativeDeckText('A', { syncOpen: false })
                resetCollaborativeDeckText('B', { syncOpen: false })
                clearDeckEditorError('A')
                clearDeckEditorError('B')
                syncDeckEditor('A')
                syncDeckEditor('B')
                refreshDeckMediaUi('A')
                refreshDeckMediaUi('B')
                publishAllDecks('scene-recall')
                // Scenes.apply loads decks directly, bypassing
                // loadProgram's label write — keep the headers and the
                // speed sliders on the state the decks actually run now.
                for (const deckId of ['A', 'B']) {
                    const labels = deckLabels[deckId]
                    if (labels) labels.name.textContent = state.decks[deckId].currentName || '—'
                    const speed = state.decks[deckId]._speed ?? 1
                    const slider = $(`speed-${deckId.toLowerCase()}`)
                    const val = $(`speed-${deckId.toLowerCase()}-val`)
                    if (slider) slider.value = String(speed)
                    if (val) val.textContent = `${speed.toFixed(1)}×`
                }
            }
        }
    }

    let editingSceneName = null

    function renderScenes() {
        const list = scenes.scenes
        scenesList.innerHTML = ''
        if (list.length === 0) {
            editingSceneName = null
            const empty = document.createElement('div')
            empty.className = 'scenes-empty'
            empty.textContent = 'no scenes saved yet — set up your decks and save a snapshot above'
            scenesList.appendChild(empty)
            return
        }
        list.forEach((s, i) => {
            const row = document.createElement('div')
            row.className = 'scene-row'
            const hot = i < 9 ? `⇧${i + 1}` : ''
            const fxBadges = Object.entries(s.fx || {})
                .filter(([, v]) => v)
                .map(([k]) => k.toUpperCase())
                .join('·') || '—'

            const isEditing = editingSceneName === s.name
            if (isEditing) {
                row.classList.add('editing')
                row.innerHTML = `
                    <span class="sr-key">${hot}</span>
                    <span class="sr-edit-wrap">
                        <input type="text" class="sr-rename-input" maxlength="40" value="${escapeHtml(s.name)}" aria-label="Rename scene">
                        <div class="sr-meta">${Math.round(s.bpm || 0)} BPM · ${fxBadges}</div>
                    </span>
                `
                const actions = document.createElement('span')
                actions.className = 'sr-actions'

                const saveBtn = document.createElement('button')
                saveBtn.className = 'sr-rename-save'
                saveBtn.textContent = 'save'
                setTooltip(saveBtn, 'save new name')

                const cancelBtn = document.createElement('button')
                cancelBtn.className = 'sr-rename-cancel'
                cancelBtn.textContent = 'cancel'
                setTooltip(cancelBtn, 'cancel rename')

                actions.appendChild(saveBtn)
                actions.appendChild(cancelBtn)
                row.appendChild(actions)

                const input = row.querySelector('.sr-rename-input')

                const doSave = () => {
                    const newName = input.value
                    const valRes = scenes.validateName(newName, s.name)
                    if (!valRes.ok) {
                        toast(valRes.message || 'invalid scene name')
                        input.classList.add('sr-input-error')
                        input.focus()
                        return
                    }
                    editingSceneName = null
                    if (valRes.unchanged) {
                        renderScenes()
                        return
                    }
                    const res = scenes.rename(s.name, newName)
                    if (res.ok) {
                        toast(`renamed: ${res.name}`)
                    }
                }

                const doCancel = () => {
                    editingSceneName = null
                    renderScenes()
                }

                saveBtn.addEventListener('click', (e) => {
                    e.stopPropagation()
                    doSave()
                })

                cancelBtn.addEventListener('click', (e) => {
                    e.stopPropagation()
                    doCancel()
                })

                input.addEventListener('click', (e) => {
                    e.stopPropagation()
                })

                input.addEventListener('input', () => {
                    input.classList.remove('sr-input-error')
                })

                input.addEventListener('keydown', (e) => {
                    e.stopPropagation()
                    if (e.key === 'Enter') {
                        e.preventDefault()
                        doSave()
                    } else if (e.key === 'Escape') {
                        e.preventDefault()
                        doCancel()
                    }
                })

                setTimeout(() => {
                    input.focus()
                    input.select()
                }, 0)
            } else {
                row.innerHTML = `
                    <span class="sr-key">${hot}</span>
                    <span>
                        <div class="sr-name tooltip" data-title="Double-click to rename">${escapeHtml(s.name)}</div>
                        <div class="sr-meta">${Math.round(s.bpm || 0)} BPM · ${fxBadges}</div>
                    </span>
                `
                const actions = document.createElement('span')
                actions.className = 'sr-actions'

                const load = document.createElement('button')
                load.textContent = 'recall'
                setTooltip(load, i < 9 ? `Recall scene (Shift+${i + 1})` : 'Recall scene')
                load.addEventListener('click', (e) => {
                    e.stopPropagation()
                    recallScene(s)
                })

                const ren = document.createElement('button')
                ren.className = 'sr-rename'
                ren.textContent = 'rename'
                setTooltip(ren, 'rename scene')
                ren.addEventListener('click', (e) => {
                    e.stopPropagation()
                    editingSceneName = s.name
                    renderScenes()
                })

                const del = document.createElement('button')
                del.className = 'sr-delete'
                del.textContent = '✕'
                setTooltip(del, 'delete')
                del.addEventListener('click', async (e) => {
                    e.stopPropagation()
                    if (editingSceneName === s.name) editingSceneName = null
                    if (await confirmAction({ title: 'Delete scene', message: `Delete scene "${s.name}"?` })) {
                        scenes.delete(s.name)
                    }
                })

                const nameEl = row.querySelector('.sr-name')
                if (nameEl) {
                    nameEl.addEventListener('click', (e) => {
                        // Prevent click on the scene name from triggering row click (recallScene)
                        e.stopPropagation()
                    })
                    nameEl.addEventListener('dblclick', (e) => {
                        e.stopPropagation()
                        editingSceneName = s.name
                        renderScenes()
                    })
                }

                actions.appendChild(load)
                actions.appendChild(ren)
                actions.appendChild(del)
                row.appendChild(actions)
                row.addEventListener('click', () => recallScene(s))
            }
            scenesList.appendChild(row)
        })
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[c]))
    }

    // Resolves to the problems that kept parts of the scene from restoring.
    async function recallScene(scene) {
        toast(`recall: ${scene.name}`)
        const errors = await Scenes.apply(scene, applyAccessors())
        if (errors.length) toast(`recall had errors: ${errors[0].slice(0, 60)}`, 4000)
        return errors
    }

    // Rename a scene like the rename control: same checks, same toast.
    function renameScene(oldName, newName) {
        const res = scenes.rename(oldName, newName)
        if (res.ok && !res.unchanged) toast(`renamed: ${res.name}`)
        return res
    }

    // Delete a scene by name. The delete button asks for confirmation first.
    function deleteScene(name) {
        if (editingSceneName === name) editingSceneName = null
        return scenes.delete(name)
    }

    // state.curve is initialized in the state literal above and kept in
    // sync by the dropdown handler, scene snapshots, and loadCurvePrefs.

    // Expose scene plumbing to the test hook so specs can drive
    // save / recall without scraping the UI.
    if (window.__visualize) {
        window.__visualize.scenes = scenes
        window.__visualize.takeSnapshot = () => Scenes.snapshot(snapshotAccessors())
        window.__visualize.applySnapshot = (snap) => Scenes.apply(snap, applyAccessors())
        window.__visualize.renameScene = (oldName, newName) => scenes.rename(oldName, newName)
        window.__visualize.openSettings = openSettings
        window.__visualize.closeSettings = closeSettings
        window.__visualize.openScenesDrawer = openScenesDrawer
        window.__visualize.closeScenesDrawer = closeScenesDrawer
        window.__visualize.toggleFullscreen = toggleFullscreen
    }

    scenes.onChange(() => renderScenes())
    renderScenes()

    // ── Working set: persist the live state for reload/crash recovery ────
    // The whole live set is already snapshot-able (Scenes.snapshot) and
    // restorable (Scenes.apply) — the scenes feature just never wires it
    // to anything automatic. Poll a fingerprint of the live snapshot and
    // save it (debounced) whenever it drifts. Polling rather than hooking
    // every mutation point keeps DSL edits, MIDI moves, auto-VJ swaps and
    // any future mutation covered without new plumbing.
    const WORKING_SET_POLL_MS = 1000
    const WORKING_SET_SAVE_DEBOUNCE_MS = 1500

    /** Live snapshot + a fingerprint that ignores snapshot().createdAt. */
    function captureWorkingSet() {
        try {
            const { createdAt, ...snapshot } = Scenes.snapshot(snapshotAccessors())
            // createdAt changes on every call — the fingerprint must not.
            return { snapshot, fingerprint: JSON.stringify(snapshot) }
        } catch {
            return null
        }
    }

    let workingSetFingerprint = null
    let workingSetDirtySince = 0
    // Image ids are sha256 digests of their bytes, so an unchanged id set
    // means the stored files are already current — skip re-writing them
    // on every debounced save of a fast-drifting set.
    let workingSetStoredImageIds = null
    // Saves run one after another so a slow image store never lets an
    // older snapshot finish last and overwrite a newer one.
    let workingSetSaves = Promise.resolve()

    function persistWorkingSet(snapshot) {
        workingSetSaves = workingSetSaves.then(async () => {
            let files = []
            try {
                // Images first, as files: a restored set must never name
                // an image that is not stored (same rule as scene saves).
                await sceneImagesMigrated()
                const images = Scenes.imageFiles(snapshot, state.decks)
                const inline = await Scenes.fileInlineImages(snapshot, async dsl => fileInlineImages(dsl, await import(PORTABLE_IMAGES_URL)))
                files = [...images, ...inline]
            } catch (err) {
                console.warn('[working set] could not store deck images', err)
                return
            }
            const imageIds = files.map(file => file.id).sort().join(',')
            if (imageIds !== workingSetStoredImageIds) {
                try {
                    await storeSceneImages(files)
                    workingSetStoredImageIds = imageIds
                } catch (err) {
                    console.warn('[working set] could not store deck images', err)
                    return
                }
            }
            if (!saveWorkingSet(snapshot)) {
                console.warn('[working set] persist failed — storage full or unavailable')
            }
        }).catch(err => console.warn('[working set] save failed', err))
    }

    setInterval(() => {
        const capture = captureWorkingSet()
        if (!capture) return
        // Neither deck has a program yet: the pre-start state is not a
        // set worth persisting, so treat it as the baseline instead.
        const empty = !capture.snapshot.decks?.A?.dsl && !capture.snapshot.decks?.B?.dsl
        if (empty || capture.fingerprint !== workingSetFingerprint) {
            workingSetFingerprint = capture.fingerprint
            if (empty) { workingSetDirtySince = 0; return }
            if (!workingSetDirtySince) workingSetDirtySince = Date.now()
        }
        if (workingSetDirtySince && Date.now() - workingSetDirtySince >= WORKING_SET_SAVE_DEBOUNCE_MS) {
            workingSetDirtySince = 0
            persistWorkingSet(capture.snapshot)
        }
    }, WORKING_SET_POLL_MS)

    function openScenesDrawer() {
        if (typeof closeSettings === 'function') closeSettings()
        scenesDrawer.setAttribute('aria-hidden', 'false')
    }

    function closeScenesDrawer({ restoreFocus = false } = {}) {
        const wasOpen = scenesDrawer.getAttribute('aria-hidden') === 'false'
        const hadFocus = restoreFocus || scenesDrawer.contains(document.activeElement)
        editingSceneName = null
        scenesDrawer.setAttribute('aria-hidden', 'true')
        renderScenes()
        if (wasOpen && hadFocus) {
            $('scenes-open')?.focus?.()
        }
    }

    function toggleScenesDrawer() {
        if (isDrawerOpen(scenesDrawer)) {
            closeScenesDrawer({ restoreFocus: true })
        } else {
            openScenesDrawer()
        }
    }

    $('scenes-open').addEventListener('click', () => {
        toggleScenesDrawer()
    })
    $('scenes-close').addEventListener('click', () => {
        closeScenesDrawer({ restoreFocus: true })
    })
    // Saves run one after another, in click order, so an earlier click
    // never finishes last and overwrites a later one.
    let sceneSaves = Promise.resolve()
    // Save the live state as scene `name`. Resolves to { ok: true, name } or
    // { ok: false, error, message } after the toast that tells the user.
    function saveScene(name) {
        let snap
        let images
        try {
            snap = Scenes.snapshot(snapshotAccessors())
            images = Scenes.imageFiles(snap, state.decks)
        } catch (error) {
            toast(`Could not save scene: ${error.message}`, 5000)
            return Promise.resolve({ ok: false, error: 'capture', message: error.message })
        }
        sceneSaves = sceneSaves.then(async () => {
            if (scenes.scenes.length >= MAX_SCENES && !scenes.byName(name.trim().slice(0, 40))) {
                toast('scene list is full — delete or rename a scene first', 5000)
                return { ok: false, error: 'full', message: 'the scene list is full' }
            }
            // On a full profile there is room only once older scenes' images
            // have moved out of localStorage, which starts at page load.
            await sceneImagesMigrated()
            try {
                // A program's inline (text) images are stored as files too.
                const inline = await Scenes.fileInlineImages(snap, async dsl => fileInlineImages(dsl, await import(PORTABLE_IMAGES_URL)))
                // Images first, as files: a saved scene must never name an
                // image that is not stored.
                await storeSceneImages([...images, ...inline])
            } catch (error) {
                toast(`Could not save scene: ${error.message}`, 5000)
                return { ok: false, error: 'images', message: error.message }
            }
            if (!scenes.save(name, snap)) {
                toast('Could not save scene: browser storage is full or unavailable', 5000)
                return { ok: false, error: 'storage', message: 'browser storage is full or unavailable' }
            }
            // Keep a name typed for the next save while this one ran.
            if (sceneNameInput.value === name) sceneNameInput.value = ''
            toast(`saved: ${name.trim()}`)
            return { ok: true, name: name.trim().slice(0, 40) }
        }).catch(error => {
            console.error('[Scenes] save failed', error)
            return { ok: false, error: 'internal', message: error?.message || String(error) }
        })
        return sceneSaves
    }
    $('scene-save').addEventListener('click', () => {
        const name = sceneNameInput.value
        if (!name.trim()) {
            toast('name your scene first')
            sceneNameInput.focus()
            return
        }
        saveScene(name)
    })
    sceneNameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            $('scene-save').click()
        } else if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            sceneNameInput.blur()
            closeScenesDrawer({ restoreFocus: true })
        }
    })

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    // Handfish closes an open select on Escape without preventing the key.
    // Mark it handled before the select closes so the drawer stays open.
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && e.target?.closest?.('select-dropdown.dropdown-open')) {
            e.preventDefault()
        }
    }, true)
    document.addEventListener('keydown', (e) => {
        if (e.defaultPrevented) return
        // ignore when typing in text inputs or code editors
        const tag = e.target?.tagName
        const isTextInput = tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable ||
            (tag === 'INPUT' && !['range', 'button', 'submit', 'checkbox', 'radio', 'file'].includes((e.target?.type || 'text').toLowerCase()))
        const key = e.key.toLowerCase()
        if (isTextInput && key !== 'escape') return

        // Shift+S toggles scenes drawer; Shift+1..9 recalls scene.
        // Check e.code (layout-independent) for digits because Shift+1
        // on a US keyboard produces e.key = '!', not '1'.
        const digitMatch = e.shiftKey && /^Digit[1-9]$/.test(e.code)
        if (e.shiftKey && (key === 's' || digitMatch)) {
            e.preventDefault()
            if (key === 's') {
                toggleScenesDrawer()
                return
            }
            const idx = parseInt(e.code.replace('Digit', ''), 10) - 1
            const s = scenes.byIndex(idx)
            if (s) recallScene(s)
            else toast(`no scene at slot ${idx + 1}`)
            return
        }

        switch (key) {
            case ' ':
                e.preventDefault()
                $('automix-toggle').click()
                break
            case 't':
                doTap(); break
            case 'f':
                toggleFullscreen(); break
            case 's':
                if (isDrawerOpen(drawer)) closeSettings({ restoreFocus: true }); else openSettings()
                break
            case 'r':
                recorder.toggle(); break
            case 'z':
                $('cut-a').click(); break
            case 'x':
                $('auto-fade').click(); break
            case 'c':
                $('cut-b').click(); break
            case 'q': {
                const p = library.randomExcept(state.decks.A.currentName)
                loadProgram('A', p)
                break
            }
            case 'w': {
                const p = library.randomExcept(state.decks.B.currentName)
                loadProgram('B', p)
                break
            }
            case 'home': {
                if (e.metaKey || e.altKey || e.ctrlKey) return
                if (e.target?.tagName === 'INPUT' && e.target.type === 'range' && e.target !== xfaderEl) {
                    return
                }
                e.preventDefault()
                $('cut-a').click()
                break
            }
            case 'end': {
                if (e.metaKey || e.altKey || e.ctrlKey) return
                if (e.target?.tagName === 'INPUT' && e.target.type === 'range' && e.target !== xfaderEl) {
                    return
                }
                e.preventDefault()
                $('cut-b').click()
                break
            }
            case 'arrowleft':
            case 'arrowright': {
                if (e.metaKey) return
                if (e.target?.tagName === 'INPUT' && e.target.type === 'range' && e.target !== xfaderEl) {
                    return
                }
                if (e.target === xfaderEl && (e.altKey || e.ctrlKey)) {
                    e.preventDefault()
                    return
                }
                if (e.altKey || e.ctrlKey) return
                e.preventDefault()
                cancelXfadeAnimation()
                const { value } = xfadeNudgeTracker.nudge(state.crossfade, key === 'arrowleft' ? 'left' : 'right', {
                    shiftKey: e.shiftKey,
                    repeat: Boolean(e.repeat)
                })
                state.crossfade = value
                compositor.setCrossfade(state.crossfade)
                xfaderEl.value = String(state.crossfade)
                updateLiveIndicator()
                autoMix.noteUserOverride()
                break
            }
            case 'arrowdown':
            case 'arrowup': {
                if (e.target === xfaderEl) {
                    if (e.metaKey) return
                    e.preventDefault()
                    if (e.altKey || e.ctrlKey) return
                    cancelXfadeAnimation()
                    const { value } = xfadeNudgeTracker.nudge(state.crossfade, key === 'arrowdown' ? 'left' : 'right', {
                        shiftKey: e.shiftKey,
                        repeat: Boolean(e.repeat)
                    })
                    state.crossfade = value
                    compositor.setCrossfade(state.crossfade)
                    xfaderEl.value = String(state.crossfade)
                    updateLiveIndicator()
                    autoMix.noteUserOverride()
                }
                break
            }
            case '1': toggleFx('strobe'); break
            case '2': toggleFx('invert'); break
            case '3': toggleFx('bw'); break
            case '4': toggleFx('zoom'); break
            case '5': toggleFx('freeze'); break
            case '6': toggleFx('flash'); break
            case 'e': {
                const deckId = e.shiftKey ? 'B' : 'A'
                const btn = document.querySelector(`.deck-rebind-eq[data-deck="${deckId}"]`)
                btn?.click()
                break
            }
            case 'm': {
                const deckId = e.shiftKey ? 'B' : 'A'
                const btn = document.querySelector(`.deck-rebind-midi[data-deck="${deckId}"]`)
                btn?.click()
                break
            }
            case 'escape': {
                xfadeNudgeTracker.reset()
                const getOpenDialogs = () => document.querySelectorAll('dialog[open], [role="dialog"][aria-modal="true"]:not([aria-hidden="true"])')
                const action = handleEscapeKey({
                    dialog: () => getOpenDialogs().length > 0,
                    closeDialog: () => {
                        const openDialogs = getOpenDialogs()
                        const openDialog = openDialogs[openDialogs.length - 1]
                        if (openDialog && typeof openDialog.close === 'function') {
                            openDialog.close()
                        } else if (openDialog) {
                            openDialog.setAttribute('aria-hidden', 'true')
                        }
                    },
                    settingsDrawer: drawer,
                    closeSettings: () => closeSettings({ restoreFocus: true }),
                    scenesDrawer,
                    closeScenesDrawer: () => closeScenesDrawer({ restoreFocus: true }),
                    isFullscreen: !!document.fullscreenElement,
                    exitFullscreen: () => document.exitFullscreen?.().catch?.(() => {}),
                    event: e
                })
                if (action && isTextInput) {
                    e.target?.blur?.()
                } else if (!action && document.activeElement && document.activeElement !== document.body) {
                    document.activeElement.blur?.()
                }
                break
            }
        }
    })

    document.addEventListener('keyup', (e) => {
        const key = e.key.toLowerCase()
        if (key === 'arrowleft' || key === 'arrowright' || key === 'arrowup' || key === 'arrowdown') {
            xfadeNudgeTracker.reset()
        }
    })
    window.addEventListener('blur', () => xfadeNudgeTracker.reset())
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) xfadeNudgeTracker.reset()
    })

    // Run `change` and then put back what it wrote to the stored settings
    // under `keys`: a change from a session is live only.
    function withoutStoring(keys, change) {
        const saved = keys.map(key => {
            try { return [key, localStorage.getItem(key)] } catch { return [key, undefined] }
        })
        try {
            return change()
        } finally {
            for (const [key, value] of saved) {
                if (value === undefined) continue
                try {
                    if (value === null) localStorage.removeItem(key)
                    else localStorage.setItem(key, value)
                } catch { /* storage unavailable */ }
            }
        }
    }

    // Agent API (js/agent/): window.VisualizeAgent, WebMCP tools and the
    // Seance relay. Each function below runs the code behind a control, so an
    // agent's change updates the same labels, editors and online documents as
    // a person's. A change from a session (`persist: false`) does not
    // overwrite the person's stored settings.
    bootstrapAgent({
        state,
        decks: state.decks,
        library,
        scenes,
        mixer,
        mixerStartup,
        mixerControls: () => mixerControlsPanel,
        compositor,
        audio,
        midi,
        scheduler,
        autoMix,
        autoXfade,
        recorder,
        userEffects,
        mainCanvas: $('main-canvas'),
        online: () => online,
        sessionText: (deckId) => online?.sessionText?.(deckId) ?? null,
        hasLiveMedia: (deckId) => deckMedia[deckId].hasLiveMedia,
        liveMedia,
        imageTools: () => import(PORTABLE_IMAGES_URL),
        programText: collaborativeDeckText,
        loadProgram,
        captureDeckProgram,
        restoreDeckProgram,
        setProgramIncluded: (title, included) => {
            library.setIncluded(title, included)
            for (const card of document.querySelectorAll('.program-card')) {
                if (card.dataset.title !== title) continue
                const toggle = card.querySelector('.pc-include')
                if (!toggle) continue
                toggle.checked = library.isIncluded(title)
                card.dataset.excluded = toggle.checked ? '0' : '1'
            }
        },
        setDeckSpeed,
        setDeckDensity,
        setRebindOptions,
        rebindDeck,
        moveCrossfader,
        autoFade,
        setCrossfadeCurve: (curve, options) => {
            setCrossfadeCurve(curve, options)
            $('automix-curve').value = state.curve
        },
        setFadeSeconds: (seconds) => {
            state.fadeDurSec = seconds
            autoMix.setFadeDurationSec(seconds)
            if (fadeDurEl) fadeDurEl.value = seconds
        },
        selectMixerEffect,
        setMixerParam,
        toggleFx,
        setAutoVj,
        setAutoVjBars: (bars) => {
            autoMix.setBarsPerScene(bars)
            $('automix-bars').value = String(autoMix.barsPerScene)
        },
        setAutoMixEnabled: setAutoXfadeEnabled,
        setAutoMixSource: (key, options) => {
            setAutoXfadeSource(key, options)
            syncAutoXfadeSourceUi()
        },
        setBpm: (bpm) => { tempoBar.bpm = bpm },
        // The tempo bar stores its divider itself.
        setDivider: (divider, { persist = true } = {}) => {
            if (persist) tempoBar.divider = divider
            else withoutStoring([tempoBar.getAttribute('storage-key')].filter(Boolean), () => { tempoBar.divider = divider })
        },
        tapTempo: doTap,
        resetTempoPhase: () => {
            if (phaseResetBtn) phaseResetBtn.click()
            else {
                tempoBar.resetPhase()
                syncDecksToScheduler()
            }
        },
        setFollowMidiClock,
        setMainResolution: (width, height, options) => {
            setMainResolution(width, height, options)
            $('main-resolution').value = `${width}x${height}`
        },
        setPreferWebGPU,
        saveScene,
        recallScene,
        renameScene,
        deleteScene,
        setAudioInput,
        setMidiInput: async (on) => {
            if (midi.enabled === on) return
            const now = await midi.toggle()
            $('midi-enable').textContent = now ? 'disable MIDI' : 'enable MIDI'
        },
        setRecording: (on) => {
            if (Recorder.isSupported() && recorder.isRecording !== on) recorder.toggle()
            return recorder.isRecording
        },
    })

    // Initial load: restore the last saved working set when one exists, so
    // a reload (or crash) resumes the operator's live set instead of a
    // fresh random pair; otherwise pre-fill A/B with two random programs.
    // Serialize the deck loads either way (not Promise.all) — the shader
    // bundle's loadEffects() shares manifest state and parallel first-time
    // loads sometimes race into ERR_COMPILATION_FAILED.
    if (bootWorkingSet) {
        const errors = await Scenes.apply(bootWorkingSet, applyAccessors())
        if (errors.length) {
            // Scenes.apply applies as much as it can and reports the rest.
            console.warn('[working set] restore errors', errors)
            toast('some programs did not restore — pick from the library', 4000)
        } else {
            toast('restored your last set')
        }
    } else {
        const startA = library.random()
        const startB = library.randomExcept(startA?.title)
        await loadProgram('A', startA)
        await loadProgram('B', startB)
    }
    updateLiveIndicator()
    setStatusPill('midi-status', 'midi off', 'off')

    if (onlineCollaborationEnabled) {
        try {
            online = await createVisualizeOnlineCollaboration({
                decks: state.decks,
                editorForDeck: (deckId) => document.querySelector(`.deck[data-deck="${deckId}"] code-editor`),
                getDeckText: (deckId) => collaborativeDeckText(deckId),
                applyRemoteText: applyOnlineDsl,
                validatePublication: deckId => deckMedia[deckId].hasLiveMedia
                    ? { ok: false, reason: 'Only images can be shared; camera and video sources remain local' } : true,
                prepareImages: async (deckId, dsl) => {
                    if (deckMedia[deckId].hasLiveMedia) throw new Error('Only images can be shared; camera and video sources remain local')
                    if (!/\burl\b/.test(dsl)) return { dsl, images: [] }
                    const tools = await import(PORTABLE_IMAGES_URL)
                    const deck = state.decks[deckId]
                    // files: every image comes back holding its bytes as a Blob.
                    const prepared = await tools.prepareImagesForShare(dsl, tools.getReferencedImages(dsl, deck.images), { files: true })
                    for (const image of prepared.images) if (!deck.images.some(asset => asset.id === image.id)) deck.images.push(image)
                    return prepared
                },
                imageBlob: async image => (await import(PORTABLE_IMAGES_URL)).imageToBlob(image),
                // Agent requests in the session reach this tab through the
                // SDK's own socket (js/agent/relay.js).
                createAgentRelay: ({ BaseSocket, uploadImage, onAgent }) =>
                    createSeanceAgentRelay({ appVersion: APP_VERSION, BaseSocket, uploadImage, onAgent }),
                agentDialog: $('agent-connect-dialog'),
                onStatusUi: () => {
                    refreshConnectAgentButton()
                    refreshGoOnlineButton()
                },
                agentPrompt: sessionUrl => handfish.agentConnectPrompt?.({
                    app: 'Visualize',
                    contractUrl: 'https://visualize.noisedeck.app/llms-full.txt',
                    sessionUrl,
                }) || '',
                dialog: $('seance-dialog'),
                toast,
                location: window.location,
                history: window.history,
                clipboard: navigator.clipboard,
            })
            window.__visualize.online = online
            for (const deck of Object.values(state.decks)) {
                deck.resolveImage = async id => {
                    const blob = await online.getImage(id)
                    const tools = await import(PORTABLE_IMAGES_URL)
                    const image = await tools.prepareImageFile(blob)
                    if (!deck.images.some(asset => asset.id === image.id)) deck.images.push(image)
                    return blob
                }
            }
        } catch (err) {
            console.warn('[seance] SDK unavailable', err?.message || err)
            toast('online collaboration unavailable', 4200)
            window.__visualize.online = disabledOnlineCollaboration()
        }
    } else {
        window.__visualize.online = disabledOnlineCollaboration()
    }

    // App is now fully running (decks rendering, compositor compositing).
    // When the boot overlay shows, wait for the user to click START SET
    // (or, on the share-loader path, A Deck / B Deck); otherwise the
    // gesture has already resolved.
    const gesture = await window.__visualizeBootGesture

    // Share-loader path: gesture payload tells us which deck the user
    // wants to drop the incoming composition onto. The fetch was kicked
    // off by the inline boot script and prepared during boot, so the
    // composition is usually already in hand — just swap the random
    // start program for the shared one on the chosen deck.
    if (gesture?.deckId) {
        const composition = await sharePromise
        if (composition?.dsl) {
            // If the composition shipped portable effects, install them
            // BEFORE compiling the DSL — the compiler would otherwise
            // bail with "unknown function user.foo" mid-load. Each
            // install also persists to IndexedDB so a future reload of
            // the same composition (or any other DSL that references
            // these effects) compiles cleanly without re-fetching.
            const bundled = Array.isArray(composition.effects) ? composition.effects : []
            if (bundled.length > 0) {
                for (const payload of bundled) {
                    try {
                        await userEffects.uploadFromPayload(payload, state.decks.A.inner)
                    } catch (err) {
                        console.error('[share-loader] effect install failed:', payload?.name, err)
                    }
                }
                // Wait for the library to absorb the newly-registered
                // effects so the "user" section reflects them before
                // we render the toast.
                await library.reloadDefaults(state.decks.A.inner)
                library.render()
            }

            await loadProgram(gesture.deckId, {
                title: composition.title || `code ${composition.code || ''}`,
                tagline: composition.description || 'shared from sharing.noisedeck.app',
                dsl: composition.dsl,
                images: composition.images || [],
            })
            updateLiveIndicator()
            const bundledNote = bundled.length > 0
                ? ` (+${bundled.length} custom effect${bundled.length === 1 ? '' : 's'} installed)`
                : ''
            toast(`loaded "${composition.title || 'shared program'}" into deck ${gesture.deckId}${bundledNote}`)
        }
        // Strip ?code= so a reload doesn't re-prompt with the same
        // share dialog — the operator already made their choice.
        clearCodeFromUrl()
    }

    markAgentReady()

    // The decks are up and the app is usable, so say so BEFORE joining a
    // session. The toast is a single slot: announcing readiness after the join
    // would overwrite the join's own outcome, and an expired or refused
    // invitation would vanish behind a cheerful "ready" the user cannot act on.
    toast('ready: open settings to enable audio/MIDI')

    // `?seance=` joins after the boot choice. If a legacy `?code=` share
    // loader is also present, the user's deck choice and load complete first;
    // joining a Seance session then adopts the server documents as the single
    // source of truth, matching the SDK contract.
    if (onlineCollaborationEnabled) await online?.joinFromUrlIfPresent?.()

    // Live decks are up and stable; defer library thumbnails to an idle
    // window so the offscreen renderer doesn't compete for GPU during
    // the user's first few seconds of interaction. Falls back to a
    // short timeout on browsers without requestIdleCallback.
    //
    // Skipped under automation (Playwright): the smoke + audio-midi
    // specs run a tight script of interactions and GPU contention from
    // the thumbnail-render queue pushes them past their 60s budget; the
    // tests don't exercise library thumbnails so opting out is correct.
    if (!navigator.webdriver) {
        const enableThumbs = () => library.enableThumbnails()
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(enableThumbs, { timeout: 4000 })
        } else {
            setTimeout(enableThumbs, 2500)
        }
    }
}

/** Register each Visualize control as a MIDI-learnable target. */
/**
 * Wire the settings drawer's "user effects" section: file-picker
 * import + list-with-per-row-delete. Re-renders the list on every
 * change (whether triggered here, by the share-loader path, or by
 * another tab of the same app via IndexedDB).
 *
 * The manager is also re-bound to the renderer on import so a
 * freshly uploaded effect is callable from DSL immediately, without a
 * reload.
 */
function setupUserEffectsPanel(userEffects, renderer) {
    const importBtn = $('user-effect-import')
    const fileInput = $('user-effect-file')
    const statusEl = $('user-effect-status')
    const listEl = $('user-effect-list')
    if (!importBtn || !fileInput || !listEl) return

    listEl.setAttribute('role', 'list')
    if (!listEl.getAttribute('aria-label')) {
        listEl.setAttribute('aria-label', 'Installed user effects')
    }

    const setStatus = (msg, kind = 'info') => {
        if (!statusEl) return
        statusEl.textContent = msg
        statusEl.dataset.kind = kind
    }

    importBtn.setAttribute('aria-label', 'Import custom effect (.zip)')
    setTooltip(importBtn, 'Import custom effect (.zip)')
    importBtn.addEventListener('click', () => fileInput.click())

    fileInput.addEventListener('change', async () => {
        const file = fileInput.files?.[0]
        fileInput.value = ''   // allow re-importing the same file
        if (!file) return
        importBtn.disabled = true
        setStatus(`installing ${file.name}…`, 'busy')
        try {
            const { name } = await userEffects.uploadFromZip(file, renderer)
            setStatus(`installed user/${name}`, 'ok')
        } catch (err) {
            const isQuota = isQuotaExceededError(err)
            let msg = err?.message || String(err)
            if (isQuota) {
                msg = `storage quota exceeded — delete unused user effects or free disk space to import "${file.name}"`
            }
            setStatus(`import failed: ${msg}`, 'error')
            console.error('[userEffects] upload error:', err)
        } finally {
            importBtn.disabled = false
        }
    })

    const renderList = async () => {
        let installed
        try {
            installed = await userEffects.listInstalled()
        } catch (err) {
            console.error('[userEffects] listInstalled failed:', err)
            listEl.innerHTML = ''
            const errorRow = document.createElement('p')
            errorRow.className = 'settings-hint user-effect-empty'
            errorRow.dataset.kind = 'error'
            errorRow.setAttribute('role', 'listitem')
            errorRow.textContent = 'could not load user effects (storage unavailable)'
            listEl.appendChild(errorRow)
            return
        }
        listEl.innerHTML = ''
        if (installed.length === 0) {
            const empty = document.createElement('p')
            empty.className = 'settings-hint user-effect-empty'
            empty.setAttribute('role', 'listitem')
            empty.textContent = 'no user effects installed yet'
            listEl.appendChild(empty)
            return
        }
        for (const eff of installed) {
            const row = document.createElement('div')
            row.className = 'user-effect-row'
            row.dataset.id = eff.id
            row.setAttribute('role', 'listitem')

            const label = document.createElement('span')
            label.className = 'user-effect-name'
            label.textContent = eff.id
            row.appendChild(label)

            const stamp = document.createElement('span')
            stamp.className = 'user-effect-date'
            const d = new Date(eff.uploadedAt)
            stamp.textContent = d.toLocaleDateString()
            row.appendChild(stamp)

            const del = document.createElement('button')
            del.className = 'ghost-button user-effect-delete'
            del.textContent = 'delete'
            del.setAttribute('aria-label', `Delete custom effect ${eff.id}`)
            setTooltip(del, `Delete ${eff.id}`)
            del.addEventListener('click', async () => {
                if (!await confirmAction({
                    title: 'Delete custom effect',
                    message: `Delete ${eff.id}? Programs that reference it will fail to compile until reinstall.`
                })) return
                try {
                    await userEffects.deleteEffect(eff.id)
                    setStatus(`deleted ${eff.id} — reload to fully purge from this session`, 'ok')
                } catch (err) {
                    setStatus(`delete failed: ${err?.message || err}`, 'error')
                }
            })
            row.appendChild(del)
            listEl.appendChild(row)
        }
    }

    userEffects.onChange(renderList)
    renderList().catch(err => console.error('[userEffects] initial list:', err))
}

function registerMidiControls(midi, controls) {
    midi.registerControl('crossfader', { label: 'crossfader', kind: 'continuous', handler: controls.crossfader, getValue: controls.crossfaderValue })
    midi.registerControl('speedA',     { label: 'speed A',    kind: 'continuous', handler: controls.speedA, getValue: controls.speedAValue })
    midi.registerControl('speedB',     { label: 'speed B',    kind: 'continuous', handler: controls.speedB, getValue: controls.speedBValue })
    midi.registerControl('fxStrobe',   { label: 'fx · strobe', kind: 'latch', handler: () => controls.fxToggle('strobe') })
    midi.registerControl('fxInvert',   { label: 'fx · invert', kind: 'latch', handler: () => controls.fxToggle('invert') })
    midi.registerControl('fxBW',       { label: 'fx · b&w',    kind: 'latch', handler: () => controls.fxToggle('bw') })
    midi.registerControl('fxZoom',     { label: 'fx · zoom',   kind: 'latch', handler: () => controls.fxToggle('zoom') })
    midi.registerControl('fxFreeze',   { label: 'fx · freeze', kind: 'latch', handler: () => controls.fxToggle('freeze') })
    midi.registerControl('fxFlash',    { label: 'fx · flash',  kind: 'momentary', handler: () => controls.fxFlash() })
}

function renderLearnRows(rows, midi) {
    const container = $('midi-learn-rows')
    if (!container) return
    container.setAttribute('role', 'list')
    if (!container.getAttribute('aria-label')) {
        container.setAttribute('aria-label', 'MIDI learn assignments')
    }
    const activeAriaLabel = (container.contains(document.activeElement))
        ? document.activeElement.getAttribute?.('aria-label')
        : null
    container.innerHTML = ''
    renderLearnRows._bars = new Map()   // controlId -> { fill, row }
    renderLearnRows._editing = renderLearnRows._editing || new Set()

    // Conflict summary banner
    const conflictContainer = $('midi-learn-conflicts')
    if (conflictContainer) {
        const conflictRows = rows.filter(r => r.conflict)
        if (conflictRows.length > 0) {
            const uniqueKeys = new Set(conflictRows.map(r => r.conflict.key))
            const count = conflictRows.length
            const bindingsWord = uniqueKeys.size === 1 ? 'binding' : 'bindings'
            conflictContainer.textContent = `⚠ ${count} assignments conflict on CC/channel across ${uniqueKeys.size} shared ${bindingsWord}`
            conflictContainer.setAttribute('data-count', String(count))
        } else {
            conflictContainer.textContent = ''
            conflictContainer.removeAttribute('data-count')
        }
    }

    for (const row of rows) {
        const div = document.createElement('div')
        div.className = 'midi-learn-row'
        div.setAttribute('role', 'listitem')
        if (row.learning) div.classList.add('learning')
        if (row.conflict) div.classList.add('conflict')
        if (renderLearnRows._editing.has(row.controlId)) div.classList.add('editing')
        if (row.cc == null && row.note == null) renderLearnRows._editing.delete(row.controlId)

        // Binding text
        let bindingText
        if (row.capturing) {
            bindingText = `CC ${row.cc} · ch ${row.ch + 1} — wiggle through range…`
        } else if (row.kind === 'note' && row.note != null) {
            bindingText = `note ${row.note} · ch ${row.ch + 1}`
        } else if (row.kind === 'cc' && row.cc != null) {
            const rangeText = (row.min != null && row.max != null && (row.min !== 0 || row.max !== 127))
                ? ` (${row.min}-${row.max})` : ''
            bindingText = `CC ${row.cc} · ch ${row.ch + 1}${rangeText}${row.invert ? ' ⇄' : ''}`
        } else {
            bindingText = row.learning ? 'move a knob or pad…' : 'unassigned'
        }

        const target = document.createElement('span')
        target.className = 'ml-target'
        target.textContent = row.label

        const binding = document.createElement('span')
        binding.className = 'ml-cc'
        binding.textContent = bindingText
        if (row.cc == null && row.note == null) binding.classList.add('unassigned')

        // Live value bar
        const barCell = document.createElement('span')
        barCell.className = 'ml-bar-cell'
        const bar = document.createElement('span')
        bar.className = 'ml-bar'
        const fill = document.createElement('span')
        fill.className = 'ml-bar-fill'
        const dir = document.createElement('span')
        dir.className = 'ml-bar-dir'
        bar.appendChild(fill)
        barCell.appendChild(bar)
        barCell.appendChild(dir)
        renderLearnRows._bars.set(row.controlId, { fill, dir, row: div, prevPickup: false })

        // Conflict badge
        const badge = document.createElement('span')
        badge.className = 'ml-conflict'
        if (row.conflict) {
            badge.textContent = '⚠'
            badge.setAttribute('role', 'img')
            const othersText = row.conflict.otherLabels?.length
                ? row.conflict.otherLabels.join(', ')
                : row.conflict.others.join(', ')
            const chNum = (row.conflict.ch != null ? row.conflict.ch : (row.ch ?? 0)) + 1
            const kindName = (row.conflict.kind || row.kind || 'cc').toUpperCase()
            const numVal = row.conflict.num ?? (row.kind === 'note' ? row.note : row.cc)
            const desc = `Conflict: shares ${kindName} ${numVal} · ch ${chNum} with ${othersText}`
            badge.setAttribute('aria-label', desc)
            setTooltip(badge, desc)
            div.setAttribute('aria-invalid', 'true')
        }

        // Actions
        const actions = document.createElement('span')
        actions.className = 'ml-actions'
        if (row.learning) {
            const cancel = document.createElement('button')
            cancel.className = 'ml-btn-cancel'
            cancel.textContent = '✕'
            cancel.setAttribute('aria-label', `Cancel learn ${row.label}`)
            setTooltip(cancel, 'cancel learn')
            cancel.addEventListener('click', () => midi.cancelLearn())
            actions.appendChild(cancel)
        } else {
            const learn = document.createElement('button')
            learn.className = 'ml-btn-learn'
            const isAssigned = row.cc != null || row.note != null
            learn.textContent = isAssigned ? '↻' : '◉'
            learn.setAttribute('aria-label', isAssigned ? `Relearn MIDI binding for ${row.label}` : `Learn MIDI binding for ${row.label}`)
            setTooltip(learn, isAssigned ? 'relearn' : 'learn')
            learn.addEventListener('click', () => midi.startLearn(row.controlId))
            actions.appendChild(learn)
            if (isAssigned) {
                // Edit (channel / CC / note / range / invert)
                const edit = document.createElement('button')
                edit.className = 'ml-btn-edit'
                edit.textContent = '⋯'
                const editDesc = row.kind === 'cc' ? `Edit channel, CC range and invert for ${row.label}` : `Edit channel and note for ${row.label}`
                edit.setAttribute('aria-label', editDesc)
                setTooltip(edit, row.kind === 'cc' ? 'edit channel / cc / range' : 'edit channel / note')
                edit.addEventListener('click', () => {
                    if (renderLearnRows._editing.has(row.controlId)) {
                        renderLearnRows._editing.delete(row.controlId)
                        div.classList.remove('editing')
                    } else {
                        renderLearnRows._editing.add(row.controlId)
                        div.classList.add('editing')
                    }
                })
                actions.appendChild(edit)

                const clear = document.createElement('button')
                clear.className = 'ml-btn-unlearn'
                clear.textContent = '✕'
                clear.setAttribute('aria-label', `Clear MIDI assignment for ${row.label}`)
                setTooltip(clear, 'clear')
                clear.addEventListener('click', () => {
                    renderLearnRows._editing.delete(row.controlId)
                    midi.clearAssignment(row.controlId)
                })
                actions.appendChild(clear)
            }
        }

        div.append(target, binding, barCell, badge, actions)

        // Edit panel (channel, cc/note, range + invert), hidden until .editing
        const isAssigned = row.cc != null || row.note != null
        if (isAssigned) {
            const panel = document.createElement('div')
            panel.className = 'ml-edit-panel'
            panel.setAttribute('role', 'group')
            panel.setAttribute('aria-label', `MIDI parameters for ${row.label}`)

            const mkNum = (label, val, min, max, on) => {
                const wrap = document.createElement('label')
                wrap.className = 'ml-edit-field'
                const span = document.createElement('span')
                span.textContent = label
                const input = document.createElement('input')
                input.type = 'number'
                input.min = String(min)
                input.max = String(max)
                input.value = String(val ?? min)
                input.setAttribute('aria-label', `${row.label} ${label}`)
                input.addEventListener('change', on)
                wrap.append(span, input)
                return { wrap, input }
            }

            // Channel (1..16 displayed, stored 0..15)
            const chVal = (row.ch != null ? row.ch : 0) + 1
            const chField = mkNum('ch', chVal, 1, 16, () => {
                const parsed = Number(chField.input.value)
                const newCh = Math.max(1, Math.min(16, Number.isFinite(parsed) ? parsed : 1)) - 1
                midi.setChannel(row.controlId, newCh)
            })
            if (row.conflict) chField.input.setAttribute('aria-invalid', 'true')
            panel.appendChild(chField.wrap)

            if (row.kind === 'cc' && row.cc != null) {
                // CC number (0..127)
                const ccVal = row.cc ?? 0
                const ccField = mkNum('cc', ccVal, 0, 127, () => {
                    const parsed = Number(ccField.input.value)
                    const newCc = Math.max(0, Math.min(127, Number.isFinite(parsed) ? parsed : 0))
                    midi.setCc(row.controlId, newCc)
                })
                if (row.conflict) ccField.input.setAttribute('aria-invalid', 'true')
                panel.appendChild(ccField.wrap)

                // Min and Max (0..127). setRange canonicalizes the stored
                // bounds (crossed pairs are swapped), so both closures and
                // inputs resync from the persisted assignment after every
                // edit — otherwise a subsequent edit would act on stale,
                // possibly re-crossed local values.
                let minVal = row.min ?? 0, maxVal = row.max ?? 127
                const resyncRange = () => {
                    const asg = midi.assignments[row.controlId]
                    if (!asg) return
                    minVal = asg.min
                    maxVal = asg.max
                    minF.input.value = String(minVal)
                    maxF.input.value = String(maxVal)
                }
                const minF = mkNum('min', minVal, 0, 127, () => {
                    const parsed = Number(minF.input.value)
                    minVal = Math.max(0, Math.min(127, Number.isFinite(parsed) ? parsed : 0))
                    midi.setRange(row.controlId, minVal, maxVal)
                    resyncRange()
                })
                const maxF = mkNum('max', maxVal, 0, 127, () => {
                    const parsed = Number(maxF.input.value)
                    maxVal = Math.max(0, Math.min(127, Number.isFinite(parsed) ? parsed : 127))
                    midi.setRange(row.controlId, minVal, maxVal)
                    resyncRange()
                })
                panel.appendChild(minF.wrap)
                panel.appendChild(maxF.wrap)

                // Invert checkbox
                const inv = document.createElement('label')
                inv.className = 'ml-edit-field'
                const invSpan = document.createElement('span')
                invSpan.textContent = 'invert'
                const invBox = document.createElement('input')
                invBox.type = 'checkbox'
                invBox.checked = !!row.invert
                invBox.setAttribute('aria-label', `${row.label} invert`)
                invBox.addEventListener('change', () => midi.setInvert(row.controlId, invBox.checked))
                inv.append(invSpan, invBox)
                panel.appendChild(inv)
            } else if (row.kind === 'note' && row.note != null) {
                // Note number (0..127)
                const noteVal = row.note ?? 0
                const noteField = mkNum('note', noteVal, 0, 127, () => {
                    const parsed = Number(noteField.input.value)
                    const newNote = Math.max(0, Math.min(127, Number.isFinite(parsed) ? parsed : 0))
                    midi.setNote(row.controlId, newNote)
                })
                if (row.conflict) noteField.input.setAttribute('aria-invalid', 'true')
                panel.appendChild(noteField.wrap)
            }

            div.appendChild(panel)
        }

        container.appendChild(div)
    }

    if (activeAriaLabel) {
        const target = container.querySelector(`[aria-label="${activeAriaLabel}"]`)
        if (target && typeof target.focus === 'function') {
            target.focus()
        }
    }
}

boot().catch((err) => {
    console.error('boot failed', err)
    toast('boot failed — see console')
}).finally(markAgentReady)
