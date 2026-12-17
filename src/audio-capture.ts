// Browser audio-capture pipeline for the Scribe recording layer.
//
// Browser-only and React-free: it owns `getUserMedia` (+ optional
// `getDisplayMedia`), a Web Audio `AudioContext`/`ScriptProcessorNode` tap, and
// converts each captured Float32 buffer to PCM16, emitting the bytes via an
// `onChunk` callback. It contains NO wire-protocol logic — the caller (the
// {@link ScribeRecorder}) pipes each chunk into the phase-15 WS client's
// `sendAudio`.
//
// Ported from the capture helpers proven in superscribe-web (mic-only uses
// `getUserMedia`; mic+system adds tab/window audio via `getDisplayMedia` and
// mixes both into a single mono PCM stream). The `AudioContext` is opened at
// {@link STT_SAMPLE_RATE} so the browser resamples for us — no manual
// downsampling.

import { STT_SAMPLE_RATE, floatToPcm16 } from './audio'

/** How the browser captures audio for a recording session. */
export type AudioCaptureMode = 'mic' | 'mic+system'

/** Default ScriptProcessor buffer size (frames) — the proven superscribe-web value. */
export const DEFAULT_AUDIO_BUFFER_SIZE = 4096

export const SYSTEM_AUDIO_CANCELLED =
  'Screen share cancelled — pick a tab or window and enable audio sharing.'
export const SYSTEM_AUDIO_MISSING =
  'No audio in the shared source — in Chrome, check "Share tab audio" or share a tab that is playing audio.'

/** The raw `MediaStream`s captured for a session; tracks must be stopped on teardown. */
export interface CapturedStreams {
  micStream: MediaStream
  /** Present when the mode is `mic+system`. */
  displayStream: MediaStream | null
}

/** The live Web Audio graph tapping the captured streams into a mono processor. */
export interface PcmCapturePipeline {
  audioContext: AudioContext
  processor: ScriptProcessorNode
  streams: CapturedStreams
}

/** Request the microphone for a mic+system session (AEC off — the remote leg is in the display stream). */
export async function captureMicrophone(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: true,
    },
  })
}

/**
 * Prompt Chrome's display picker for tab/window/screen capture. Video is
 * required by the API but discarded immediately; only the audio track is kept.
 * Throws a friendly error when the user cancels ({@link SYSTEM_AUDIO_CANCELLED})
 * or the shared source has no audio ({@link SYSTEM_AUDIO_MISSING}).
 */
export async function captureSystemAudio(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('System audio capture is not supported in this browser.')
  }

  let displayStream: MediaStream
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: true,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      throw new Error(SYSTEM_AUDIO_CANCELLED)
    }
    throw error
  }

  for (const track of displayStream.getVideoTracks()) {
    track.stop()
    displayStream.removeTrack(track)
  }

  if (displayStream.getAudioTracks().length === 0) {
    displayStream.getTracks().forEach(track => track.stop())
    throw new Error(SYSTEM_AUDIO_MISSING)
  }

  return displayStream
}

/** Acquire the stream(s) for the requested capture mode. */
export async function captureStreamsForMode(mode: AudioCaptureMode): Promise<CapturedStreams> {
  if (mode === 'mic') {
    const micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    })
    return { micStream, displayStream: null }
  }

  const [micStream, displayStream] = await Promise.all([captureMicrophone(), captureSystemAudio()])
  return { micStream, displayStream }
}

/** Wire mic (+ optional system) streams into a mono `ScriptProcessor` tap. */
export function createPcmCapturePipeline(
  streams: CapturedStreams,
  bufferSize: number
): PcmCapturePipeline {
  const audioContext = new AudioContext({ sampleRate: STT_SAMPLE_RATE })
  const processor = audioContext.createScriptProcessor(bufferSize, 1, 1)
  const mixer = audioContext.createGain()

  const micSource = audioContext.createMediaStreamSource(streams.micStream)
  micSource.connect(mixer)

  if (streams.displayStream) {
    const systemSource = audioContext.createMediaStreamSource(streams.displayStream)
    systemSource.connect(mixer)
  }

  mixer.connect(processor)
  processor.connect(audioContext.destination)

  return { audioContext, processor, streams }
}

/** The audio-clock surface of an `AudioContext` used to time a captured chunk. */
export interface AudioClockLike {
  readonly currentTime?: number
  readonly outputLatency?: number
  getOutputTimestamp?: () => { contextTime?: number; performanceTime?: number }
}

/** The `performance` surface used to anchor audio-clock times to wall clock. */
export interface PerformanceLike {
  readonly timeOrigin?: number
  now(): number
}

/** Past this disagreement (ms) with the main-thread estimate, the audio-clock estimate is distrusted. */
const AUDIO_CLOCK_SANITY_MS = 1000

/**
 * Estimate the wall-clock time (epoch ms) of the FIRST sample of a chunk of
 * `frames` frames that the capture tap has just delivered.
 *
 * Preferred: the audio clock. `getOutputTimestamp()` correlates the
 * `AudioContext` timeline with the `performance` timeline, so the chunk's first
 * frame (`currentTime - frames / sampleRate` in context time) maps to
 * `performanceTime + (firstFrame - contextTime)` on the performance timeline,
 * less `outputLatency` (the correlation is to play-out, the capture tap renders
 * ahead of it). Its age (`performance.now()` minus that) is subtracted from
 * `Date.now()`: anchoring on `Date.now()` rather than `performance.timeOrigin`
 * keeps the result on the real wall clock even when the monotonic performance
 * clock has drifted from it (e.g. across a system sleep). Fallback (no audio
 * clock, or it disagrees with the chunk duration by more than 1 s):
 * `Date.now()` minus the chunk duration.
 */
export function estimateChunkCaptureTime(
  audioClock: AudioClockLike | null | undefined,
  frames: number,
  sampleRate: number,
  perf: PerformanceLike | null = globalThis.performance ?? null
): number {
  const durationMs = sampleRate > 0 ? (frames / sampleRate) * 1000 : 0
  return Date.now() - firstFrameAgeMs(audioClock, durationMs, sampleRate, perf)
}

/**
 * How long ago (ms) the chunk's first frame was captured. The audio clock gives
 * it precisely; without it (or when it disagrees by more than 1 s) it is the
 * chunk duration.
 */
function firstFrameAgeMs(
  audioClock: AudioClockLike | null | undefined,
  durationMs: number,
  sampleRate: number,
  perf: PerformanceLike | null
): number {
  if (
    !perf ||
    typeof perf.now !== 'function' ||
    typeof audioClock?.getOutputTimestamp !== 'function' ||
    typeof audioClock.currentTime !== 'number' ||
    !(sampleRate > 0)
  ) {
    return durationMs
  }
  try {
    const { contextTime, performanceTime } = audioClock.getOutputTimestamp()
    if (
      typeof contextTime !== 'number' ||
      typeof performanceTime !== 'number' ||
      !(performanceTime > 0)
    ) {
      return durationMs
    }
    const latency = audioClock.outputLatency
    const outputLatencyMs =
      typeof latency === 'number' && latency > 0 && Number.isFinite(latency) ? latency * 1000 : 0
    const firstFrameContextTime = audioClock.currentTime - durationMs / 1000
    // The first frame on the performance timeline, then its age relative to now.
    const firstFramePerfMs =
      performanceTime + (firstFrameContextTime - contextTime) * 1000 - outputLatencyMs
    const age = perf.now() - firstFramePerfMs
    return Number.isFinite(age) && age >= 0 && Math.abs(age - durationMs) <= AUDIO_CLOCK_SANITY_MS
      ? age
      : durationMs
  } catch {
    return durationMs
  }
}

/** Stop every track on the captured streams. */
export function stopCapturedStreams(streams: CapturedStreams | null): void {
  if (!streams) {
    return
  }
  streams.micStream.getTracks().forEach(track => track.stop())
  streams.displayStream?.getTracks().forEach(track => track.stop())
}

/** The subset of {@link AudioCapture} the {@link ScribeRecorder} depends on (a test seam). */
export interface AudioCaptureLike {
  start(): Promise<void>
  stop(): void
  isCapturing(): boolean
}

/** Per-chunk metadata passed to {@link AudioCaptureOptions.onChunk}. */
export interface AudioChunkInfo {
  /** Estimated wall-clock time (epoch ms) of the chunk's first sample ({@link estimateChunkCaptureTime}). */
  capturedAt: number
}

export interface AudioCaptureOptions {
  /** Invoked with each PCM16 chunk (`ArrayBuffer`) produced by the mic tap, plus its capture time. */
  onChunk: (pcm16: ArrayBuffer, info?: AudioChunkInfo) => void
  /** Capture mode. Defaults to `'mic'`. */
  mode?: AudioCaptureMode
  /** ScriptProcessor buffer size (frames). Defaults to {@link DEFAULT_AUDIO_BUFFER_SIZE}. */
  bufferSize?: number

  // --- test / runtime seams (default to the DOM implementations above) ---
  /** Acquire the capture streams. Defaults to {@link captureStreamsForMode}. */
  captureStreams?: (mode: AudioCaptureMode) => Promise<CapturedStreams>
  /** Build the Web Audio graph. Defaults to {@link createPcmCapturePipeline}. */
  createPipeline?: (streams: CapturedStreams, bufferSize: number) => PcmCapturePipeline
  /** Stop the captured streams. Defaults to {@link stopCapturedStreams}. */
  stopStreams?: (streams: CapturedStreams | null) => void
}

/**
 * The browser microphone → PCM16 capture pipeline as a small lifecycle object:
 * `start()` acquires the mic (+ optional system audio) and begins emitting
 * PCM16 chunks via `onChunk`; `stop()` tears the graph down and releases the
 * mic. Re-`start()`-able (used to resume after a pause).
 */
export class AudioCapture implements AudioCaptureLike {
  private readonly onChunk: (pcm16: ArrayBuffer, info?: AudioChunkInfo) => void
  private readonly mode: AudioCaptureMode
  private readonly bufferSize: number
  private readonly captureStreams: (mode: AudioCaptureMode) => Promise<CapturedStreams>
  private readonly createPipeline: (
    streams: CapturedStreams,
    bufferSize: number
  ) => PcmCapturePipeline
  private readonly stopStreams: (streams: CapturedStreams | null) => void

  private pipeline: PcmCapturePipeline | null = null
  private streams: CapturedStreams | null = null
  private capturing = false

  constructor(opts: AudioCaptureOptions) {
    if (typeof opts?.onChunk !== 'function') {
      throw new Error('onChunk is required')
    }
    this.onChunk = opts.onChunk
    this.mode = opts.mode ?? 'mic'
    this.bufferSize = opts.bufferSize ?? DEFAULT_AUDIO_BUFFER_SIZE
    this.captureStreams = opts.captureStreams ?? captureStreamsForMode
    this.createPipeline = opts.createPipeline ?? createPcmCapturePipeline
    this.stopStreams = opts.stopStreams ?? stopCapturedStreams
  }

  isCapturing(): boolean {
    return this.capturing
  }

  /** Acquire the mic and start emitting PCM16 chunks. No-op if already capturing. */
  async start(): Promise<void> {
    if (this.capturing) {
      return
    }
    const streams = await this.captureStreams(this.mode)
    this.streams = streams
    let pipeline: PcmCapturePipeline
    try {
      pipeline = this.createPipeline(streams, this.bufferSize)
    } catch (error) {
      // The audio graph failed to build — release the mic we just acquired.
      this.stopStreams(streams)
      this.streams = null
      throw error
    }
    this.pipeline = pipeline
    pipeline.processor.onaudioprocess = event => {
      const channel = event.inputBuffer.getChannelData(0)
      const sampleRate =
        event.inputBuffer.sampleRate || pipeline.audioContext.sampleRate || STT_SAMPLE_RATE
      const capturedAt = estimateChunkCaptureTime(pipeline.audioContext, channel.length, sampleRate)
      this.onChunk(floatToPcm16(channel), { capturedAt })
    }
    this.capturing = true
  }

  /** Stop the tap and release the mic (+ optional system) streams. */
  stop(): void {
    if (this.pipeline) {
      this.pipeline.processor.onaudioprocess = null
      try {
        this.pipeline.processor.disconnect()
      } catch {
        // ignore — teardown proceeds regardless.
      }
      void Promise.resolve(this.pipeline.audioContext.close()).catch(() => undefined)
      this.pipeline = null
    }
    this.stopStreams(this.streams)
    this.streams = null
    this.capturing = false
  }
}
