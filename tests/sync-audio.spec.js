import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { routeHandfishLocal, routeEngineLocal } from './handfishLocal.js'
import { launchOptions } from '../playwright.config.js'
const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

const defaultDaemon = path.resolve(import.meta.dirname, '../../sync/build/sync_audio_test_server')
const daemonPath = process.env.SYNC_AUDIO_TEST_SERVER || defaultDaemon
// The engine AudioState module comes from the shared noisemaker checkout;
// restricted sandboxes (such as an automated macOS gate) may forbid reading it,
// so fall back to the sandbox-local snapshot carried next to the run.
const audioStateCandidates = [
    path.resolve(import.meta.dirname, '../../noisemaker/shaders/src/runtime/external-input.js'),
    path.resolve(import.meta.dirname, '../.playwright-browsers/noisemaker/external-input.js'),
]
const audioStateModule = audioStateCandidates.find(candidate => {
    try { fs.accessSync(candidate, fs.constants.R_OK); return true } catch { return false }
})
const fixtureDsl = 'search synth, render\nnoise(seed: 7).write(o0)\nrender(o0)'
let daemon, endpoint

test.describe.configure({ retries: 1 })

// Every test in this file talks to the loopback audio daemon from the served
// page, which Chromium 148's Local Network Access check may block. The bypass
// is scoped here — the config's global launch stays unchecked — so the rest
// of the suite still exercises the browser's real local-network behavior
// (the permission-denied coverage lives in sync-audio-permission.spec.js).
test.use({
    launchOptions: {
        ...launchOptions,
        args: [...launchOptions.args, '--disable-features=LocalNetworkAccessChecks'],
    },
})

test.beforeAll(async ({ baseURL }) => {
    test.skip(!daemonPath || !fs.existsSync(daemonPath), 'Set SYNC_AUDIO_TEST_SERVER to the native Sync audio fixture')
    // The fixture daemon allow-lists one page origin; derive it from the
    // configured baseURL so the spec works on any host/port (the wrapper
    // picks a sandbox-permitted port in restricted runners).
    const pageOrigin = process.env.SYNC_AUDIO_TEST_ORIGIN
        || (baseURL ? new URL(baseURL).origin : 'http://localhost:3070')
    // Sandboxed runners permit loopback binds only in an explicit fixed
    // range; SYNC_AUDIO_TEST_PORT pins the fixture daemon to one. The daemon
    // prints its port either way, so this only overrides the ephemeral
    // default when the runner requires it.
    daemon = spawn(daemonPath, [
        '--test-origin', pageOrigin,
        '--test-receiver',
        ...(process.env.SYNC_AUDIO_TEST_PORT ? ['--port', process.env.SYNC_AUDIO_TEST_PORT] : []),
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    endpoint = await new Promise((resolve, reject) => {
        let output = ''
        const timer = setTimeout(() => reject(new Error('Audio daemon startup timed out')), 5000)
        daemon.once('error', reject)
        daemon.stdout.on('data', chunk => {
            output += chunk
            if (!output.includes('\n')) return
            clearTimeout(timer)
            resolve(`http://127.0.0.1:${JSON.parse(output.split('\n')[0]).port}`)
        })
    })
})
test.afterAll(async () => {
    if (!daemon || daemon.exitCode !== null) return
    const exited = new Promise(resolve => daemon.once('exit', resolve))
    daemon.kill('SIGTERM')
    await exited
})

async function setup(page, fullApp = false, dsl = fixtureDsl) {
    // Serve the Handfish UI assets from a local mirror when the runner's
    // network cannot reach the CDN (HANDFISH_LOCAL); a no-op otherwise.
    await routeHandfishLocal(page)
    // Same for the engine runtime (ENGINE_LOCAL).
    await routeEngineLocal(page)
    if (fullApp) {
        // Exercise real rendering with a bounded input, without randomly
        // compiling a heavy simulation during native protocol assertions.
        await page.route('**/data/programs.json', route => route.fulfill({
            json: [{ title: 'Sync fixture', tagline: '', tags: ['abstract'], category: 'abstract', dsl }]
        }))
    }
    await page.route('**/js/sync/audio.js', route => route.fulfill({
        contentType: 'text/javascript',
        body: `import { SyncBridgeClient as Base } from '/js/sync/sdk/0.3.5/browser/index.js';
            export class SyncBridgeClient extends Base {
                constructor(options) { super({ timeoutMs: 15000, ...options, endpoint: ${JSON.stringify(endpoint)}, permissions: { query: async () => ({ state: 'granted' }) } }); }
                async pair() { return { token: 'audio-test-token' }; }
            }`
    }))
    // The same engine AudioState used by the products, served locally for isolation.
    await page.route('**/__audio-state.js', route => route.fulfill({
        path: audioStateModule, contentType: 'text/javascript'
    }))
    await page.goto(fullApp ? '/' : '/sync-audio-test-empty.html')
    await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = async () => { throw new Error('Sync must not fall back to the microphone') }
    })
    if (fullApp) {
        await page.waitForFunction(() => window.__visualize?.audio)
        return
    }
    await page.evaluate(async () => {
        const { AudioState } = await import('/__audio-state.js')
        const { SharedAudio } = await import('/js/audio.js')
        window.audioState = new AudioState()
        window.audio = new SharedAudio()
        window.audio.addDeck({ ensureAudioState: () => window.audioState })
        window.syncAudio = await import('/js/sync/audioInput.js')
        await window.syncAudio.connectSyncAudio()
    })
}

for (const channels of [1, 2, 8, 32]) {
    test(`native ${channels}-channel audio reaches every shader channel and releases capture`, async ({ page }) => {
        await setup(page)
        const id = `sync-audio:audio_${channels}`
        expect(await page.evaluate(id => window.audio.enable(id), id)).toBe(true)
        await expect.poll(() => page.evaluate(({ id, channels }) => Array.from({ length: channels }, (_, i) =>
            Math.round((window.audioState.getDeviceChannelState({ id, channel: i + 1 })?.raw || 0) * 32)), { id, channels }))
            .toEqual(Array.from({ length: channels }, (_, i) => i + 1))
        await expect.poll(() => page.evaluate(() => window.audioState.raw)).toBeCloseTo((channels + 1) / 64)
        await page.evaluate(() => window.audio.disable())
        expect(await page.evaluate(() => window.audioState.rawReady)).toBe(false)
        expect(await page.evaluate(id => window.audioState.getDeviceChannelState({ id, channel: 1 }), id)).toBe(null)
        expect(await page.evaluate(() => window.audioState.getDeviceChannelState({ channel: 1 }))).toBe(null)
        await expect.poll(() => page.evaluate(async () => (await window.syncAudio.refreshSyncAudioDevices())
            .find(source => source.id === 'sync-audio:audio_active')?.name)).toBe('0 · Sync')
    })
}

test('native 32-channel pulse source guarantees zero crosstalk across all unmodulated channels', async ({ page }) => {
    await setup(page)
    const id = 'sync-audio:audio_32_pulse'
    expect(await page.evaluate(id => window.audio.enable(id), id)).toBe(true)
    await expect.poll(async () => {
        const vals = await page.evaluate(id => Array.from({ length: 32 }, (_, i) =>
            window.audioState.getDeviceChannelState({ id, channel: i + 1 })?.raw ?? null), id)
        if (vals.some(v => v === null)) return false
        const active = vals.filter(v => v > 0.5).length
        const inactiveClean = vals.filter(v => v <= 0.5).every(v => v === 0)
        return active === 1 && inactiveClean
    }, { timeout: 10_000 * SCALE }).toBe(true)
    await page.evaluate(() => window.audio.disable())
})

test('native 32-channel discrete mapping preserves channel ordering without inversion', async ({ page }) => {
    await setup(page)
    const id = 'sync-audio:audio_32'
    expect(await page.evaluate(id => window.audio.enable(id), id)).toBe(true)
    await expect.poll(async () => {
        const vals = await page.evaluate(id => Array.from({ length: 32 }, (_, i) =>
            window.audioState.getDeviceChannelState({ id, channel: i + 1 })?.raw ?? null), id)
        if (vals.some(v => v === null)) return false
        if (Math.abs(vals[0] - (1 / 32)) > 0.01) return false
        if (Math.abs(vals[31] - (32 / 32)) > 0.01) return false
        for (let i = 0; i < 31; i++) {
            if (vals[i + 1] <= vals[i]) return false
        }
        return true
    }, { timeout: 10_000 * SCALE }).toBe(true)
    await page.evaluate(() => window.audio.disable())
})

test('native read failure clears active state and permits a new source', async ({ page }) => {
    await setup(page)
    await page.evaluate(() => window.audio.enable('sync-audio:audio_fail_after_2'))
    await expect.poll(() => page.evaluate(() => window.audio.enabled)).toBe(false)
    expect(await page.evaluate(() => window.audio.enable('sync-audio:audio_2'))).toBe(true)
    await expect.poll(() => page.evaluate(() => window.audioState.getDeviceChannelState({ id: 'sync-audio:audio_2', channel: 2 })?.raw)).toBeCloseTo(2 / 32)
    await page.evaluate(() => window.audio.disable())
})

test('audio settings expose Sync discovery and native selection without microphone capture', async ({ page }) => {
    await setup(page, true)
    await page.click('#settings-toggle')
    await page.click('#sync-audio-connect')
    await expect(page.locator('#sync-audio-status')).toHaveText('Select a Sync input from the device list.')
    await page.evaluate(() => {
        const select = document.getElementById('audio-device')
        select.value = 'sync-audio:audio_32_tones'
        select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await expect.poll(() => page.evaluate(() => window.__visualize.audio.enabled), { timeout: 15_000 * SCALE }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__visualize.audio.meters.vol), { timeout: 15_000 * SCALE }).toBeGreaterThan(0)
    await expect(page.locator('#audio-status')).toContainText('audio: 32 channel ort')
    expect(await page.evaluate(() => window.__visualize.audio.currentDeviceId)).toBe('sync-audio:audio_32_tones')
    await page.evaluate(() => window.__visualize.audio.disable())
})

test('initial deck loading cannot reset an active Sync audio status', async ({ page }) => {
    await page.route(url => url.pathname === '/js/noisemaker/deck.js' && !url.searchParams.has('ungated'), route => route.fulfill({
        contentType: 'text/javascript',
        body: `import { Deck as RealDeck, isHeavyDsl, schedulerBeatOriginMs } from './deck.js?ungated';
            export { isHeavyDsl, schedulerBeatOriginMs };
            const initialLoad = new Promise(resolve => { window.finishInitialDeckLoad = resolve; });
            export class Deck extends RealDeck {
                async load(...args) { await initialLoad; return super.load(...args); }
            }`
    }))
    await setup(page, true)
    await page.evaluate(async () => {
        const audio = window.__visualize.audio
        const onStatus = audio._onStatus
        window.bootAudioEvents = []
        audio.onStatusChange((message, enabled, error) => {
            window.bootAudioEvents.push({ message, enabled, error: error?.message })
            onStatus(message, enabled, error)
        })
        const sync = await import('/js/sync/audioInput.js')
        await sync.connectSyncAudio()
        await audio.enable('sync-audio:audio_2')
    })
    await expect(page.locator('#audio-status')).toContainText('audio: ')
    await page.evaluate(() => window.finishInitialDeckLoad())
    await page.waitForFunction(() => window.__visualize?.online)
    const status = await page.evaluate(() => ({ enabled: window.__visualize.audio.enabled, events: window.bootAudioEvents }))
    expect(status.enabled, JSON.stringify(status.events)).toBe(true)
    await expect(page.locator('#audio-status')).toContainText('audio: ')
    await page.evaluate(() => window.__visualize.audio.disable())
})

test('a failed Sync input can be selected again in the settings', async ({ page }) => {
    await setup(page, true)
    await page.click('#settings-toggle')
    await page.click('#sync-audio-connect')
    await expect(page.locator('#sync-audio-status')).toHaveText('Select a Sync input from the device list.')
    for (let attempt = 0; attempt < 2; attempt++) {
        await page.evaluate(() => {
            const audio = window.__visualize.audio
            window.retryStarted = false
            const enable = audio.enable.bind(audio)
            audio.enable = (...args) => { window.retryStarted = true; return enable(...args) }
            document.getElementById('audio-device')._selectOption('sync-audio:audio_fail_after_2')
        })
        await expect.poll(() => page.evaluate(() => window.retryStarted)).toBe(true)
        await expect.poll(() => page.evaluate(() => window.__visualize.audio.enabled)).toBe(false)
        await expect.poll(() => page.evaluate(() => document.getElementById('audio-device').value)).toBe('')
    }
})

test('a native open failure marks the source lost and an in-flight discovery cannot restore it', async ({ page }) => {
    await setup(page, false)
    const busy = devices => devices.find(device => device.id === 'sync-audio:audio_busy')
    const state = () => page.evaluate(() => window.syncAudio.getSyncAudioDevices().map(device => ({ id: device.id, connected: device.connected })))
    expect(busy(await state())?.connected, 'the busy fixture must start offered').toBe(true)
    // The refresh below starts while the source is still offered; the open of
    // the busy fixture then fails through the native daemon.
    const failure = await page.evaluate(async () => {
        const refreshing = window.syncAudio.refreshSyncAudioDevices()
        const error = await window.syncAudio.openSyncAudioSource('sync-audio:audio_busy').then(() => null, error => error.message)
        const listed = await refreshing
        return { error, listed: listed.map(device => ({ id: device.id, connected: device.connected })) }
    })
    expect(failure.error).toBeTruthy()
    expect(failure.listed.some(device => device.id === 'sync-audio:audio_busy'), 'the in-flight discovery must list the source').toBe(true)
    expect(busy(await state())?.connected, 'a discovery in flight during the failed open must not leave the source offered').toBe(false)
    const probed = await page.evaluate(async () => (await window.syncAudio.refreshSyncAudioDevices()).map(device => ({ id: device.id, connected: device.connected })))
    expect(busy(probed)?.connected, 'a fresh probe offers the source again').toBe(true)
})

test('an older cancelled audio selection cannot clear the newer selection', async ({ page }) => {
    await setup(page, true)
    await page.evaluate(async () => {
        const select = document.getElementById('audio-device')
        select.setOptions([{ value: '', text: 'Off' }, { value: 'A', text: 'A' }, { value: 'B', text: 'B' }])
        window.__visualize.audio.enable = id => id === 'A'
            ? new Promise(resolve => { window.cancelOlderAudio = resolve })
            : new Promise(() => {})
        select._selectOption('A')
        select._selectOption('B')
        window.cancelOlderAudio(false)
        await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(await page.locator('#audio-device').evaluate(element => element.value)).toBe('B')
})

// Route the app's Sync SDK through an observed client pointed at the fixture
// daemon: every data-socket send records an FNV-1a hash of its payload bytes,
// and pairing is refused because video reuses the audio grant.
function routeObservedSyncClient(page) {
    return page.route('**/js/sync/bundle.js', route => route.fulfill({
        contentType: 'text/javascript',
        body: `export * from '/js/sync/sdk/0.3.5/browser/index.js';
            import { SyncBridgeClient as Base } from '/js/sync/sdk/0.3.5/browser/index.js';
            window.nativeFrameChecksums = new Set();
            class ObservedSocket extends WebSocket {
                send(data) {
                    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
                        let hash = 0x811c9dc5;
                        const payloadLength = bytes.length - 64;
                        const end = 64 + (payloadLength > 1048576 ? 65536 : payloadLength);
                        for (let i = 64; i < end; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
                        window.nativeFrameChecksums.add(hash);
                    }
                    return super.send(data);
                }
            }
            export class SyncBridgeClient extends Base {
                constructor(options) { super({ ...options, endpoint: ${JSON.stringify(endpoint)}, WebSocket: ObservedSocket, permissions: { query: async () => ({ state: 'granted' }) } }); }
                async pair() { throw new Error('Video should reuse the audio grant'); }
            }`
    }))
}

async function startNativeReceiverOutput(page) {
    await page.evaluate(async () => {
        const sync = await import('/js/sync/audioInput.js')
        await sync.connectSyncAudio()
        const { audio, syncOutputController: output } = window.__visualize
        await audio.enable('sync-audio:audio_2')
        await output.connect()
        await output.start('Visualize native receiver')
    })
}

// The receiver's bounded queue may end the sender between polls; the closed
// client's control exchange then throws a lifecycle error. That is the
// not-yet-accepted state the poll already tolerates, not a failure of the
// acceptance criterion.
function nativeReceiverStatus(page) {
    return page.evaluate(async () => {
        const output = window.__visualize.syncOutputController
        const client = output._client, sender = output._sender
        if (!client || !sender) return { state: output.state, accepted: false }
        try {
            const stats = await client._scheduleControl(client._controlSession, () => client._exchange(
                { type: 'getStats', senderId: sender.id }, message => message, client._controlSession))
            window.nativeReceiverStats = stats
            return { state: output.state, stats, checksums: [...window.nativeFrameChecksums],
                accepted: Number(stats.accepted) >= 2 && window.nativeFrameChecksums.has(Number(stats.checksum)) }
        } catch (error) {
            if (error?.name === 'SyncLifecycleError' || error?.code === 'SYNC_LIFECYCLE') {
                return { state: output.state, accepted: false }
            }
            throw error
        }
    })
}

async function pollNativeReceiverAccepted(page) {
    try {
        await expect.poll(async () => (await nativeReceiverStatus(page)).accepted, { timeout: 15_000 * SCALE }).toBe(true)
    } catch (error) {
        error.message += '\nReceiver diagnostics: ' + JSON.stringify(await nativeReceiverStatus(page))
        throw error
    }
}

// The native receiver fixture run for one render backend. preferWebGPU seeds
// the persisted renderer preference before boot; the WebGPU leg additionally
// requires the mixer's live pipeline to actually run on WebGPU, and skips
// honestly when this runner's browser cannot provide it (the fallback must
// never be reported as the WebGPU path).
async function nativeReceiverAcceptance(page, preferWebGPU) {
    test.slow()
    if (preferWebGPU) {
        await page.addInitScript(key => {
            localStorage.setItem(key, JSON.stringify({ preferWebGPU: true }))
        }, 'visualize.renderer.v1')
    }
    await routeObservedSyncClient(page)
    await setup(page, true)
    await page.waitForFunction(dsl => {
        const app = window.__visualize
        return app?.online && app.mixer?.ready && Object.values(app.decks).every(deck => deck.currentDsl === dsl)
    }, fixtureDsl)
    if (preferWebGPU) {
        // The WebGPU leg is only meaningful when the mixer's live pipeline
        // really renders on WebGPU: an honest WebGL2 fallback is the WebGL2
        // path, which the default leg already covers. Skip with the reason
        // instead of passing a fallback off as the WebGPU observation.
        const backend = await page.evaluate(() => ({
            gpu: Boolean(navigator.gpu),
            active: window.__visualize.mixer.activeBackend,
        }))
        test.skip(!backend.gpu || backend.active !== 'webgpu',
            `mixer backend is ${backend.active} (gpu: ${backend.gpu}); no WebGPU observation on this runner`)
    }
    await startNativeReceiverOutput(page)
    await pollNativeReceiverAccepted(page)
    const stats = await page.evaluate(() => window.nativeReceiverStats)
    expect(Number(stats.rejected)).toBe(0)
    expect(Number(stats.failed)).toBe(0)
    await page.evaluate(() => window.__visualize.syncOutputController.stop())
    expect(await page.evaluate(() => window.__visualize.audio.enabled)).toBe(true)
    await page.evaluate(() => window.__visualize.audio.disable())
}

test('native receiver accepts mixer bytes while audio and video share the grant', async ({ page }) => {
    await nativeReceiverAcceptance(page, false)
})

test('native receiver accepts mixer bytes rendered on WebGPU', async ({ page }) => {
    await nativeReceiverAcceptance(page, true)
})

// A lost WebGL context makes the engine rebuild the mixer pipeline on a
// fresh canvas, so the live Sync output stops with the renderer-replaced
// error instead of sending stale canvas bytes. After the context restores,
// a restarted output must deliver the mixer's real rendered pixels to the
// receiver again.
test('a restored WebGL context delivers real mixer pixels to the native receiver again', async ({ page }) => {
    test.slow()
    await routeObservedSyncClient(page)
    await setup(page, true)
    await page.waitForFunction(dsl => {
        const app = window.__visualize
        return app?.online && app.mixer?.ready && Object.values(app.decks).every(deck => deck.currentDsl === dsl)
    }, fixtureDsl)
    await startNativeReceiverOutput(page)
    await pollNativeReceiverAccepted(page)

    await page.evaluate(() => {
        const canvas = window.__visualize.mixer.canvas
        const gl = canvas.getContext('webgl2')
        const ext = gl && gl.getExtension('WEBGL_lose_context')
        if (!ext) throw new Error('WEBGL_lose_context is required for this test')
        ext.loseContext()
        setTimeout(() => ext.restoreContext(), 250)
    })

    // The stopped sender must not leak stale canvas bytes while the output
    // waits for the restart.
    await expect.poll(() => page.evaluate(() => window.__visualize.syncOutputController.state.status), {
        timeout: 15_000 * SCALE,
    }).toBe('error')
    expect(await page.evaluate(() => window.__visualize.syncOutputController.state.error?.code))
        .toBe('SYNC_RENDERER_REPLACED')
    const sendsAtStop = await page.evaluate(() => window.nativeFrameChecksums.size)
    await page.waitForTimeout(1_000 * SCALE)
    expect(await page.evaluate(() => window.nativeFrameChecksums.size)).toBe(sendsAtStop)

    // The restored mixer renders real pixels again.
    const pixels = await page.evaluate(() => {
        const probe = document.createElement('canvas')
        probe.width = 32
        probe.height = 32
        const context = probe.getContext('2d')
        context.drawImage(document.getElementById('main-canvas'), 0, 0, 32, 32)
        const data = context.getImageData(0, 0, 32, 32).data
        let total = 0
        for (let index = 0; index < data.length; index += 4) {
            total += (data[index] + data[index + 1] + data[index + 2]) / 3
        }
        return total / (data.length / 4)
    })
    expect(pixels).toBeGreaterThan(8)

    await page.evaluate(async () => {
        const { syncOutputController: output } = window.__visualize
        await output.connect()
        await output.start('Visualize native receiver')
    })
    const sendsBeforeRestart = await page.evaluate(() => window.nativeFrameChecksums.size)
    try {
        // A slow renderer backs up the receiver's bounded queue, so the
        // restarted sender needs time to land two accepted frames again.
        await expect.poll(async () => {
            const status = await nativeReceiverStatus(page)
            return status.accepted && status.checksums.length > sendsBeforeRestart
        }, { timeout: 30_000 * SCALE }).toBe(true)
    } catch (error) {
        error.message += '\nReceiver diagnostics: ' + JSON.stringify(await nativeReceiverStatus(page))
        throw error
    }
    const stats = await page.evaluate(() => window.nativeReceiverStats)
    expect(Number(stats.rejected)).toBe(0)
    expect(Number(stats.failed)).toBe(0)
    await page.evaluate(() => window.__visualize.syncOutputController.stop())
    await page.evaluate(() => window.__visualize.audio.disable())
})

for (const backend of ['webgl2', 'webgpu']) {
    test(`native H.264 receiver decodes ${backend} pixels at every output resolution`, async ({ page }) => {
        test.skip(process.platform !== 'darwin', 'Native H.264 decoding requires VideoToolbox')
        test.slow()
        await page.goto('/sync-audio-test-empty.html')
        const results = await page.evaluate(async ({ endpoint, backend }) => {
            const { SyncBridgeClient } = await import('/js/sync/bundle.js')
            const { SyncH264CanvasSender } = await import('/js/syncH264CanvasSender.js')
            const client = new SyncBridgeClient({ endpoint, token: 'audio-test-token',
                permissions: { query: async () => ({ state: 'granted' }) } })
            let device
            if (backend === 'webgpu') {
                const adapter = await navigator.gpu.requestAdapter()
                if (!adapter) throw new Error('WebGPU adapter is required for native H.264 acceptance')
                device = await adapter.requestDevice()
            }
            const results = []
            try {
                await client.connect()
                for (const [width, height] of [[640, 360], [1280, 720], [1920, 1080], [2560, 1440]]) {
                    const canvas = document.createElement('canvas')
                    canvas.width = width
                    canvas.height = height
                    const context = canvas.getContext(backend)
                    if (!context) throw new Error(`${backend} canvas is unavailable`)
                    if (device) context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(),
                        alphaMode: 'opaque' })
                    const draw = async value => {
                        if (device) {
                            const commands = device.createCommandEncoder()
                            const pass = commands.beginRenderPass({ colorAttachments: [{
                                view: context.getCurrentTexture().createView(),
                                clearValue: { r: value, g: value, b: value, a: 1 },
                                loadOp: 'clear', storeOp: 'store'
                            }] })
                            pass.end()
                            device.queue.submit([commands.finish()])
                            await device.queue.onSubmittedWorkDone()
                        } else {
                            context.clearColor(value, value, value, 1)
                            context.clear(context.COLOR_BUFFER_BIT)
                            context.finish()
                        }
                    }
                    await draw(0)
                    const sender = await SyncH264CanvasSender.create({ client, name: `AVC ${backend}`,
                        canvas, descriptor: { width, height, fps: 60 } })
                    try {
                        for (const value of [0, 255]) {
                            await draw(value / 255)
                            const bytes = width * height * 4
                            const end = bytes > 1048576 ? 65536 : bytes
                            const expectedChecksums = []
                            // AVC can quantize the first white macroblock to 254.
                            // Accept that measured one-code-value difference only;
                            // in the fixture's hashed region, other bytes stay exact.
                            for (const nearBlock of value === 255 ? [false, true] : [false]) {
                                let checksum = 0x811c9dc5
                                for (let i = 0; i < end; i++) {
                                    const pixel = Math.floor(i / 4)
                                    const rgb = nearBlock && pixel % width < 16 && Math.floor(pixel / width) < 16
                                        ? 254 : value
                                    checksum = Math.imul(checksum ^ (i % 4 === 3 ? 255 : rgb), 0x01000193) >>> 0
                                }
                                expectedChecksums.push(checksum)
                            }
                            const minimumAccepted = sender.stats.accepted + 1
                            if (!sender.submit(null, performance.now())) throw new Error('H.264 frame was not submitted')
                            const deadline = performance.now() + 10000
                            let stats
                            do {
                                stats = await client._scheduleControl(client._controlSession, () => client._exchange(
                                    { type: 'getStats', senderId: sender._transport.id }, message => message,
                                    client._controlSession))
                                if (Number(stats.accepted) >= minimumAccepted && expectedChecksums.includes(Number(stats.checksum))) break
                                await new Promise(resolve => setTimeout(resolve, 25))
                            } while (performance.now() < deadline)
                            results.push({ backend, width, height, value, expectedChecksums, stats })
                            if (!expectedChecksums.includes(Number(stats.checksum)) || Number(stats.accepted) < minimumAccepted) {
                                throw new Error('Native decoded pixels differ: ' + JSON.stringify(results.at(-1)))
                            }
                        }
                    } finally {
                        sender.close()
                        await sender.closed
                        if (device) context.unconfigure()
                        else context.getExtension('WEBGL_lose_context')?.loseContext()
                    }
                }
            } finally {
                client.close()
                device?.destroy()
            }
            return results
        }, { endpoint, backend })
        expect(results).toHaveLength(8)
        for (const { stats } of results) {
            expect(Number(stats.rejected)).toBe(0)
            expect(Number(stats.failed)).toBe(0)
        }
    })
}

// A macOS daemon routes canvas output to H.264 when its welcome reports a
// selected Syphon send provider and a release that decodes H.264 (0.2.84 or
// later). The fixture daemon publishes to its test provider only, and a
// development build reports the protocol library's fallback version, so this
// client reports both in the welcome it returns: the app's own output
// controller then starts its H.264 canvas sender against the fixture, which
// decodes every frame with VideoToolbox.
function routeH264SyncClient(page) {
    return page.route('**/js/sync/bundle.js', route => route.fulfill({
        contentType: 'text/javascript',
        body: `export * from '/js/sync/sdk/0.3.5/browser/index.js';
            import { SyncBridgeClient as Base } from '/js/sync/sdk/0.3.5/browser/index.js';
            export class SyncBridgeClient extends Base {
                constructor(options) { super({ ...options, endpoint: ${JSON.stringify(endpoint)}, permissions: { query: async () => ({ state: 'granted' }) } }); }
                async pair() { throw new Error('Video should reuse the audio grant'); }
                async connect() {
                    const welcome = await super.connect();
                    const providers = [...(welcome.capabilities?.providers ?? []),
                        { id: 'syphon', direction: 'send', available: true, selected: true }];
                    return { ...welcome, version: '0.2.84', capabilities: { ...welcome.capabilities, providers } };
                }
            }`
    }))
}

// FNV-1a over the bytes the fixture hashes from a decoded RGBA frame: every
// byte of a frame up to 1 MiB, otherwise the first 64 KiB. AVC can quantize
// the first white macroblock to 254, as in the synthetic case above.
function uniformWhiteChecksums(width, height) {
    const bytes = width * height * 4
    const end = bytes > 1048576 ? 65536 : bytes
    return [false, true].map(nearBlock => {
        let checksum = 0x811c9dc5
        for (let i = 0; i < end; i++) {
            const pixel = Math.floor(i / 4)
            const rgb = nearBlock && pixel % width < 16 && Math.floor(pixel / width) < 16 ? 254 : 255
            checksum = Math.imul(checksum ^ (i % 4 === 3 ? 255 : rgb), 0x01000193) >>> 0
        }
        return checksum
    })
}

// The production WebGPU path: both decks and the mixer render on WebGPU, and
// the output controller encodes the live mixer canvas from inside the render
// task. A mixer that reads its deck canvases outside the task that rendered
// them produces black, which the decoded checksum rejects.
test('native H.264 receiver decodes the production WebGPU mixer output', async ({ page }) => {
    test.skip(process.platform !== 'darwin', 'Native H.264 decoding requires VideoToolbox')
    test.slow()
    const solidDsl = color => `search synth, render\nsolid(color: ${color}).write(o0)\nrender(o0)`
    const decksShow = dsl => page.waitForFunction(dsl => {
        const app = window.__visualize
        return app?.online && app.mixer?.ready && Object.values(app.decks).every(deck => deck.currentDsl === dsl)
    }, dsl)
    await page.addInitScript(key => {
        localStorage.setItem(key, JSON.stringify({ preferWebGPU: true }))
    }, 'visualize.renderer.v1')
    await routeH264SyncClient(page)
    await setup(page, true, solidDsl('#000000'))
    await decksShow(solidDsl('#000000'))
    expect(await page.evaluate(() => {
        const app = window.__visualize
        return [app.decks.A.activeBackend, app.decks.B.activeBackend, app.mixer.activeBackend]
    })).toEqual(['webgpu', 'webgpu', 'webgpu'])
    // Deck render loops that start after the mixer's draw after the mixer's
    // tick in every frame, so the mixer reads each deck frame in a later task
    // than the one that rendered it. Put the decks in that order, then change
    // both decks from black to white: the output turns white only if the mixer
    // receives the frames the decks render from then on.
    await page.evaluate(async dsl => {
        const decks = [window.__visualize.decks.A, window.__visualize.decks.B]
        for (const deck of decks) {
            deck._renderer.stop()
            deck._renderer.start()
        }
        await Promise.all(decks.map(deck => deck.load(dsl, 'white')))
    }, solidDsl('#ffffff'))
    await decksShow(solidDsl('#ffffff'))
    await startNativeReceiverOutput(page)
    const output = await page.evaluate(() => {
        const controller = window.__visualize.syncOutputController
        return { compressed: controller._compressedSender, width: controller.state.width, height: controller.state.height }
    })
    expect(output.compressed).toBe(true)
    const expectedChecksums = uniformWhiteChecksums(output.width, output.height)
    const decodedStats = () => page.evaluate(async () => {
        const controller = window.__visualize.syncOutputController
        const client = controller._client, sender = controller._sender
        if (!client || !sender) return { state: controller.state }
        return client._scheduleControl(client._controlSession, () => client._exchange(
            { type: 'getStats', senderId: sender._transport.id }, message => message, client._controlSession))
    })
    let stats
    try {
        await expect.poll(async () => {
            stats = await decodedStats()
            return Number(stats.accepted) >= 2 && expectedChecksums.includes(Number(stats.checksum))
        }, { timeout: 30_000 * SCALE }).toBe(true)
    } catch (error) {
        error.message += '\nDecoded stats: ' + JSON.stringify({ stats, expectedChecksums, output })
        throw error
    }
    expect(Number(stats.rejected)).toBe(0)
    expect(Number(stats.failed)).toBe(0)
    await page.evaluate(() => window.__visualize.syncOutputController.stop())
    await page.evaluate(() => window.__visualize.audio.disable())
})
