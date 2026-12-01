// SPDX-License-Identifier: MIT
/**
 * A landscape program renders byte-identically on WebGL2 and WebGPU.
 *
 * renderLandscape3d's isometric voxel path is used by curated programs, and a
 * voxel ray that grazes a cell edge resolves differently per shader compiler
 * unless the arithmetic is pinned. The engine pins the isometric ray setup to
 * exact binary32 values with correctly rounded division, so both backends
 * evaluate edge-grazing rays identically. This pins that contract at the
 * product boundary, against the engine core this app downloads from the CDN:
 * the same deterministic program renders through the real deck at an
 * odd-width frame whose centre rays cross cell edges, and both backends
 * present the same full-frame bytes.
 *
 * Both backends are read through the deck's own frameCanvas — the readable
 * canvas the deck keeps for readers, because a WebGPU canvas holds its frame
 * only during the task that rendered it.
 */
import { test, expect } from '@playwright/test'
import { routeHandfishLocal, routeEngineLocal } from './handfishLocal.js'
import { routePortableImagesLocal } from './seanceLocal.js'

const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')
test.describe.configure({ timeout: 240_000 * SCALE, retries: 0 })

// The engine's edge-tie landscape program: a static heightfield at the default
// isometric voxel view, on a 257 by 129 frame. The odd width puts the centre
// column's rays on a shared cell edge, and panY: -0.18 grazes voxel edges.
const LANDSCAPE_DSL = 'search synth, synth3d, render\n\nnoise(scaleX: 90, scaleY: 90, colorMode: mono, speed: 0).write(o1)\ngradient(type: fourCorners, color1: #006e94, color2: #24e4ff, color3: #bcff46, color4: #efffff).write(o2)\nheightmap3d(heightTex: read(o1), tex: read(o2), volumeSize: x128).renderLandscape3d(panY: -0.18).write(o0)\nrender(o0)'

const FRAME_WIDTH = 257
const FRAME_HEIGHT = 129

async function openVisualize(page) {
    await routeHandfishLocal(page)
    await routeEngineLocal(page)
    await routePortableImagesLocal(page)
    await page.goto('/')
    await page.waitForFunction(() => window.VisualizeAgent?.getState, null, { timeout: 90_000 * SCALE })
    await page.evaluate(() => window.VisualizeAgent.ready)
}

// Read the deck's presented frame through the deck's own readable canvas.
function frameBytes(page) {
    return page.evaluate(({ width, height }) => {
        const source = window.__visualize.decks.A.frameCanvas
        if (!source?.width || !source.height) return null
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d')
        context.drawImage(source, 0, 0, width, height)
        const image = context.getImageData(0, 0, width, height)
        return { width, height, data: image.data }
    }, { width: FRAME_WIDTH, height: FRAME_HEIGHT })
}

async function renderLandscapeFrame(page) {
    const set = await page.evaluate(async dsl => window.VisualizeAgent.setProgram({ dsl, deck: 'A' }), LANDSCAPE_DSL)
    expect(set.ok, set.error?.message ?? JSON.stringify(set)).toBe(true)
    // The app drops a compute-heavy program's buffer to half density on load;
    // restore full density after the resize so the buffer is the odd-width
    // edge-tie frame itself.
    await page.evaluate(({ width, height }) => {
        const deck = window.__visualize.decks.A
        deck.resize(width, height)
        deck.setPixelDensity(1)
    }, { width: FRAME_WIDTH, height: FRAME_HEIGHT })
    const bufferWidth = await page.evaluate(() => window.__visualize.decks.A.canvas.width)
    expect(bufferWidth, 'the deck must render at the odd-width edge-tie frame').toBe(FRAME_WIDTH)

    // The program is deterministic (speed: 0 everywhere), so consecutive
    // frames must settle before the cross-backend comparison means anything.
    // The volume atlas also uploads asynchronously: the early frames can show
    // the background before the terrain data arrives, so require both a
    // stable frame and terrain content on it.
    await expect.poll(async () => {
        const first = await frameBytes(page)
        await page.waitForTimeout(500)
        const second = await frameBytes(page)
        if (!first || !second) return false
        if (Buffer.compare(Buffer.from(first.data), Buffer.from(second.data)) !== 0) return false
        let lit = 0
        for (let i = 0; i < second.data.length; i += 4) {
            if (second.data[i] > 60 || second.data[i + 1] > 60 || second.data[i + 2] > 60) lit++
        }
        return lit > 1000
    }, { timeout: 45_000 * SCALE, intervals: [500] }).toBe(true)
    const frame = await frameBytes(page)
    expect(frame, 'the deck exposed no readable frame').toBeTruthy()
    expect(frame.width).toBe(FRAME_WIDTH)
    expect(frame.height).toBe(FRAME_HEIGHT)
    return frame
}

test('a landscape program renders byte-identically on WebGL2 and WebGPU', async ({ browser }) => {
    const webglContext = await browser.newContext()
    const webglPage = await webglContext.newPage()
    await openVisualize(webglPage)
    const backendA = await webglPage.evaluate(() => window.__visualize.decks.A.activeBackend)
    expect(backendA).toBe('webgl2')
    const webglFrame = await renderLandscapeFrame(webglPage)

    const gpuContext = await browser.newContext()
    await gpuContext.addInitScript(() => {
        localStorage.setItem('visualize.renderer.v1', JSON.stringify({ preferWebGPU: true }))
    })
    const gpuPage = await gpuContext.newPage()
    await openVisualize(gpuPage)
    const hasAdapter = await gpuPage.evaluate(async () => !!(await navigator.gpu?.requestAdapter()))
    test.skip(!hasAdapter, 'this browser offers no WebGPU adapter, so the WebGPU leg cannot run')
    const backendB = await gpuPage.evaluate(() => window.__visualize.decks.A.activeBackend)
    test.skip(backendB !== 'webgpu', `the deck fell back from WebGPU (${backendB}), so the WebGPU leg cannot run`)

    const gpuFrame = await renderLandscapeFrame(gpuPage)
    expect(Buffer.compare(Buffer.from(gpuFrame.data), Buffer.from(webglFrame.data))).toBe(0)
})
