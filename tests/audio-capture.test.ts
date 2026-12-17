import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AudioCapture,
  captureStreamsForMode,
  captureSystemAudio,
  estimateChunkCaptureTime,
} from '../src/audio-capture'
import type { AudioChunkInfo, CapturedStreams, PcmCapturePipeline } from '../src/audio-capture'

type ProcessCb =
  | ((event: {
      inputBuffer: { getChannelData: (c: number) => Float32Array; sampleRate?: number }
    }) => void)
  | null

/** A fake Web Audio graph whose `onaudioprocess` can be driven from a test. */
function makeFakePipeline() {
  const disconnect = vi.fn()
  const close = vi.fn(() => Promise.resolve())
  const processor = { onaudioprocess: null as ProcessCb, disconnect }
  const audioContext = { close }
  const streams: CapturedStreams = {
    micStream: {} as MediaStream,
    displayStream: null,
  }
  const pipeline = { audioContext, processor, streams } as unknown as PcmCapturePipeline
  return { pipeline, processor, disconnect, close, streams }
}

describe('estimateChunkCaptureTime', () => {
  const NOW = Date.parse('2026-12-17T20:00:00.000Z')
  const perf = { timeOrigin: 1_800_000_000_000, now: () => 5_000 }
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('maps the first frame through the audio clock, less output latency, onto Date.now()', () => {
    const clock = {
      currentTime: 10,
      outputLatency: 0.02,
      // contextTime lags currentTime by the output latency; performanceTime is "now".
      getOutputTimestamp: () => ({ contextTime: 9.98, performanceTime: 5_000 }),
    }
    // first frame = 10 - 4096/16000 s = 9.744 s context time
    // -> perf 5000 + (9.744 - 9.98) * 1000 - 20 = 4744; age = 5000 - 4744 = 256 ms
    expect(estimateChunkCaptureTime(clock, 4096, 16000, perf)).toBeCloseTo(NOW - 256, 6)
  })

  it('stays on the wall clock even when performance.timeOrigin has drifted', () => {
    const drifted = { timeOrigin: 1_000, now: () => 5_000 }
    const clock = {
      currentTime: 10,
      getOutputTimestamp: () => ({ contextTime: 10, performanceTime: 5_000 }),
    }
    expect(estimateChunkCaptureTime(clock, 1600, 16000, drifted)).toBeCloseTo(NOW - 100, 6)
  })

  it('falls back to Date.now() minus the chunk duration without an audio clock', () => {
    expect(estimateChunkCaptureTime(undefined, 1600, 16000, perf)).toBe(NOW - 100)
    // getOutputTimestamp before output starts reports performanceTime 0.
    const notStarted = {
      currentTime: 0,
      getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }),
    }
    expect(estimateChunkCaptureTime(notStarted, 1600, 16000, perf)).toBe(NOW - 100)
    expect(estimateChunkCaptureTime(undefined, 1600, 16000, null)).toBe(NOW - 100)
  })

  it('distrusts an audio-clock estimate more than 1 s from the chunk duration', () => {
    const skewed = {
      currentTime: 100,
      getOutputTimestamp: () => ({ contextTime: 10, performanceTime: 5_000 }),
    }
    expect(estimateChunkCaptureTime(skewed, 1600, 16000, perf)).toBe(NOW - 100)
  })
})

describe('AudioCapture', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requires an onChunk callback', () => {
    expect(() => new AudioCapture({} as never)).toThrow(/onChunk/)
  })

  it('pipes each captured Float32 buffer through floatToPcm16 to onChunk', async () => {
    const chunks: ArrayBuffer[] = []
    const fake = makeFakePipeline()
    const capture = new AudioCapture({
      onChunk: c => chunks.push(c),
      captureStreams: async () => fake.streams,
      createPipeline: () => fake.pipeline,
      stopStreams: vi.fn(),
    })

    await capture.start()
    expect(capture.isCapturing()).toBe(true)
    expect(typeof fake.processor.onaudioprocess).toBe('function')

    fake.processor.onaudioprocess!({
      inputBuffer: { getChannelData: () => new Float32Array([1, -1, 0]) },
    })
    expect(chunks).toHaveLength(1)
    expect(Array.from(new Int16Array(chunks[0]!))).toEqual([32767, -32768, 0])
  })

  it('passes each chunk an estimated first-sample capture time', async () => {
    const infos: Array<AudioChunkInfo | undefined> = []
    const fake = makeFakePipeline()
    const capture = new AudioCapture({
      onChunk: (_c, info) => infos.push(info),
      captureStreams: async () => fake.streams,
      createPipeline: () => fake.pipeline,
      stopStreams: vi.fn(),
    })
    await capture.start()
    const before = Date.now()
    fake.processor.onaudioprocess!({
      inputBuffer: { getChannelData: () => new Float32Array(1600), sampleRate: 16000 },
    })
    const after = Date.now()
    expect(infos).toHaveLength(1)
    const capturedAt = infos[0]!.capturedAt
    // 1600 frames at 16 kHz = 100 ms before the callback.
    expect(capturedAt).toBeGreaterThanOrEqual(before - 100 - 1)
    expect(capturedAt).toBeLessThanOrEqual(after - 100 + 1)
  })

  it('is a no-op when start() is called while already capturing', async () => {
    const fake = makeFakePipeline()
    const captureStreams = vi.fn(async () => fake.streams)
    const capture = new AudioCapture({
      onChunk: () => undefined,
      captureStreams,
      createPipeline: () => fake.pipeline,
      stopStreams: vi.fn(),
    })
    await capture.start()
    await capture.start()
    expect(captureStreams).toHaveBeenCalledTimes(1)
  })

  it('tears down the graph and releases the streams on stop()', async () => {
    const fake = makeFakePipeline()
    const stopStreams = vi.fn()
    const capture = new AudioCapture({
      onChunk: () => undefined,
      captureStreams: async () => fake.streams,
      createPipeline: () => fake.pipeline,
      stopStreams,
    })
    await capture.start()
    capture.stop()
    expect(fake.disconnect).toHaveBeenCalledTimes(1)
    expect(fake.close).toHaveBeenCalledTimes(1)
    expect(stopStreams).toHaveBeenCalledWith(fake.streams)
    expect(fake.processor.onaudioprocess).toBeNull()
    expect(capture.isCapturing()).toBe(false)
  })

  it('releases the mic when the audio graph fails to build', async () => {
    const stopStreams = vi.fn()
    const streams: CapturedStreams = { micStream: {} as MediaStream, displayStream: null }
    const capture = new AudioCapture({
      onChunk: () => undefined,
      captureStreams: async () => streams,
      createPipeline: () => {
        throw new Error('no AudioContext')
      },
      stopStreams,
    })
    await expect(capture.start()).rejects.toThrow('no AudioContext')
    expect(stopStreams).toHaveBeenCalledWith(streams)
    expect(capture.isCapturing()).toBe(false)
  })
})

describe('captureStreamsForMode', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('requests the mic with AEC enabled in mic mode', async () => {
    const getUserMedia = vi.fn(async () => ({}) as MediaStream)
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    const streams = await captureStreamsForMode('mic')
    expect(streams.displayStream).toBeNull()
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
  })
})

describe('captureSystemAudio', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('throws when the browser lacks getDisplayMedia', async () => {
    vi.stubGlobal('navigator', { mediaDevices: {} })
    await expect(captureSystemAudio()).rejects.toThrow(/not supported/)
  })
})
