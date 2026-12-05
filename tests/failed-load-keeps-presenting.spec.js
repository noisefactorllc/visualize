// SPDX-License-Identifier: MIT
/**
 * A failed program load must keep the deck presenting the accepted program.
 *
 * Loading a program whose init hook fails exercises the engine's worst
 * compile path: the swap is refused mid-rebuild, the fallback replacement
 * pipeline is created on the same canvas, and on WebGPU that replacement
 * requests its own GPU device and reconfigures the canvas' shared context
 * before its init throws. When the replacement fails without handing the
 * context back, the accepted graph keeps rendering into swapchain textures
 * that belong to a foreign device: the deck's canvas goes blank and the
 * operator's screen loses the program they were watching, even though the
 * deck reports the load as failed and keeps the accepted program.
 *
 * This pins the contract at the product boundary, on the product's own
 * Deck, on both supported backends: the failed load reports failure, the
 * accepted pipeline stays installed, the deck keeps advancing frames, and
 * the canvas keeps showing the accepted program's pixels.
 */
import { test, expect } from '@playwright/test'
import { installHandfishLocal, routeEngineLocal } from './handfishLocal.js'

const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

installHandfishLocal(test)

test.describe.configure({ timeout: 120_000 * SCALE, retries: 0 })

// The accepted program is a solid screen-filling color; the candidate's
// effect never renders (its init hook throws), so its only product-visible
// footprint is the failed load it forces.
const ACCEPTED = 'search synth\n\nsolid(color: #ff0000).write(o0)\n\nrender(o0)'
const FAILING = 'search synth\n\nfailingInitProbe().write(o0)\n\nrender(o0)'

async function runBackendCase(page, preferWebGPU) {
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(String(err)))
    await routeEngineLocal(page)
    await page.goto('/')

    await page.waitForFunction(() =>
        !!window.__visualize?.decks?.A && !!window.__visualize?.decks?.B,
        null, { timeout: 60_000 * SCALE })

    const budgetMs = 20_000 * SCALE
    const result = await page.evaluate(async ({ preferWebGPU, acceptedDsl, failingDsl, budgetMs }) => {
        const { Deck } = await import('/js/noisemaker/deck.js')
        const engine = await import('/js/noisemaker/bundle.js')

        // The probe mirrors the engine's own failed-init case: a registered
        // synth op whose synchronous asyncInit hook throws, so the swap is
        // refused and the replacement's init throws the same way.
        class FailingInitProbe extends engine.Effect {
            constructor() {
                super({
                    name: 'Failing Init Probe',
                    namespace: 'synth',
                    func: 'failingInitProbe',
                    tags: ['noise'],
                    description: 'Throws inside asyncInit, once per failed recompile',
                    shaders: {
                        failingInitProbeFrag: {
                            glsl: '#version 300 es\nprecision highp float;\nout vec4 fragColor;\nvoid main() { fragColor = vec4(0.0, 1.0, 0.0, 1.0); }',
                            wgsl: '@fragment\nfn main() -> @location(0) vec4<f32> { return vec4<f32>(0.0, 1.0, 0.0, 1.0); }'
                        }
                    },
                    passes: [
                        {
                            name: 'main',
                            program: 'failingInitProbeFrag',
                            inputs: {},
                            outputs: { color: 'outputTex' }
                        }
                    ]
                })
            }

            asyncInit() {
                throw new Error('simulated init hook failure')
            }
        }
        const probe = new FailingInitProbe()
        engine.registerEffect('failingInitProbe', probe)
        engine.registerEffect('synth.failingInitProbe', probe)
        engine.registerOp('synth.failingInitProbe', { name: 'failingInitProbe', args: [] })
        engine.registerStarterOps(['synth.failingInitProbe'])

        const canvas = document.createElement('canvas')
        const deck = new Deck(canvas, { id: 'restore-probe', width: 64, height: 64, preferWebGPU })
        const deckErrors = []
        deck.onError = (err) => deckErrors.push(String(err?.code ?? err))

        const load = await deck.load(acceptedDsl, 'restore probe')
        if (!load.success) throw new Error(`the accepted program failed to compile: ${load.error}`)

        // Sample the deck's canvas into a 2D probe canvas and return the
        // fraction of pixels that are not the accepted program's red.
        const probeCanvas = document.createElement('canvas')
        probeCanvas.width = 32
        probeCanvas.height = 32
        const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true })
        const nonRedFraction = (source) => {
            probeCtx.clearRect(0, 0, 32, 32)
            probeCtx.drawImage(source, 0, 0, 32, 32)
            const bytes = probeCtx.getImageData(0, 0, 32, 32).data
            let deviating = 0
            for (let i = 0; i < bytes.length; i += 4) {
                const d = Math.max(Math.abs(bytes[i] - 255), bytes[i + 1], bytes[i + 2])
                if (d > 16) deviating++
            }
            return deviating / (32 * 32)
        }
        // A failed compile skips the accepted pipeline's renders while the
        // candidate's shaders compile, so both checks below must tolerate
        // that pause and wait for rendering to resume.
        const pollUntil = async (check, deadlineMs) => {
            const deadline = performance.now() + deadlineMs
            let value = await check()
            while (!value && performance.now() < deadline) {
                await new Promise(r => setTimeout(r, 250))
                value = await check()
            }
            return value
        }

        const presentedBefore = await pollUntil(() => nonRedFraction(deck.canvas) < 0.05, budgetMs)
        const acceptedPipeline = deck.inner._pipeline
        const acceptedBackend = deck.activeBackend
        const framesBefore = deck.inner.frameCount

        const failed = await deck.load(failingDsl, 'restore probe')
        const pipelineAfterFailure = deck.inner._pipeline
        const canvasAfterFailure = deck.canvas
        const presentedAfter = await pollUntil(() => nonRedFraction(deck.canvas) < 0.05, budgetMs)
        const framesAdvanced = await pollUntil(() => deck.inner.frameCount > framesBefore, budgetMs)
        // The mixer and compositor read the deck's frame canvas, not the
        // presentation canvas: after the failed load it must show the
        // accepted program's pixels again, on the path the output window
        // actually consumes.
        const frameCanvasPresented = nonRedFraction(deck.frameCanvas) < 0.05

        deck.dispose()

        return {
            backend: acceptedBackend,
            loadSuccess: !!failed.success,
            loadError: failed?.error ?? null,
            presentedBefore,
            presentedAfter,
            framesAdvanced,
            frameCanvasPresented,
            pipelineRetained: pipelineAfterFailure === acceptedPipeline,
            canvasRetained: canvasAfterFailure === canvas,
            deckErrors: deckErrors.slice(0, 5),
        }
    }, { preferWebGPU, acceptedDsl: ACCEPTED, failingDsl: FAILING, budgetMs })

    return { ...result, pageErrors: pageErrors.slice(0, 5) }
}

test('a failed program load keeps the deck presenting the accepted program on WebGPU', async ({ page }) => {
    const result = await runBackendCase(page, true)

    expect(result.backend, 'the probe deck must run on WebGPU').toBe('webgpu')
    expect(result.presentedBefore, 'the accepted program must present before the failed load').toBe(true)
    expect(result.loadSuccess, `the failing load must fail: ${result.loadError}`).toBe(false)
    expect(result.pipelineRetained, 'the accepted pipeline must stay installed').toBe(true)
    expect(result.canvasRetained, 'the deck must keep the same canvas').toBe(true)
    expect(result.framesAdvanced, 'the deck must keep advancing frames after the failed load').toBe(true)
    expect(result.presentedAfter, 'the accepted program must keep presenting after the failed load').toBe(true)
    expect(result.frameCanvasPresented, 'the frame canvas the mixer reads must show the accepted program').toBe(true)
    expect(result.deckErrors, `deck errors: ${result.deckErrors.join('; ')}`).toEqual([])
    expect(result.pageErrors, `page errors: ${result.pageErrors.join('; ')}`).toEqual([])
})

test('a failed program load keeps the deck presenting the accepted program on WebGL2', async ({ page }) => {
    const result = await runBackendCase(page, false)

    expect(result.backend, 'the probe deck must run on WebGL2').toBe('webgl2')
    expect(result.presentedBefore, 'the accepted program must present before the failed load').toBe(true)
    expect(result.loadSuccess, `the failing load must fail: ${result.loadError}`).toBe(false)
    expect(result.pipelineRetained, 'the accepted pipeline must stay installed').toBe(true)
    expect(result.canvasRetained, 'the deck must keep the same canvas').toBe(true)
    expect(result.framesAdvanced, 'the deck must keep advancing frames after the failed load').toBe(true)
    expect(result.presentedAfter, 'the accepted program must keep presenting after the failed load').toBe(true)
    expect(result.frameCanvasPresented, 'the frame canvas the mixer reads must show the accepted program').toBe(true)
    expect(result.deckErrors, `deck errors: ${result.deckErrors.join('; ')}`).toEqual([])
    expect(result.pageErrors, `page errors: ${result.pageErrors.join('; ')}`).toEqual([])
})
