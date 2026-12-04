// SPDX-License-Identifier: MIT
/**
 * Reloading programs on one long-lived deck must not grow GPU resources, and
 * a refused recompile must preserve the accepted graph's GPU resources.
 *
 * A VJ deck outlives the programs played on it: the app loads program after
 * program onto the same Deck for hours, so the engine's recompile path must
 * release the programs, textures, surfaces and framebuffers the previous
 * graph owned and keep only the active graph's resources. The engine used to
 * release only overwritten program IDs and never pruned removed surfaces,
 * textures, programs or framebuffers, so every distinct program load
 * permanently retained its programs and crept its texture count up until the
 * GPU context died mid-set.
 *
 * A refused recompile (the candidate graph fails mid-rebuild) must hand the
 * accepted graph back intact: the accepted texture records keep their GPU
 * handles, the candidate's allocations are reclaimed, and the accepted
 * program set is restored.
 *
 * Both contracts are pinned at the product boundary, against the engine core
 * this app actually downloads from the CDN, on the product's own Deck, on
 * both supported backends. Distinct programs matter for the bound checks —
 * reloading the same DSL overwrites its own program IDs and hides the leak.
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

// The accepted graph keeps a filter chain; the refused candidate is a
// different synth-only chain, so its programs and textures cannot alias the
// accepted ones.
const ACCEPTED = 'search synth, filter\nperlin().watercolor().write(o0)\nrender(o0)'
const CANDIDATE = 'search synth, filter, render\nnoise().write(o0)\nrender(o0)'

// Bounds sized from the active graph's own needs (a few programs, its
// surfaces and render targets) with headroom for engine bookkeeping. A
// graph that only renders one chain needs a handful of programs; hundreds
// of retained programs or textures mean the old graph was never released.
const MAX_PROGRAMS = 10
const MAX_TEXTURES = 100
const MAX_SURFACES = 40

async function bootApp(page) {
    await page.goto('/')
    await page.waitForFunction(() =>
        !!window.__visualize?.decks?.A && !!window.__visualize?.decks?.B,
        null, { timeout: 60_000 * SCALE })
}

test('reloading distinct programs on one deck keeps GPU resources bounded on both backends', async ({ page }) => {
    await bootApp(page)
    const observed = await page.evaluate(async (programs) => {
        const { Deck } = await import('/js/noisemaker/deck.js')
        const counts = {}
        for (const preferWebGPU of [false, true]) {
            const tag = preferWebGPU ? 'webgpu' : 'webgl2'
            const canvas = document.createElement('canvas')
            const deck = new Deck(canvas, { id: `bound-${tag}`, width: 128, height: 128, preferWebGPU })
            await deck.init()
            const perDeck = []
            for (const dsl of programs) {
                const load = await deck.load(dsl, 'resource-lifecycle probe')
                if (!load.success) {
                    throw new Error(`program failed to compile on ${tag}: ${dsl}`)
                }
                const pipeline = deck.inner._pipeline
                const backend = pipeline.backend
                for (const [name, value] of [
                    ['backend.textures', backend.textures],
                    ['backend.programs', backend.programs],
                    ['pipeline.surfaces', pipeline.surfaces],
                ]) {
                    if (!(value instanceof Map)) throw new Error(`${name} is not a Map`)
                    if (value.size === 0) throw new Error(`${name} is empty`)
                }
                const sizeOf = (collection) => collection.size
                const count = {
                    programs: sizeOf(backend.programs),
                    textures: sizeOf(backend.textures),
                    surfaces: sizeOf(pipeline.surfaces),
                }
                if (backend.fbos instanceof Map) count.fbos = backend.fbos.size
                perDeck.push(count)
            }
            counts[tag] = { backend: deck.activeBackend, counts: perDeck }
            deck.dispose()
        }
        return counts
    }, PROGRAMS)

    for (const tag of ['webgl2', 'webgpu']) {
        const result = observed[tag]
        expect(result.backend, `the ${tag} deck must run that backend`).toBe(tag)
        for (const [index, count] of result.counts.entries()) {
            expect(count.programs, `program count after load ${index + 1} on ${tag}`).toBeLessThanOrEqual(MAX_PROGRAMS)
            expect(count.textures, `texture count after load ${index + 1} on ${tag}`).toBeLessThanOrEqual(MAX_TEXTURES)
            expect(count.surfaces, `surface count after load ${index + 1} on ${tag}`).toBeLessThanOrEqual(MAX_SURFACES)
            if (count.fbos !== undefined) {
                expect(count.fbos, `framebuffer count after load ${index + 1} on ${tag}`).toBeLessThanOrEqual(MAX_TEXTURES)
            }
        }
    }
})

test('a refused recompile preserves the accepted graph and its GPU resources on both backends', async ({ page }) => {
    await bootApp(page)
    const outcomes = await page.evaluate(async ([acceptedDsl, candidateDsl]) => {
        const { Deck } = await import('/js/noisemaker/deck.js')
        const { _bundle } = await import('/js/noisemaker/bundle.js')
        const results = []
        for (const preferWebGPU of [false, true]) {
            const tag = preferWebGPU ? 'webgpu' : 'webgl2'
            const canvas = document.createElement('canvas')
            const deck = new Deck(canvas, { id: `refuse-${tag}`, width: 128, height: 128, preferWebGPU })
            await deck.init()
            const accepted = await deck.load(acceptedDsl, 'refusal probe')
            if (!accepted.success) throw new Error(`the accepted program failed to compile on ${tag}`)
            // Register the candidate's effects through the product path first,
            // then make the accepted program current again, so the forced
            // recompile below cannot fail to compile and refuse vacuously.
            const warmup = await deck.load(candidateDsl, 'refusal probe')
            if (!warmup.success) throw new Error(`the candidate program failed to compile on ${tag}`)
            const restore = await deck.load(acceptedDsl, 'refusal probe')
            if (!restore.success) throw new Error(`the accepted program failed to reload on ${tag}`)
            const pipeline = deck.inner._pipeline
            for (const [name, value] of [
                ['backend.textures', pipeline.backend.textures],
                ['backend.programs', pipeline.backend.programs],
                ['pipeline.surfaces', pipeline.surfaces],
            ]) {
                if (!(value instanceof Map)) throw new Error(`${name} is not a Map`)
                if (value.size === 0) throw new Error(`${name} is empty`)
            }
            const before = {
                graph: pipeline.graph,
                textures: new Map(pipeline.backend.textures),
                programs: new Set(pipeline.backend.programs.keys()),
            }
            // Refuse at the last swap step, after the candidate already
            // reshaped surfaces and textures: the accepted records must come
            // back with their handles, the candidate's allocations must be
            // reclaimed, and the accepted program set restored.
            const realPrune = pipeline.pruneUnreferencedPrograms.bind(pipeline)
            let refuse = true
            let reachedSwap = false
            pipeline.pruneUnreferencedPrograms = (graph) => {
                if (refuse) {
                    refuse = false
                    reachedSwap = true
                    throw new Error('forced refusal for the preservation check')
                }
                return realPrune(graph)
            }
            let refused
            try {
                refused = await _bundle.recompile(pipeline, candidateDsl)
            } finally {
                pipeline.pruneUnreferencedPrograms = realPrune
            }
            if (!reachedSwap) throw new Error(`the forced refusal never reached swapGraph on ${tag}`)
            const afterTextures = new Map(pipeline.backend.textures)
            results.push({
                tag,
                refused: refused === null,
                graphRestored: pipeline.graph === before.graph,
                textureIdsRestored: before.textures.size === afterTextures.size &&
                    [...before.textures.keys()].every((id) => afterTextures.has(id)),
                sameRecords: [...before.textures].every(([id, record]) => afterTextures.get(id) === record),
                programsRestored: before.programs.size === pipeline.backend.programs.size &&
                    [...before.programs].every((id) => pipeline.backend.programs.has(id)),
            })
            deck.dispose()
        }
        return results
    }, [ACCEPTED, CANDIDATE])

    for (const outcome of outcomes) {
        expect(outcome.refused, `${outcome.tag}: the forced recompile must be refused`).toBe(true)
        expect(outcome.graphRestored, `${outcome.tag}: the accepted graph must stay installed`).toBe(true)
        expect(outcome.textureIdsRestored, `${outcome.tag}: the accepted texture set must come back intact`).toBe(true)
        expect(outcome.sameRecords, `${outcome.tag}: every accepted texture record must keep its GPU handle`).toBe(true)
        expect(outcome.programsRestored, `${outcome.tag}: the accepted program set must come back intact`).toBe(true)
    }
})
