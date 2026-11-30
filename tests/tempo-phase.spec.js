// SPDX-License-Identifier: MIT
/**
 * Tempo-bar phase slider and reset integration coverage.
 *
 * Drives the real <tempo-bar> phase slider and phase reset button in the
 * browser and verifies both decks (including non-unit deck speed) shift their
 * normalized loop phase across 0..1, wrap endpoint 1 back to 0, re-anchor on
 * reset, and render updated pixels when frozen/paused.
 */
import { test, expect } from '@playwright/test'
import { installHandfishLocal } from './handfishLocal.js'

const SCALE = Number(process.env.PW_TIMEOUT_SCALE || '1')

test.describe.configure({ mode: 'serial', timeout: 120_000 * SCALE })
installHandfishLocal(test)

const STATELESS_OSC_DSL = [
    'search synth, filter',
    '',
    'let sweep = osc(type: oscKind.saw, min: 0, max: 360)',
    'perlin(scale: 40, octaves: 2)',
    '  .adjust(mode: hsv, rotation: sweep, hueRange: 100)',
    '  .write(o0)',
    '',
    'render(o0)',
].join('\n')

async function setPhaseSlider(page, value) {
    await page.locator('tempo-bar .tempo-bar__phase-slider').evaluate((el, v) => {
        el.value = String(v)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
    }, value)
}

test('tempo-bar phase slider and reset drive both decks across 0..1 and non-unit speed', async ({ page }) => {
    const errors = []
    page.on('pageerror', (err) => errors.push(err.message))

    await page.goto('/')
    await page.waitForFunction(() => {
        const a = document.getElementById('deck-a-name')?.textContent
        const b = document.getElementById('deck-b-name')?.textContent
        return a && a !== '—' && b && b !== '—'
            && !!window.__visualize?.decks?.A?.inner
            && !!window.__visualize?.decks?.B?.inner
    }, null, { timeout: 30_000 * SCALE })

    // Configure deterministic BPM / divider and distinct speeds (Deck A 1x, Deck B 2x)
    const baseline = await page.evaluate(() => {
        const { decks, scheduler } = window.__visualize
        scheduler.bpm = 120
        scheduler.divider = 4 // 8s base loop
        decks.A.setSpeed(1)   // 8s effective
        decks.B.setSpeed(2)   // 4s effective
        return {
            startA: decks.A.inner._loopStartTime,
            startB: decks.B.inner._loopStartTime,
            durA: decks.A.inner.loopDuration,
            durB: decks.B.inner.loopDuration,
        }
    })
    expect(baseline.durA).toBeCloseTo(8, 5)
    expect(baseline.durB).toBeCloseTo(4, 5)

    // Probe 0.53125 (the half-bar + 1/32 case that breaks if whole beats are dropped)
    await setPhaseSlider(page, 0.53125)
    const atHalfPlus = await page.evaluate(() => {
        const { decks } = window.__visualize
        return {
            startA: decks.A.inner._loopStartTime,
            startB: decks.B.inner._loopStartTime,
            phaseA: decks.A.phaseOffset,
            phaseB: decks.B.phaseOffset,
        }
    })
    expect(atHalfPlus.phaseA).toBeCloseTo(0.53125, 5)
    expect(atHalfPlus.phaseB).toBeCloseTo(0.53125, 5)
    expect(baseline.startA - atHalfPlus.startA).toBeCloseTo(0.53125 * 8000, 1)
    expect(baseline.startB - atHalfPlus.startB).toBeCloseTo(0.53125 * 4000, 1)

    // Endpoint 1.0 wraps back to the exact 0.0 origin on both decks
    await setPhaseSlider(page, 1)
    const atOne = await page.evaluate(() => {
        const { decks } = window.__visualize
        return {
            startA: decks.A.inner._loopStartTime,
            startB: decks.B.inner._loopStartTime,
        }
    })
    expect(atOne.startA).toBeCloseTo(baseline.startA, 1)
    expect(atOne.startB).toBeCloseTo(baseline.startB, 1)

    // Move to 0.5 then click real reset button -> zeroes phase and re-anchors both decks
    await setPhaseSlider(page, 0.5)
    await page.locator('tempo-bar .tempo-bar__reset').click()
    const afterReset = await page.evaluate(() => {
        const { decks } = window.__visualize
        return {
            phaseA: decks.A.phaseOffset,
            phaseB: decks.B.phaseOffset,
            startA: decks.A.inner._loopStartTime,
            startB: decks.B.inner._loopStartTime,
        }
    })
    expect(afterReset.phaseA).toBe(0)
    expect(afterReset.phaseB).toBe(0)
    expect(Math.abs(afterReset.startA - afterReset.startB)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('tempo-bar phase slider shifts rendered deck pixels across 0..1 with endpoint 1 matching 0', async ({ page }) => {
    const errors = []
    page.on('pageerror', (err) => errors.push(err.message))

    await page.goto('/')
    await page.waitForFunction(() => !!window.__visualize?.decks?.A?.inner, null, { timeout: 30_000 * SCALE })

    await page.evaluate(async (dsl) => {
        const { decks } = window.__visualize
        const res = await decks.A.load(dsl, 'phase-osc')
        if (!res?.success) throw new Error(res?.error || 'failed to load phase-osc')
        decks.A.stop()
        await decks.A.inner.render(0.1)
    }, STATELESS_OSC_DSL)

    const captureDeckA = async () => page.evaluate(() => {
        const c = window.__visualize.decks.A.frameCanvas
        return c.toDataURL('image/png')
    })

    const png0 = await captureDeckA()

    await setPhaseSlider(page, 0.25)
    await page.waitForTimeout(100)
    const png25 = await captureDeckA()

    await setPhaseSlider(page, 0.5)
    await page.waitForTimeout(100)
    const png50 = await captureDeckA()

    await setPhaseSlider(page, 1)
    await page.waitForTimeout(100)
    const png100 = await captureDeckA()

    expect(png25).not.toBe(png0)
    expect(png50).not.toBe(png0)
    expect(png50).not.toBe(png25)
    expect(png100).toBe(png0)
    expect(errors).toEqual([])
})
