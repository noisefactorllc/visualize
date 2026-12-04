// SPDX-License-Identifier: MIT
/**
 * Reloading programs on one long-lived deck must not grow GPU resources.
 *
 * A VJ deck outlives the programs played on it: the app loads program after
 * program onto the same Deck for hours, so the engine's CanvasRenderer.compile()
 * path must release the programs, textures, surfaces and framebuffers the
 * previous graph owned and keep only the active graph's resources. The engine
 * used to release only overwritten program IDs and never pruned removed
 * surfaces, textures, programs or framebuffers, so every distinct program
 * load permanently retained its programs and crept its texture count up
 * until the GPU context died mid-set.
 *
 * This pins the contract at the product boundary, against the engine core
 * this app actually downloads from the CDN: it drives the product's own
 * Deck.load() path and reads the live pipeline's backend counters after each
 * load. Distinct programs matter — reloading the same DSL overwrites its own
 * program IDs and hides the leak.
 */
import { test, expect } from '@playwright/test'
import { installHandfishLocal } from './handfishLocal.js'

const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

installHandfishLocal(test)

test.describe.configure({ timeout: 120_000 * SCALE, retries: 0 })

// Distinct programs of varying shape: synth-only, filtered, mixed over an
// inline surface argument, and a loop accumulator chain. Each load must
// compile, and each effect bundle the deck loads on demand comes from the
// same CDN the engine core comes from.
const PROGRAMS = [
    'search synth\nperlin().write(o0)\nrender(o0)',
    'search synth\nnoise().write(o0)\nrender(o0)',
    'search synth, filter\nperlin().watercolor().write(o0)\nrender(o0)',
    'search synth, mixer\nperlin().blendMode(tex: noise()).write(o0)\nrender(o0)',
    'search synth, filter\nnoise().watercolor().write(o0)\nrender(o0)',
    'search synth, filter\nperlin().watercolor().blur().write(o0)\nrender(o0)',
    'search synth, filter\nperlin().blur().write(o0)\nrender(o0)',
    'search synth, filter, render\nnoise().loopBegin().loopEnd().write(o0)\nrender(o0)',
]

// Bounds sized from the active graph's own needs (a few programs, its
// surfaces and render targets) with headroom for engine bookkeeping. A
// graph that only renders one chain needs a handful of programs; hundreds
// of retained programs or textures mean the old graph was never released.
const MAX_PROGRAMS = 10
const MAX_TEXTURES = 100
const MAX_SURFACES = 40

test('reloading distinct programs on one deck keeps GPU resources bounded', async ({ page }) => {
    await page.goto('/')
    await page.waitForFunction(() =>
        !!window.__visualize?.decks?.A && !!window.__visualize?.decks?.B,
        null, { timeout: 60_000 * SCALE })

    const observed = await page.evaluate(async (programs) => {
        const { Deck } = await import('/js/noisemaker/deck.js')
        const canvas = document.createElement('canvas')
        const deck = new Deck(canvas, { id: 'probe', width: 128, height: 128 })
        await deck.init()
        const sizeOf = (collection) => collection instanceof Map
            ? collection.size
            : (Array.isArray(collection) ? collection.length : Object.keys(collection || {}).length)
        const counts = []
        for (const dsl of programs) {
            const load = await deck.load(dsl, 'resource-lifecycle probe')
            if (!load.success) {
                throw new Error(`program failed to compile: ${dsl}`)
            }
            const pipeline = deck.inner._pipeline
            const backend = pipeline.backend
            counts.push({
                programs: sizeOf(backend.programs),
                textures: sizeOf(backend.textures),
                surfaces: sizeOf(pipeline.surfaces),
                fbos: sizeOf(backend.fbos),
            })
        }
        return { backend: deck.activeBackend, counts }
    }, PROGRAMS)

    expect(observed.backend, 'the probe deck must run the WebGL2 backend for the framebuffer counters').toBe('webgl2')
    for (const [index, count] of observed.counts.entries()) {
        expect(count.programs, `program count after load ${index + 1}`).toBeLessThanOrEqual(MAX_PROGRAMS)
        expect(count.textures, `texture count after load ${index + 1}`).toBeLessThanOrEqual(MAX_TEXTURES)
        expect(count.surfaces, `surface count after load ${index + 1}`).toBeLessThanOrEqual(MAX_SURFACES)
        if (count.fbos >= 0) {
            expect(count.fbos, `framebuffer count after load ${index + 1}`).toBeLessThanOrEqual(MAX_TEXTURES)
        }
    }
})
