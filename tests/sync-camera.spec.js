import { test, expect } from '@playwright/test'

// Container-scale factor for timing-sensitive budgets (SwiftShader/emulated
// CI sets PW_TIMEOUT_SCALE); 1 on real machines so local timings are
// unchanged. Matches the SCALE convention used by the other specs.
const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

test('two Sync camera decks upload owned pixels and stopping A leaves B live', async ({ page }) => {
    test.setTimeout(45_000 * SCALE)
    await page.goto('/')
    await page.waitForFunction(() => window.__visualize?.mixer?.ready)
    await page.evaluate(async () => {
        const { DeckMedia } = await import('/js/deckMedia.js')
        const v = window.__visualize
        for (const deck of Object.values(v.decks)) {
            const result = await deck.load('search synth\nmedia().write(o0)\nrender(o0)', 'Camera Input')
            if (!result.success) throw new Error('Camera test program did not compile')
        }
        const state = window.cameraTest = { starts: 0, stops: 0, devices: [] }
        window.electronAPI = { syncCamera: {
            isAvailable: async () => true,
            subscribe(callback) {
                state.starts++
                state.deliver = callback
                return () => { state.stops++ }
            }
        } }
        navigator.mediaDevices.getUserMedia = async () => {
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 2
            const stream = canvas.captureStream(30)
            const track = stream.getVideoTracks()[0]
            Object.defineProperty(track, 'label', { value: 'Sync Camera' })
            const paint = setInterval(() => canvas.getContext('2d').fillRect(0, 0, 2, 2), 16)
            const stop = track.stop.bind(track)
            track.stop = () => { clearInterval(paint); stop() }
            return stream
        }
        for (const deck of Object.values(v.decks)) {
            const media = new DeckMedia({ deck, onError: error => { state.error = error.message } })
            state.devices.push(media)
            await media.setCamera()
        }
        state.frame = (timestamp, red, green, blue) => {
            const bytes = state.frameBytes ||= new Uint8Array(16)
            for (let i = 0; i < bytes.length; i += 4) bytes.set([blue, green, red, 255], i)
            state.deliver({ sequence: timestamp / 1000, presentationTimeUs: timestamp,
                width: 2, height: 2, buffer: bytes.buffer })
        }
        state.frame(1000, 255, 0, 0)
        state.frame(2000, 0, 255, 0)
        for (const media of state.devices) media.tick()
        state.sample = id => {
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 1
            const ctx = canvas.getContext('2d')
            ctx.drawImage(v.decks[id].canvas, 0, 0, 1, 1)
            return [...ctx.getImageData(0, 0, 1, 1).data]
        }
    })
    await expect.poll(() => page.evaluate(() => window.cameraTest.sample('A'))).toEqual([255, 0, 0, 255])
    await expect.poll(() => page.evaluate(() => window.cameraTest.sample('B'))).toEqual([255, 0, 0, 255])
    await page.evaluate(async () => {
        const state = window.cameraTest
        await state.devices[0].stop()
        state.frame(3000, 0, 0, 255)
        state.devices[1].tick() // The previous green frame precedes the new blue frame.
        await Promise.resolve()
        state.devices[1].tick()
    })
    await expect.poll(() => page.evaluate(() => window.cameraTest.sample('B'))).toEqual([0, 0, 255, 255])
    expect(await page.evaluate(() => ({ starts: window.cameraTest.starts, stops: window.cameraTest.stops, error: window.cameraTest.error })))
        .toEqual({ starts: 1, stops: 0, error: undefined })
    await page.evaluate(() => window.cameraTest.devices[1].stop())
    expect(await page.evaluate(() => window.cameraTest.stops)).toBe(1)
})

test('a plain webcam track that ends reaches the camera-failure surface', async ({ page }) => {
    test.setTimeout(120_000 * SCALE)
    await page.goto('/')
    await page.waitForFunction(() => window.__visualize?.mixer?.ready)
    await page.locator('.program-card[data-title="Camera Input"]').getByRole('button', { name: 'A', exact: true }).click()
    const camera = page.locator('#deck-a-media-camera')
    await expect.poll(() => camera.evaluate(select => (select.getOptions?.() || []).filter(option => option.value).length),
        { timeout: 30_000 * SCALE }).toBeGreaterThan(0)
    await camera.evaluate(select => {
        select.value = select.getOptions().find(option => option.value).value
        select.dispatchEvent(new Event('change'))
    })
    await expect.poll(() => page.evaluate(() => {
        const video = [...document.body.querySelectorAll('video')].find(item => item.srcObject?.getVideoTracks?.().length)
        return Boolean(video)
    }), { timeout: 30_000 * SCALE }).toBe(true)
    await page.evaluate(() => {
        const video = [...document.body.querySelectorAll('video')].find(item => item.srcObject?.getVideoTracks?.().length)
        video.srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended'))
    })
    await expect.poll(() => page.evaluate(() => document.getElementById('deck-a-media-camera').value)).toBe('')
    await expect.poll(() => page.evaluate(() => document.getElementById('deck-a-media-label').textContent)).toBe('')
    await expect.poll(() => page.evaluate(() => document.getElementById('toast').textContent)).toContain('Select the camera again')
    expect(await page.evaluate(() => [...document.body.querySelectorAll('video')].every(item => !item.srcObject))).toBe(true)
})

test('a camera track that ends during the open reaches the camera-failure surface', async ({ page }) => {
    test.setTimeout(120_000 * SCALE)
    await page.goto('/')
    await page.waitForFunction(() => window.__visualize?.mixer?.ready)
    await page.locator('.program-card[data-title="Camera Input"]').getByRole('button', { name: 'A', exact: true }).click()
    const camera = page.locator('#deck-a-media-camera')
    await expect.poll(() => camera.evaluate(select => (select.getOptions?.() || []).filter(option => option.value).length),
        { timeout: 30_000 * SCALE }).toBeGreaterThan(0)

    // Slow the video open and keep the stream the open receives, so the track
    // can end while the open still waits on play. The deck carries the stream
    // in its video element before it marks the source, so this ends the track
    // between getUserMedia and the end of the open.
    await page.evaluate(() => {
        const proto = HTMLMediaElement.prototype
        const original = proto.play
        proto.play = function () {
            return new Promise(resolve => setTimeout(() => resolve(original.call(this)), 400))
        }
        const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = async constraints => {
            const stream = await gum(constraints)
            window.__probeCameraStream = stream
            return stream
        }
    })

    await page.evaluate(() => {
        window.__cameraRaceEnded = new Promise(resolve => {
            const timer = setInterval(() => {
                const track = window.__probeCameraStream?.getVideoTracks?.()[0]
                if (!track) return
                clearInterval(timer)
                track.dispatchEvent(new Event('ended'))
                resolve()
            }, 10)
        })
        const select = document.getElementById('deck-a-media-camera')
        select.value = select.getOptions().find(option => option.value).value
        select.dispatchEvent(new Event('change'))
    })
    await page.evaluate(() => window.__cameraRaceEnded)

    await expect.poll(() => page.evaluate(() => document.getElementById('deck-a-media-camera').value),
        { timeout: 15_000 * SCALE }).toBe('')
    await expect.poll(() => page.evaluate(() => document.getElementById('deck-a-media-label').textContent),
        { timeout: 15_000 * SCALE }).toBe('')
    await expect.poll(() => page.evaluate(() => document.getElementById('toast').textContent),
        { timeout: 15_000 * SCALE }).toContain('Select the camera again')
    expect(await page.evaluate(() => [...document.body.querySelectorAll('video')].every(item => !item.srcObject))).toBe(true)
})
