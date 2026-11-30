import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const deckSource = readFileSync(new URL('../js/noisemaker/deck.js', import.meta.url), 'utf8')
    .replace(/import \{[\s\S]*?\} from '\.\/bundle\.js'/, '')
    .replace(/import \{ registerCuratedEffects, curatedRuntimeDsl \} from '\.\/curatedEffects\.js'\n/, '')
    .replace(/export /g, '')
const appSource = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8')

function createDeckHarness({ isRunning = true, asyncRender = false } = {}) {
    const rendered = []
    const engine = {
        _loopDuration: 10,
        _loopStartTime: 10_000,
        get loopDuration() { return this._loopDuration },
        isRunning,
        lastTime: 0.2,
        setLoopDuration(d) {
            this._loopDuration = d
            this._loopStartTime = 10_000
        },
        render(t) {
            rendered.push(t)
            if (asyncRender) {
                return Promise.resolve().then(() => { this.lastTime = t })
            }
            this.lastTime = t
        },
        normalizedTimeAt(nowMs) {
            const elapsedSeconds = (nowMs - this._loopStartTime) / 1000
            return (elapsedSeconds % this._loopDuration) / this._loopDuration
        },
        start() { this.isRunning = true },
        stop() { this.isRunning = false },
    }
    const context = vm.createContext({
        console,
        performance: { now: () => 12_000 },
        CanvasRenderer: function () { return engine },
        CDN_BASE: '',
        curatedRuntimeDsl: dsl => dsl,
        extractEffectNamesFromDsl: () => [],
        extractEffectsFromDsl: () => [],
    })
    const exports = vm.runInContext(deckSource + '\n({ Deck, schedulerBeatOriginMs })', context)
    const deck = new exports.Deck({}, { id: 'deckA', loopDuration: 8 })
    deck.setBaseLoopDuration(8)
    deck.syncTimeOrigin(10_000)
    return { deck, engine, rendered, schedulerBeatOriginMs: exports.schedulerBeatOriginMs }
}

test('Deck.setPhaseOffset shifts normalized time across 0..1 with wrap and zero drift', () => {
    const { deck, engine } = createDeckHarness({ isRunning: true })
    const tFixed = 11_000 // 1s into 8s loop -> base 0.125

    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.125) < 1e-9)

    deck.setPhaseOffset(0.25)
    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.375) < 1e-9)

    deck.setPhaseOffset(0.5)
    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.625) < 1e-9)

    deck.setPhaseOffset(0.9)
    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.025) < 1e-9)

    deck.setPhaseOffset(1)
    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.125) < 1e-9)

    deck.setPhaseOffset(0)
    assert.equal(engine._loopStartTime, 10_000)
    assert.ok(Math.abs(engine.normalizedTimeAt(tFixed) - 0.125) < 1e-9)
})

test('Deck preserves active phase offset across BPM, divider, and speed changes on both decks', () => {
    const deckA = createDeckHarness({ isRunning: true })
    const deckB = createDeckHarness({ isRunning: true })

    // Speed 0.5x on Deck A (16s), speed 2x on Deck B (4s)
    deckA.deck.setSpeed(0.5)
    deckB.deck.setSpeed(2)

    deckA.deck.setPhaseOffset(0.53125)
    deckB.deck.setPhaseOffset(0.53125)
    assert.ok(Math.abs(deckA.engine.normalizedTimeAt(10_000) - 0.53125) < 1e-9)
    assert.ok(Math.abs(deckB.engine.normalizedTimeAt(10_000) - 0.53125) < 1e-9)

    // Non-finite phase values are ignored
    deckA.deck.setPhaseOffset(NaN)
    deckA.deck.setPhaseOffset('bad')
    assert.equal(deckA.deck.phaseOffset, 0.53125)

    // Speed change preserves phase on the new effective duration
    deckB.deck.setPhaseOffset(0.5)
    deckB.deck.setSpeed(2)
    assert.equal(deckB.engine.loopDuration, 4)
    assert.equal(deckB.engine._loopStartTime, 8_000)
    assert.ok(Math.abs(deckB.engine.normalizedTimeAt(10_000) - 0.5) < 1e-9)

    // Base loop duration change (BPM/divider) -> 16s base / 2x speed = 8s effective, phase 0.5 -> 4000ms shift
    deckB.deck.setBaseLoopDuration(16)
    deckB.deck.syncTimeOrigin(10_000)
    assert.equal(deckB.engine.loopDuration, 8)
    assert.equal(deckB.engine._loopStartTime, 6_000)
    assert.ok(Math.abs(deckB.engine.normalizedTimeAt(10_000) - 0.5) < 1e-9)
})

test('Deck paused async phase scrub preserves base time across rapid moves and interleaved BPM/speed changes', async () => {
    const { deck, engine, rendered } = createDeckHarness({ isRunning: false, asyncRender: true })
    assert.equal(rendered.length, 0)

    deck.setPhaseOffset(0.25)
    deck.setBaseLoopDuration(16)
    deck.setSpeed(2)
    deck.syncTimeOrigin(10_000)
    deck.setPhaseOffset(0.5)
    await new Promise((r) => setTimeout(r, 0))

    assert.equal(rendered.length, 2)
    assert.ok(Math.abs(rendered[0] - 0.45) < 1e-9)
    assert.ok(Math.abs(rendered[1] - 0.7) < 1e-9)
    assert.ok(Math.abs(engine.lastTime - 0.7) < 1e-9)

    deck.setPhaseOffset(0, { reset: true, anchorMs: 12_000 })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(deck.phaseOffset, 0)
    assert.equal(engine._loopStartTime, 12_000)
    assert.equal(engine.lastTime, 0)
})

test('app.js wires phase changes via scheduler.onPhaseChange and aligns beat origin via Handfish numeric beatPhase getter without _lastBeatMs', () => {
    assert.match(appSource, /scheduler\.onPhaseChange/)
    assert.match(appSource, /schedulerBeatOriginMs\(scheduler/)
    assert.doesNotMatch(appSource, /scheduler\._lastBeatMs/)

    // Execute the actual production helper against a Handfish BeatScheduler-shaped
    // object where `beatPhase` is a numeric getter (not a callable method).
    const { deck, engine, schedulerBeatOriginMs } = createDeckHarness({ isRunning: true })
    const bootNow = 10_250
    const handfishLikeScheduler = {
        beatIntervalMs: 500,
        get beatPhase() { return 0.5 }, // 250ms into a 500ms beat at BPM 120
    }
    assert.equal(typeof handfishLikeScheduler.beatPhase, 'number')
    const originMs = schedulerBeatOriginMs(handfishLikeScheduler, bootNow)
    assert.equal(originMs, 10_000)
    deck.syncTimeOrigin(originMs)
    assert.equal(engine._loopStartTime, 10_000)
    assert.ok(Math.abs(engine.normalizedTimeAt(bootNow) - 0.03125) < 1e-9)
})
