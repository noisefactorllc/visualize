import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SyncCameraFrameQueue, canQueueSyncCamera } from '../js/sync/cameraFrameQueue.js'

const bounded = { timeout: 5000 }
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
function setup(t) {
    const saved = new Map(['MediaStreamTrackProcessor', 'createImageBitmap', 'VideoFrame'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
    const frames = [], bitmaps = [], uploads = [], readers = [], errors = []
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const h = { track, frames, bitmaps, uploads, readers, errors, current: true, delayedBitmap: null, delayBitmap: false, onUpload: null, owners: [] }
    globalThis.MediaStreamTrackProcessor = class {
        constructor(options) {
            assert.equal(options.track, track)
            assert.equal(options.maxBufferSize, 4)
            const reader = {
                pending: null, cancels: 0, releases: 0,
                read() { assert.equal(this.pending, null); return new Promise((resolve, reject) => { this.pending = { resolve, reject } }) },
                cancel() { this.cancels++; if (this.pending) { const { resolve } = this.pending; this.pending = null; resolve({ done: true }) } return Promise.resolve() },
                releaseLock() { assert.equal(this.pending, null); this.releases++ },
            }
            readers.push(reader)
            this.readable = { getReader: () => reader }
        }
    }
    globalThis.createImageBitmap = () => {
        const bitmap = { width: 1920, height: 1080, closes: 0, close() { this.closes++ } }
        bitmaps.push(bitmap)
        return h.delayBitmap ? new Promise(resolve => { h.delayedBitmap = () => resolve(bitmap) }) : Promise.resolve(bitmap)
    }
    h.start = () => {
        const owner = new SyncCameraFrameQueue(track, {
            isCurrent: () => h.current,
            upload(bitmap) { uploads.push(bitmap); return h.onUpload?.(bitmap) ?? { width: bitmap.width, height: bitmap.height } },
            onError: error => errors.push(error),
        })
        h.owners.push(owner)
        return owner
    }
    h.deliver = async timestamp => {
        const frame = { timestamp, closes: 0, close() { this.closes++ } }
        frames.push(frame)
        const reader = readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
        return frame
    }
    t.after(async () => {
        h.delayedBitmap?.()
        await Promise.all(h.owners.map(owner => owner.stop()))
        for (const [key, descriptor] of saved) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor)
            else delete globalThis[key]
        }
    })
    return h
}

test('eligibility uses exact supported Sync names and required APIs', bounded, t => {
    const h = setup(t)
    for (const label of ['Sync Camera', 'sync camera', 'Sync Windows Virtual Camera']) assert.equal(canQueueSyncCamera({ ...h.track, kind: 'video', readyState: 'live', label }), true)
    for (const label of ['Physical Camera', 'My Sync Camera', 'Sync Camera Source', 'Sync']) assert.equal(canQueueSyncCamera({ kind: 'video', readyState: 'live', label }), false)
    globalThis.MediaStreamTrackProcessor = undefined
    assert.equal(canQueueSyncCamera(h.track), false)
})

test('FIFO waits for two, consumes one oldest per call, and refills after sustained starvation', bounded, async t => {
    const h = setup(t), owner = h.start()
    await h.deliver(100); owner.consume(); assert.equal(h.uploads.length, 0)
    await h.deliver(200); owner.consume(); assert.equal(h.uploads[0], h.bitmaps[0])
    owner.consume(); assert.equal(h.uploads[1], h.bitmaps[1])
    // Transient drain: solitary arrival consumes immediately without stutter
    await h.deliver(300); owner.consume(); assert.equal(h.uploads[2], h.bitmaps[2])
    // Sustained starvation: 3 consecutive empty consume calls re-arms buffering
    owner.consume(); owner.consume(); owner.consume()
    // Next solitary arrival waits for two frames to rebuild jitter reserve
    await h.deliver(400); owner.consume(); assert.equal(h.uploads.length, 3)
    await h.deliver(500); owner.consume(); assert.equal(h.uploads[3], h.bitmaps[3])
    await owner.stop()
    assert.ok(h.frames.every(frame => frame.closes === 1)); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('fourth pending bitmap closes oldest and retains fixed FIFO depth three', bounded, async t => {
    const h = setup(t), owner = h.start()
    for (const timestamp of [100, 200, 300, 400, 500]) await h.deliver(timestamp)
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.bitmaps[1].closes, 1)
    owner.consume(); assert.equal(h.uploads[0], h.bitmaps[2])
    await owner.stop(); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('a second consumer on the same track is rejected until the current owner stops', bounded, async t => {
    const h = setup(t), first = h.start()
    await h.deliver(100)
    assert.throws(() => h.start(), /Camera frames still have an owner/,
        'a concurrent consumer must not attach while the first still owns the track')
    assert.equal(h.errors.length, 0, 'the rejected consumer must not fail the current owner')
    await first.stop()
    const second = h.start()
    assert.equal(second.active, true, 'ownership releases after the first consumer stops')
    await h.deliver(200); await h.deliver(300); second.consume()
    assert.equal(h.uploads.length, 1, 'the new owner serves frames on the same track')
    await second.stop()
    assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('same-track restart retains timestamp watermark; decreasing timestamps fail instead of resetting', bounded, async t => {
    const h = setup(t), first = h.start()
    await h.deliver(100); await first.stop()
    const second = h.start()
    await h.deliver(100); assert.equal(h.bitmaps.length, 1)
    await h.deliver(200); await h.deliver(150)
    await second.stop()
    assert.equal(second.active, false); assert.equal(h.errors.length, 1); assert.match(h.errors[0].message, /timestamp/)
    assert.throws(() => h.start(), /timestamp/)
    assert.ok(h.frames.every(frame => frame.closes === 1)); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('async upload retains bitmap, continues acquisition, and permits no overlapping consumption', bounded, async t => {
    const h = setup(t); let resolve
    h.onUpload = () => new Promise(done => { resolve = done })
    const owner = h.start(); await h.deliver(100); await h.deliver(200); owner.consume()
    await h.deliver(300); owner.consume(); assert.equal(h.uploads.length, 1); assert.equal(h.bitmaps[0].closes, 0)
    const stopped = owner.stop(); assert.equal(h.bitmaps[1].closes, 1); assert.equal(h.bitmaps[2].closes, 1)
    let settled = false; stopped.then(() => { settled = true }); await flush(); assert.equal(settled, false)
    resolve({ width: 1920, height: 1080 }); await stopped
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.readers[0].cancels, 1); assert.equal(h.readers[0].releases, 1)
})

test('stop during conversion closes frame immediately and eventual bitmap without upload', bounded, async t => {
    const h = setup(t); h.delayBitmap = true
    const owner = h.start(), frame = await h.deliver(100)
    assert.equal(frame.closes, 1)
    const stopped = owner.stop(); h.delayedBitmap(); await stopped
    assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.uploads.length, 0)
})

test('source change and reentrant upload failure close resources and stop ownership', bounded, async t => {
    const h = setup(t), owner = h.start()
    await h.deliver(100); await h.deliver(200)
    h.onUpload = () => { owner.stop(); throw new Error('upload failed') }
    owner.consume(); await owner.stop()
    assert.equal(h.errors.length, 1); assert.equal(h.uploads.length, 1); assert.ok(h.bitmaps.every(bitmap => bitmap.closes === 1))
})

test('source invalidation while a read is pending closes arriving frame before conversion', bounded, async t => {
    const h = setup(t), owner = h.start()
    h.current = false; const frame = await h.deliver(100); await owner.stop()
    assert.equal(frame.closes, 1); assert.equal(h.bitmaps.length, 0); assert.equal(h.uploads.length, 0)
})

test('bitmap rejection reports once and closes every queued resource', bounded, async t => {
    const h = setup(t), owner = h.start(); await h.deliver(100)
    globalThis.createImageBitmap = () => Promise.reject(new Error('bitmap failed'))
    const frame = await h.deliver(200); await owner.stop()
    assert.equal(frame.closes, 1); assert.equal(h.bitmaps[0].closes, 1); assert.equal(h.errors.length, 1); assert.equal(owner.active, false)
})

test('VideoFrame instances bypass createImageBitmap and queue directly to upload', bounded, async t => {
    let bitmapCalls = 0
    class MockVideoFrame {
        constructor(timestamp) {
            this.timestamp = timestamp
            this.displayWidth = 1920
            this.displayHeight = 1080
            this.width = 1920
            this.height = 1080
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame
    globalThis.createImageBitmap = () => {
        bitmapCalls++
        return Promise.resolve({ width: 1920, height: 1080, close() {} })
    }
    const h = setup(t)
    h.deliver = async timestamp => {
        const frame = new MockVideoFrame(timestamp)
        h.frames.push(frame)
        const reader = h.readers.at(-1), { resolve } = reader.pending
        reader.pending = null
        resolve({ done: false, value: frame })
        await flush()
        return frame
    }
    const owner = h.start()
    const f1 = await h.deliver(100)
    const f2 = await h.deliver(200)
    owner.consume()
    assert.equal(bitmapCalls, 0)
    assert.equal(h.uploads.length, 1)
    assert.equal(h.uploads[0], f1)
    owner.consume()
    assert.equal(h.uploads.length, 2)
    assert.equal(h.uploads[1], f2)
    await owner.stop()
    assert.equal(f1.closes, 1)
    assert.equal(f2.closes, 1)
})

test('useNativeShm streams frames via subscriber without MediaStreamTrackProcessor', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    let unsubscribes = 0
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => { unsubscribes++ }
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    assert.ok(subscriber !== null)

    const buf1 = new ArrayBuffer(100)
    const buf2 = new ArrayBuffer(100)
    const duplicate = new ArrayBuffer(100)
    subscriber({ sequence: 1, presentationTimeUs: 1000, width: 1920, height: 1080, buffer: buf1 })
    subscriber({ sequence: 1, presentationTimeUs: 2000, width: 1920, height: 1080, buffer: duplicate })
    subscriber({ sequence: 2, presentationTimeUs: 2000, width: 1920, height: 1080, buffer: buf2 })

    owner.consume()
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].timestamp, 1000)

    owner.consume()
    assert.equal(uploads.length, 2)
    assert.equal(uploads[1].timestamp, 2000)
    assert.equal(uploads[1].buffer, buf2, 'the new sequence wins even when its timestamp repeats')

    await owner.stop()
    assert.equal(unsubscribes, 1)
    assert.equal(uploads[0].closes, 1)
    assert.equal(uploads[1].closes, 1)
})

test('useNativeShm frames the packed canvas rows the ring publishes, with no stride', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => {}
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    // The native sink copies a padded capture source row by row into the shared
    // ring, so a published slot holds only the canvas rows, top-down and
    // packed. The consumer frames those bytes at the delivered size: no inferred
    // stride, no padding, no channel swap. A consumer that derived a stride
    // from the delivered length, or that read the rows bottom up, would present
    // a skewed or flipped picture here.
    const canvasBytes = 1920 * 1080 * 4
    const buffer = new ArrayBuffer(canvasBytes)
    subscriber({ sequence: 1, presentationTimeUs: 9000, width: 1920, height: 1080, buffer })
    subscriber({ sequence: 2, presentationTimeUs: 9100, width: 1920, height: 1080, buffer: new ArrayBuffer(canvasBytes) })
    owner.consume()

    assert.equal(errors.length, 0, 'a packed canvas frame must not fail the session')
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].buffer, buffer, 'the frame keeps the delivered bytes without a copy')
    assert.equal(uploads[0].buffer.byteLength, canvasBytes, 'the ring publishes only the canvas rows')
    assert.deepEqual(uploads[0].options, {
        format: 'BGRA', codedWidth: 1920, codedHeight: 1080, timestamp: 9000
    }, 'the frame carries the delivered size with no stride and no channel swap')

    await owner.stop()
    assert.equal(uploads[0].closes, 1)
})

test('useNativeShm delivers frames whose slots the sink skipped, in arrival order', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => {}
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    // The Linux capture sink paces live writes on an absolute 60 FPS slot
    // grid and skips a slot whose deadline the completed write already
    // passed, so a delivered frame can trail its predecessor while the ring
    // publication sequence still rises. A skipped slot must stay a timing
    // hole, never a failed session and never a dropped, reordered or
    // aliased frame.
    const buffers = [new ArrayBuffer(8), new ArrayBuffer(8), new ArrayBuffer(8)]
    subscriber({ sequence: 1, presentationTimeUs: 1000, width: 2, height: 2, buffer: buffers[0] })
    subscriber({ sequence: 2, presentationTimeUs: 35000, width: 2, height: 2, buffer: buffers[1] })
    subscriber({ sequence: 3, presentationTimeUs: 51667, width: 2, height: 2, buffer: buffers[2] })

    owner.consume()
    owner.consume()
    owner.consume()

    assert.equal(errors.length, 0, 'a skipped slot must not fail the camera session')
    assert.deepEqual(uploads.map(frame => frame.timestamp), [1000, 35000, 51667])
    assert.deepEqual(uploads.map(frame => frame.buffer), buffers,
        'each frame carries the bytes delivered for its own slot')
    assert.equal(owner.active, true)

    await owner.stop()
    assert.equal(owner.active, false)
    assert.deepEqual(uploads.map(frame => frame.closes), [1, 1, 1],
        'the queue closes every delivered frame exactly once')
})

test('useNativeShm rebases the timestamp watermark when a new ring restarts its capture clock', bounded, async () => {
    class MockVideoFrame {
        constructor(buffer, options) {
            this.buffer = buffer
            this.options = options
            this.width = options.codedWidth
            this.height = options.codedHeight
            this.timestamp = options.timestamp
            this.closes = 0
        }
        close() { this.closes++ }
    }
    globalThis.VideoFrame = MockVideoFrame

    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    let subscriber = null
    const uploads = []
    const errors = []

    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: (cb) => {
            subscriber = cb
            return () => {}
        },
        isCurrent: () => true,
        upload: (bitmap) => { uploads.push(bitmap); return { width: bitmap.width, height: bitmap.height } },
        onError: (err) => errors.push(err)
    })

    // Sync's camera restarts: the shared reader keeps the delivered sequence
    // rising, and the new ring's capture session starts its clock again.
    subscriber({ sequence: 1, presentationTimeUs: 5000, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })
    subscriber({ sequence: 2, presentationTimeUs: 4000, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })
    subscriber({ sequence: 3, presentationTimeUs: 4500, width: 1920, height: 1080, buffer: new ArrayBuffer(10) })

    owner.consume()
    owner.consume()
    owner.consume()
    assert.equal(errors.length, 0, 'a restarted capture clock must not fail the session')
    assert.equal(owner.active, true)
    assert.deepEqual(uploads.map(frame => frame.timestamp), [5000, 4000, 4500])
    await owner.stop()
})

test('a throwing unsubscribe fails once without recursing through stop', bounded, async () => {
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const errors = []
    let unsubscribes = 0
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: () => () => { unsubscribes++; throw new Error('unsubscribe failed') },
        isCurrent: () => true,
        upload: () => ({ width: 1, height: 1 }),
        onError: error => errors.push(error),
    })
    const stopped = owner.stop()
    assert.equal(unsubscribes, 1, 'the unsubscribe runs once, not once per reentrant stop')
    assert.equal(errors.length, 1, 'the error reports once')
    assert.equal(owner.active, false)
    await stopped
    assert.equal(owner._stopped, stopped, 'stop still settles its own stop promise')
})

test('a reentrant stop during teardown returns the shared stop promise, never null', bounded, async () => {
    const track = Object.assign(new EventTarget(), { kind: 'video', label: 'Sync Camera', readyState: 'live' })
    const errors = []
    let unsubscribes = 0
    let reentrant = null
    const owner = new SyncCameraFrameQueue(track, {
        useNativeShm: true,
        shmSubscriber: () => () => { unsubscribes++; throw new Error('unsubscribe failed') },
        isCurrent: () => true,
        upload: () => ({ width: 1, height: 1 }),
        onError: error => {
            errors.push(error)
            // Runs inside the first stop's synchronous teardown, while the
            // shared stop promise must already be assigned.
            reentrant = owner.stop()
        },
    })
    const stopped = owner.stop()
    assert.ok(reentrant, 'the reentrant stop returns an awaitable promise')
    assert.equal(reentrant, stopped, 'every call shares one stop promise')
    assert.equal(owner.stop(), stopped, 'later calls share the same promise')
    assert.equal(unsubscribes, 1)
    assert.equal(errors.length, 1)
    await stopped
})
