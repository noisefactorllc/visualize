// SPDX-License-Identifier: MIT
/**
 * An asyncInit overlay must reach the screen through the engine's upload
 * call.
 *
 * The engine's async-init closure passes each overlay source to the
 * backend's updateTextureFromSource with the source's own 2D context when
 * it has one (fixed together with the context-free canvas upload, and kept
 * working when the context lookup moved behind an existence guard).
 * Visualize renders any program a user loads, including programs with the
 * core async CPU overlays (fibers, scratches, strayHair), so a broken
 * upload leaves those programs with a blank overlay and no visible change.
 *
 * This pins the contract at the product boundary, on each backend: a real
 * deck running the fibers overlay must present worm strands over its solid
 * base color. Each case reports the backend the engine actually built, so
 * a silent fallback cannot stand in for the backend under test.
 *
 * The overlay must also trace from the program's own DSL arguments, not
 * from the effect's defaults: the engine's initial compile and hot
 * recompile both deliver each pass's compiled uniforms to asyncInit. The
 * seed case below compiles the program at seed 42 first, so the initial
 * compile must already show the compiled layout: it must match the seed-42
 * reload later, and both must differ from the same program at seed 1.
 */
import { test, expect } from '@playwright/test'
import { installHandfishLocal, routeEngineLocal } from './handfishLocal.js'

const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

installHandfishLocal(test)

test.describe.configure({ timeout: 120_000 * SCALE, retries: 0 })

// Mirrors the engine's own fibers case: solid base, fully opaque overlay.
const PROBE_DSL = 'search synth, filter\nsolid(color: #404040)\n.fibers(density: 1, alpha: 1, seed: 1)\n.write(o0)\nrender(o0)'

async function runBackendCase(page, preferWebGPU) {
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(String(err)))
    await routeEngineLocal(page)
    await page.goto('/')

    // The boot downloads the engine core from the CDN. The fibers effect
    // bundle loads from the same CDN during the compile below.
    await page.waitForFunction(() =>
        !!window.__visualize?.decks?.A && !!window.__visualize?.decks?.B,
        null, { timeout: 60_000 * SCALE })

    const result = await page.evaluate(async ({ preferWebGPU, dsl }) => {
        const { Deck } = await import('/js/noisemaker/deck.js')

        // A small buffer keeps the CPU worm tracing fast; the overlay stays
        // screen-sized, so it covers the whole frame.
        const canvas = document.createElement('canvas')
        const deck = new Deck(canvas, { preferWebGPU, id: 'probe', width: 128, height: 128 })
        await deck.init()
        const load = await deck.load(dsl, 'async overlay probe')
        const backend = deck._renderer.pipeline?.backend?.getName?.() ?? null

        // Worm tracing is async (fire-and-forget with progressive uploads),
        // so poll until the overlay is visible or the deadline passes.
        const probe = document.createElement('canvas')
        probe.width = 32
        probe.height = 32
        const ctx = probe.getContext('2d', { willReadFrequently: true })
        let deviatingFraction = 0
        const deadline = performance.now() + 25000
        while (performance.now() < deadline) {
            ctx.clearRect(0, 0, 32, 32)
            ctx.drawImage(deck.canvas, 0, 0, 32, 32)
            const bytes = ctx.getImageData(0, 0, 32, 32).data
            let deviating = 0
            for (let i = 0; i < bytes.length; i += 4) {
                const d = Math.max(Math.abs(bytes[i] - 0x40), Math.abs(bytes[i + 1] - 0x40), Math.abs(bytes[i + 2] - 0x40))
                if (d > 16) deviating++
            }
            deviatingFraction = deviating / (32 * 32)
            if (deviatingFraction > 0.01) break
            await new Promise(r => setTimeout(r, 250))
        }
        deck.dispose()

        return { backend, loadSuccess: !!load.success, loadError: load?.error?.message || null, deviatingFraction }
    }, { preferWebGPU, dsl: PROBE_DSL })

    return { pageErrors, result }
}

test('a fibers asyncInit overlay presents over the base on WebGPU', async ({ page }) => {
    const { pageErrors, result } = await runBackendCase(page, true)

    expect(result.loadSuccess, `the probe compiled: ${result.loadError}`).toBe(true)
    expect(result.backend, 'the probe rendered on WebGPU, not a fallback').toBe('WebGPU')
    expect(result.deviatingFraction, 'the fibers overlay uploaded and shows over the solid base').toBeGreaterThan(0.01)
    expect(pageErrors, `page errors: ${pageErrors.join('; ')}`).toEqual([])
})

test('a fibers asyncInit overlay presents over the base on WebGL2', async ({ page }) => {
    const { pageErrors, result } = await runBackendCase(page, false)

    expect(result.loadSuccess, `the probe compiled: ${result.loadError}`).toBe(true)
    expect(result.backend, 'the probe rendered on WebGL2, not a fallback').toBe('WebGL2')
    expect(result.deviatingFraction, 'the fibers overlay uploaded and shows over the solid base').toBeGreaterThan(0.01)
    expect(pageErrors, `page errors: ${pageErrors.join('; ')}`).toEqual([])
})

// The first load compiles seed 42, which is not the effect's default seed
// (1): a compile path that drops the compiled params traces the default
// layout instead, so the initial-compile frame cannot pass by accident.
const SEED_42_DSL = 'search synth, filter\nsolid(color: #404040)\n.fibers(density: 1, alpha: 1, seed: 42)\n.write(o0)\nrender(o0)'
const SEED_ONE_DSL = 'search synth, filter\nsolid(color: #404040)\n.fibers(density: 1, alpha: 1, seed: 1)\n.write(o0)\nrender(o0)'
// Same parameters written differently, so the third load recompiles instead
// of matching an earlier program string.
const SEED_42_RELOAD_DSL = 'search synth, filter\nsolid(color: #404040)\n.fibers(density: 1, alpha: 1.0, seed: 42)\n.write(o0)\nrender(o0)'

async function runSeedCase(page, preferWebGPU) {
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(String(err)))
    await routeEngineLocal(page)
    await page.goto('/')

    await page.waitForFunction(() =>
        !!window.__visualize?.decks?.A && !!window.__visualize?.decks?.B,
        null, { timeout: 60_000 * SCALE })

    const result = await page.evaluate(async ({ preferWebGPU, dsls }) => {
        const { Deck } = await import('/js/noisemaker/deck.js')

        const canvas = document.createElement('canvas')
        const deck = new Deck(canvas, { preferWebGPU, id: 'probe', width: 128, height: 128 })
        await deck.init()

        const probe = document.createElement('canvas')
        probe.width = 128
        probe.height = 128
        const ctx = probe.getContext('2d', { willReadFrequently: true })

        // Mean absolute RGB difference per channel over the deck frame.
        const meanAbsDiff = (a, b) => {
            let sum = 0
            for (let i = 0; i < a.length; i += 4) {
                sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
            }
            return sum / (a.length * 3 / 4)
        }
        // Fraction of pixels deviating from the solid #404040 base by more
        // than 16 on any RGB channel, as in the overlay-present cases above.
        const deviatingFraction = frame => {
            let deviating = 0
            for (let i = 0; i < frame.length; i += 4) {
                const d = Math.max(Math.abs(frame[i] - 0x40), Math.abs(frame[i + 1] - 0x40), Math.abs(frame[i + 2] - 0x40))
                if (d > 16) deviating++
            }
            return deviating / (128 * 128)
        }
        const snap = () => {
            ctx.clearRect(0, 0, 128, 128)
            ctx.drawImage(deck.canvas, 0, 0, 128, 128)
            return Array.from(ctx.getImageData(0, 0, 128, 128).data)
        }

        // Worm tracing is async (fire-and-forget with progressive uploads),
        // so poll until the overlay is visible and two consecutive frames
        // agree, then return the settled frame.
        const settle = async dsl => {
            const load = await deck.load(dsl, 'seed probe')
            if (!load?.success) return { loadError: load?.error?.message || 'load failed' }
            const deadline = performance.now() + 40000
            let prev = snap()
            for (;;) {
                if (performance.now() > deadline) return { loadError: null, timedOut: true, deviatingFraction: deviatingFraction(prev) }
                await new Promise(r => setTimeout(r, 250))
                const current = snap()
                if (deviatingFraction(current) > 0.01 && meanAbsDiff(current, prev) < 0.25) {
                    return { loadError: null, deviatingFraction: deviatingFraction(current), frame: current }
                }
                prev = current
            }
        }

        const first = await settle(dsls.seed42)
        const second = await settle(dsls.seedOne)
        const reload = await settle(dsls.seed42Reload)
        const backend = deck._renderer.pipeline?.backend?.getName?.() ?? null
        deck.dispose()

        const frames = [first, second, reload]
        if (frames.some(f => f.loadError)) {
            return { backend, loadError: frames.map(f => f.loadError).find(Boolean) }
        }
        if (frames.some(f => f.timedOut || !f.frame)) {
            return { backend, loadError: null, timedOut: true, deviatingFraction: Math.min(...frames.map(f => f.deviatingFraction)) }
        }
        return {
            backend,
            loadError: null,
            deviatingFraction: Math.min(...frames.map(f => f.deviatingFraction)),
            // seed 42 vs seed 1, both through the hot-recompile path.
            seedChangeDiff: meanAbsDiff(reload.frame, second.frame),
            // The initial compile of seed 42 against the seed-42 reload: a
            // compile path that dropped the params traced the default layout
            // here, which differs from the compiled seed-42 reload.
            initialSeedDiff: meanAbsDiff(first.frame, reload.frame),
        }
    }, { preferWebGPU, dsls: { seed42: SEED_42_DSL, seedOne: SEED_ONE_DSL, seed42Reload: SEED_42_RELOAD_DSL } })

    return { pageErrors, result }
}

for (const [preferWebGPU, backendName] of [[true, 'WebGPU'], [false, 'WebGL2']]) {
    test(`a compiled seed retraces the fibers overlay on ${backendName}`, async ({ page }) => {
        const { pageErrors, result } = await runSeedCase(page, preferWebGPU)

        expect(result.loadError, 'the probe compiled').toBeNull()
        expect(result.timedOut, 'the overlay settled within the deadline').toBeFalsy()
        expect(result.backend, `the probe rendered on ${backendName}, not a fallback`).toBe(backendName)
        expect(result.deviatingFraction, 'the fibers overlay uploaded and shows over the solid base').toBeGreaterThan(0.01)
        expect(result.seedChangeDiff, 'seed 42 retraces a different layout from seed 1 on recompile').toBeGreaterThan(2)
        expect(result.initialSeedDiff, 'the initial compile already traced the compiled seed 42, not the default layout').toBeLessThan(1)
        expect(pageErrors, `page errors: ${pageErrors.join('; ')}`).toEqual([])
    })
}
