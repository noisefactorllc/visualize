import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SharedAudio } from '../js/audio.js'

test('disabling while native capture opens cancels ownership and cannot enable later', async () => {
    let finish
    let aborted = false
    let stopped = 0
    const audio = new SharedAudio({ syncAudio: {
        openSyncAudioSource(id, onError, { signal }) {
            signal.addEventListener('abort', () => { aborted = true })
            return new Promise(resolve => { finish = resolve })
        },
        getSyncAudioDevices: () => []
    } })
    const pending = audio.enable('sync-audio:slow')
    for (let i = 0; i < 10; i++) await Promise.resolve()
    await audio.disable()
    assert.equal(aborted, true)
    finish({ bridge: { stop() { stopped++ } }, context: { async close() {} } })
    assert.equal(await pending, false)
    assert.equal(audio.enabled, false)
    assert.equal(stopped, 1)
})

test('an open that fails during its close does not report over a newer open', async () => {
    const notices = []
    let releaseClose
    const closeGate = new Promise(resolve => { releaseClose = resolve })
    let resumes = 0
    const previousContext = Object.getOwnPropertyDescriptor(globalThis, 'AudioContext')
    const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const previousRaf = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
    const previousCancelRaf = Object.getOwnPropertyDescriptor(globalThis, 'cancelAnimationFrame')

    // The first open fails after its context exists, so its failure path waits
    // on close(). The second open succeeds during that wait.
    class FakeContext {
        constructor() { this.state = 'suspended' }
        async resume() {
            resumes++
            if (resumes === 1) throw new Error('resume failed')
        }
        createMediaStreamSource() { return { connect() {}, disconnect() {} } }
        createAnalyser() {
            return {
                fftSize: 0,
                smoothingTimeConstant: 0,
                frequencyBinCount: 128,
                getByteFrequencyData() {},
                getByteTimeDomainData() {}
            }
        }
        async close() { await closeGate }
    }
    const makeTrack = () => ({
        label: 'Fake input',
        getSettings: () => ({ deviceId: 'fake-1' }),
        addEventListener() {},
        removeEventListener() {},
        stop() {}
    })
    const makeStream = () => ({
        getAudioTracks: () => [makeTrack()],
        getTracks: () => []
    })

    Object.defineProperty(globalThis, 'AudioContext', {
        configurable: true, writable: true, value: FakeContext
    })
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
        configurable: true, writable: true, value: () => 0
    })
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
        configurable: true, writable: true, value: () => {}
    })
    Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { mediaDevices: { getUserMedia: async () => makeStream(), enumerateDevices: async () => [] } }
    })

    try {
        const audio = new SharedAudio({})
        audio.onStatusChange(message => notices.push(message))

        const failing = audio.enable('')
        for (let i = 0; i < 50; i++) await Promise.resolve()
        assert.equal(audio.enabled, false)

        // A newer open starts while the failed attempt still awaits its close.
        const newer = audio.enable('')
        for (let i = 0; i < 50; i++) await Promise.resolve()

        releaseClose()
        assert.equal(await failing, false)
        assert.equal(await newer, true)
        assert.equal(
            notices.some(message => String(message).includes('audio input failed')),
            false,
            'the superseded open reports nothing'
        )
        await audio.disable()
    } finally {
        if (previousContext) Object.defineProperty(globalThis, 'AudioContext', previousContext)
        else delete globalThis.AudioContext
        if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator)
        else delete globalThis.navigator
        if (previousRaf) Object.defineProperty(globalThis, 'requestAnimationFrame', previousRaf)
        else delete globalThis.requestAnimationFrame
        if (previousCancelRaf) Object.defineProperty(globalThis, 'cancelAnimationFrame', previousCancelRaf)
        else delete globalThis.cancelAnimationFrame
    }
})
