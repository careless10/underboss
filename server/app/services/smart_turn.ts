import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferenceSession, Tensor } from 'onnxruntime-node'

/**
 * Smart Turn v3.2 (pipecat-ai/smart-turn, BSD-2): says whether he has finished his turn, from
 * the sound of the last 8 s of it. An ~8 MB int8 ONNX model (Whisper Tiny encoder + linear
 * head), fetched by `node bin/get-smart-turn.mjs` into storage/models/.
 *
 * This file matches the official inference.py exactly: keep the last 8 s (zero-padded at the
 * start), Whisper log-mel features as `WhisperFeatureExtractor(chunk_length=8)` makes them with
 * do_normalize, then the model's sigmoid output; > 0.5 means the turn is complete. The feature
 * extractor is a pure TypeScript port of transformers' NumPy path, checked against it to < 1e-3.
 *
 * No Adonis imports on purpose, so scripts and tests can load it with plain Node.
 */

export const SAMPLE_RATE = 16000
export const SECONDS = 8
export const N_SAMPLES = SAMPLE_RATE * SECONDS // 128000
const N_FFT = 400
const HOP = 160
export const N_MELS = 80
// The STFT gives N_SAMPLES / HOP + 1 = 801 frames; transformers drops the last one.
export const N_FRAMES = N_SAMPLES / HOP // 800
/** Shape of whisperLogMel's output: row-major [N_MELS][N_FRAMES], as NumPy's (80, 800). */
export const LOG_MEL_DIMS = [N_MELS, N_FRAMES] as const

// The fp32 model by default: the int8 one swung by 0.17 (median) on inaudible changes to the same
// clip, the fp32 one by 0.001, and it was as fast here (~16 ms warm) and a little more accurate.
export const MODEL_NAME = 'smart-turn-v3.2-gpu.onnx'
/**
 * "Finished" only above this (the model's own cut is 0.5). Cutting him off mid-thought is the costly
 * mistake; a missed "finished" only waits for his pause setting. SMART_TURN_THRESHOLD overrides it.
 * Tune from the `smart turn: checked` log lines of his real turns.
 */
export const THRESHOLD = 0.8
const threshold = () => {
  const v = Number(process.env.SMART_TURN_THRESHOLD)
  return Number.isFinite(v) && v > 0 && v < 1 ? v : THRESHOLD
}

// ---------- audio prep ----------

/** The official truncate_audio_to_last_n_seconds: keep the last 8 s, zero-pad at the START so speech sits at the end. */
export function prepareAudio(pcm: Float32Array): Float32Array {
  if (pcm.length === N_SAMPLES) return pcm
  if (pcm.length > N_SAMPLES) return pcm.slice(pcm.length - N_SAMPLES)
  const out = new Float32Array(N_SAMPLES)
  out.set(pcm, N_SAMPLES - pcm.length)
  return out
}

// ---------- Whisper log-mel ----------

/**
 * Whisper log-mel features, the same as transformers' WhisperFeatureExtractor(chunk_length=8)
 * called with padding='max_length', max_length=128000, truncation=True, do_normalize=True.
 *
 * Like the extractor itself, longer input keeps its first 8 s and shorter input is padded with
 * zeros at the END (normalised over the real part only). Smart Turn calls prepareAudio first, so
 * the extractor always sees exactly 8 s and normalises over the leading zeros too, as the
 * reference does.
 */
export function whisperLogMel(pcm16k: Float32Array): Float32Array {
  const realLen = Math.min(pcm16k.length, N_SAMPLES)
  const f32 = Math.fround

  // do_normalize: (x - mean) / sqrt(var + 1e-7) over the real samples, in float32 with NumPy's
  // pairwise sums. Done in float64 instead, 1-ulp sample differences moved the quiet mel bins by
  // ~1e-5, and the int8 model's output can swing by 0.2 on changes that small.
  const raw = pcm16k.length === realLen ? pcm16k : pcm16k.subarray(0, realLen)
  const mean = realLen ? f32(pairwiseSum32(raw, 0, realLen) / realLen) : 0
  const sq = new Float32Array(realLen)
  for (let i = 0; i < realLen; i++) {
    const d = f32(raw[i] - mean)
    sq[i] = d * d // Float32Array storage rounds like NumPy's float32 multiply
  }
  const variance = realLen ? f32(pairwiseSum32(sq, 0, realLen) / realLen) : 0
  const std = f32(Math.sqrt(f32(variance + f32(1e-7))))
  const x = new Float32Array(N_SAMPLES) // padding stays 0 (the extractor's padding_value)
  for (let i = 0; i < realLen; i++) x[i] = f32(raw[i] - mean) / std

  // center=True: reflect-pad n_fft/2 on both sides (NumPy 'reflect' does not repeat the edge).
  const half = N_FFT / 2
  const padded = new Float64Array(N_SAMPLES + N_FFT)
  for (let i = 0; i < N_SAMPLES; i++) padded[half + i] = x[i]
  for (let j = 1; j <= half; j++) {
    padded[half - j] = x[j]
    padded[half + N_SAMPLES - 1 + j] = x[N_SAMPLES - 1 - j]
  }

  const { window, filters } = tables()
  const nBins = N_FFT / 2 + 1
  const logSpec = new Float32Array(N_MELS * N_FRAMES)
  const power = new Float64Array(nBins * 2) // two frames at a time
  const re = new Float64Array(N_FFT)
  const im = new Float64Array(N_FFT)
  const outRe = new Float64Array(N_FFT)
  const outIm = new Float64Array(N_FFT)

  // Two real frames per complex FFT (one as the real part, one as the imaginary part).
  for (let f = 0; f < N_FRAMES; f += 2) {
    const a = f * HOP
    const b = (f + 1) * HOP
    for (let n = 0; n < N_FFT; n++) {
      re[n] = padded[a + n] * window[n]
      im[n] = padded[b + n] * window[n]
    }
    fft400.transform(re, im, outRe, outIm)
    for (let k = 0; k < nBins; k++) {
      const nk = (N_FFT - k) % N_FFT
      const zr = outRe[k]
      const zi = outIm[k]
      const wr = outRe[nk]
      const wi = outIm[nk]
      // The reference stores the STFT as complex64, so round each part to float32 before squaring.
      const ar = Math.fround((zr + wr) / 2)
      const ai = Math.fround((zi - wi) / 2)
      const br = Math.fround((zi + wi) / 2)
      const bi = Math.fround((wr - zr) / 2)
      power[k] = ar * ar + ai * ai
      power[nBins + k] = br * br + bi * bi
    }
    for (let m = 0; m < N_MELS; m++) {
      const { start, weights } = filters[m]
      let sa = 0
      let sb = 0
      let k = start
      for (const w of weights) {
        sa += w * power[k]
        sb += w * power[nBins + k]
        k++
      }
      // mel_floor 1e-10, then log10, stored as float32 like the reference.
      logSpec[m * N_FRAMES + f] = Math.log10(Math.max(1e-10, sa))
      logSpec[m * N_FRAMES + f + 1] = Math.log10(Math.max(1e-10, sb))
    }
  }

  // Dynamic range: nothing more than 8 (log10 units) below the loudest value, then (x + 4) / 4.
  let max = -Infinity
  for (const v of logSpec) if (v > max) max = v
  const floor = Math.fround(max - 8)
  for (let i = 0; i < logSpec.length; i++) {
    logSpec[i] = Math.fround(Math.max(logSpec[i], floor) + 4) / 4
  }
  return logSpec
}

/**
 * NumPy's float32 add.reduce (pairwise_sum in loops_utils.h.src): blocks of up to 128 summed
 * with 8 accumulators, larger runs split in two at a multiple of 8. Every add rounds to float32.
 */
function pairwiseSum32(a: Float32Array, start: number, n: number): number {
  const f32 = Math.fround
  if (n < 8) {
    let res = 0
    for (let i = 0; i < n; i++) res = f32(res + a[start + i])
    return res
  }
  if (n <= 128) {
    let r0 = a[start]
    let r1 = a[start + 1]
    let r2 = a[start + 2]
    let r3 = a[start + 3]
    let r4 = a[start + 4]
    let r5 = a[start + 5]
    let r6 = a[start + 6]
    let r7 = a[start + 7]
    let i = 8
    for (; i < n - (n % 8); i += 8) {
      const at = start + i
      r0 = f32(r0 + a[at])
      r1 = f32(r1 + a[at + 1])
      r2 = f32(r2 + a[at + 2])
      r3 = f32(r3 + a[at + 3])
      r4 = f32(r4 + a[at + 4])
      r5 = f32(r5 + a[at + 5])
      r6 = f32(r6 + a[at + 6])
      r7 = f32(r7 + a[at + 7])
    }
    let res = f32(f32(f32(r0 + r1) + f32(r2 + r3)) + f32(f32(r4 + r5) + f32(r6 + r7)))
    for (; i < n; i++) res = f32(res + a[start + i])
    return res
  }
  let n2 = Math.floor(n / 2)
  n2 -= n2 % 8
  return f32(pairwiseSum32(a, start, n2) + pairwiseSum32(a, start + n2, n - n2))
}

type MelFilter = { start: number; weights: Float64Array }
let cachedTables: { window: Float64Array; filters: MelFilter[] } | null = null

function tables() {
  if (cachedTables) return cachedTables
  // Periodic Hann, as window_function(400, 'hann'): np.hanning(401)[:-1], NumPy's own formula.
  const window = new Float64Array(N_FFT)
  for (let j = 0; j < N_FFT; j++)
    window[j] = 0.5 + 0.5 * Math.cos((Math.PI * (2 * j - N_FFT)) / N_FFT)

  // mel_filter_bank(201, 80, 0, 8000, 16000, norm='slaney', mel_scale='slaney'), kept sparse.
  const nBins = N_FFT / 2 + 1
  const melMax = hertzToMel(8000)
  const filterFreqs = new Float64Array(N_MELS + 2)
  const step = melMax / (N_MELS + 1)
  for (let i = 0; i < N_MELS + 2; i++)
    filterFreqs[i] = melToHertz(i === N_MELS + 1 ? melMax : i * step)
  const fftFreqs = new Float64Array(nBins)
  for (let i = 0; i < nBins; i++) fftFreqs[i] = i === nBins - 1 ? 8000 : i * (8000 / (nBins - 1))

  const filters: MelFilter[] = []
  for (let m = 0; m < N_MELS; m++) {
    const enorm = 2 / (filterFreqs[m + 2] - filterFreqs[m])
    const row = new Float64Array(nBins)
    for (let i = 0; i < nBins; i++) {
      const down = -(filterFreqs[m] - fftFreqs[i]) / (filterFreqs[m + 1] - filterFreqs[m])
      const up = (filterFreqs[m + 2] - fftFreqs[i]) / (filterFreqs[m + 2] - filterFreqs[m + 1])
      row[i] = Math.max(0, Math.min(down, up)) * enorm
    }
    let start = 0
    while (start < nBins && row[start] === 0) start++
    let end = nBins
    while (end > start && row[end - 1] === 0) end--
    filters.push({ start, weights: row.slice(start, end) })
  }
  cachedTables = { window, filters }
  return cachedTables
}

// Slaney mel scale: linear below 1 kHz, logarithmic above (librosa / transformers).
function hertzToMel(freq: number) {
  if (freq < 1000) return (3 * freq) / 200
  return 15 + Math.log(freq / 1000) * (27 / Math.log(6.4))
}

function melToHertz(mel: number) {
  if (mel < 15) return (200 * mel) / 3
  return 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15))
}

/**
 * Mixed-radix complex FFT (kissfft's recursive layout with its generic butterfly), because
 * Whisper's n_fft is 400, not a power of two. 400 = 4 * 4 * 5 * 5.
 */
class MixedRadixFft {
  readonly n: number
  readonly factors: number[] = []
  readonly twRe: Float64Array
  readonly twIm: Float64Array
  readonly scratchRe: Float64Array
  readonly scratchIm: Float64Array

  constructor(n: number) {
    this.n = n
    this.twRe = new Float64Array(n)
    this.twIm = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const phase = (-2 * Math.PI * i) / n
      this.twRe[i] = Math.cos(phase)
      this.twIm[i] = Math.sin(phase)
    }
    // Same factor order as kissfft: 4s, then 2s, then odd numbers.
    let rest = n
    let p = 4
    const sqrt = Math.floor(Math.sqrt(n))
    let maxP = 1
    do {
      while (rest % p) {
        p = p === 4 ? 2 : p === 2 ? 3 : p + 2
        if (p > sqrt) p = rest
      }
      rest /= p
      this.factors.push(p, rest)
      maxP = Math.max(maxP, p)
    } while (rest > 1)
    this.scratchRe = new Float64Array(maxP)
    this.scratchIm = new Float64Array(maxP)
  }

  transform(inRe: Float64Array, inIm: Float64Array, outRe: Float64Array, outIm: Float64Array) {
    this.work(outRe, outIm, 0, inRe, inIm, 0, 1, 0)
  }

  private work(
    outRe: Float64Array,
    outIm: Float64Array,
    o: number,
    inRe: Float64Array,
    inIm: Float64Array,
    i: number,
    fstride: number,
    fi: number
  ) {
    const p = this.factors[fi]
    const m = this.factors[fi + 1]
    const end = o + p * m
    if (m === 1) {
      for (let k = o; k < end; k++, i += fstride) {
        outRe[k] = inRe[i]
        outIm[k] = inIm[i]
      }
    } else {
      for (let k = o; k < end; k += m, i += fstride)
        this.work(outRe, outIm, k, inRe, inIm, i, fstride * p, fi + 2)
    }
    this.butterfly(outRe, outIm, o, fstride, m, p)
  }

  private butterfly(
    re: Float64Array,
    im: Float64Array,
    o: number,
    fstride: number,
    m: number,
    p: number
  ) {
    const { n, twRe, twIm, scratchRe: sr, scratchIm: si } = this
    for (let u = 0; u < m; u++) {
      for (let q1 = 0, k = u; q1 < p; q1++, k += m) {
        sr[q1] = re[o + k]
        si[q1] = im[o + k]
      }
      for (let q1 = 0, k = u; q1 < p; q1++, k += m) {
        let accRe = sr[0]
        let accIm = si[0]
        let tw = 0
        for (let q = 1; q < p; q++) {
          tw += fstride * k
          if (tw >= n) tw -= n
          accRe += sr[q] * twRe[tw] - si[q] * twIm[tw]
          accIm += sr[q] * twIm[tw] + si[q] * twRe[tw]
        }
        re[o + k] = accRe
        im[o + k] = accIm
      }
    }
  }
}

const fft400 = new MixedRadixFft(N_FFT)

// ---------- the model ----------

type Ort = typeof import('onnxruntime-node')
let loading: Promise<{ ort: Ort; session: InferenceSession }> | null = null
let broken: Error | null = null

/**
 * storage/models/<MODEL_NAME> in the voice-bridge folder, found from this file (dev or build).
 * SMART_TURN_MODEL overrides it: a path, or just a file name in storage/models/ (for example
 * smart-turn-v3.2-gpu.onnx, the fp32 model, which is far steadier than the int8 one).
 */
export function modelPath() {
  const override = process.env.SMART_TURN_MODEL
  if (override && override.includes(path.sep)) return override
  let dir = path.dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'coordinator', 'VOICE_COORDINATOR.md'))) break
    dir = path.dirname(dir)
  }
  return path.join(dir, 'storage', 'models', override || MODEL_NAME)
}

let runtime: boolean | null = null

/**
 * onnxruntime-node 1.31 ships no darwin-x64 binary, and an Intel (Rosetta) Node can't load the
 * arm64 one, so look for this platform's binding before promising anything.
 */
export function smartTurnRuntimeAvailable() {
  if (runtime === null) {
    try {
      const main = createRequire(import.meta.url).resolve('onnxruntime-node') // .../dist/index.js
      const binding = path.join(
        path.dirname(main),
        '..',
        'bin',
        'napi-v6',
        process.platform,
        process.arch,
        'onnxruntime_binding.node'
      )
      runtime = fs.existsSync(binding)
    } catch {
      runtime = false
    }
  }
  return runtime
}

/**
 * False when the model isn't downloaded, this Node can't run it, or it failed to load: callers
 * then use their old end-of-turn rule.
 */
export function smartTurnAvailable() {
  return !broken && smartTurnRuntimeAvailable() && fs.existsSync(modelPath())
}

function session() {
  if (loading) return loading
  loading = (async () => {
    // Loaded on first use, so the native addon costs nothing for a bridge that never asks.
    const mod = await import('onnxruntime-node')
    const ort = ((mod as { default?: Ort }).default ?? mod) as Ort
    // The session options of the official inference.py.
    const s = await ort.InferenceSession.create(modelPath(), {
      executionMode: 'sequential',
      interOpNumThreads: 1,
      graphOptimizationLevel: 'all',
    })
    return { ort, session: s }
  })()
  // A model that won't load stays off until restart, so callers fall back instead of retrying.
  loading.catch((e: Error) => {
    broken = e
    loading = null
  })
  return loading
}

/** Probability that the turn in `pcm16k` (16 kHz mono, the whole turn so far) is finished. */
export async function smartTurn(
  pcm16k: Float32Array
): Promise<{ probability: number; complete: boolean; ms: number }> {
  const t0 = performance.now()
  const features = whisperLogMel(prepareAudio(pcm16k))
  const { ort, session: s } = await session()
  const input: Tensor = new ort.Tensor('float32', features, [1, N_MELS, N_FRAMES])
  const out = await s.run({ input_features: input })
  const probability = Number((out[s.outputNames[0]].data as Float32Array)[0])
  return { probability, complete: probability > threshold(), ms: performance.now() - t0 }
}

// ---------- WAV helpers ----------

/**
 * Read a WAV file: 16-bit PCM or 32-bit float (plain or WAVE_FORMAT_EXTENSIBLE), downmixed to
 * mono. Walks the chunks by their sizes and skips unknown ones, since Apple's AVAudioRecorder
 * writes JUNK and FLLR chunks around fmt; a data size of 0 or past the end means "what's there".
 */
export function parseWav(buf: Uint8Array): {
  pcm: Float32Array
  sampleRate: number
  channels: number
} {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const tag = (at: number) => String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3])
  if (buf.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file')

  let format = 0
  let channels = 0
  let sampleRate = 0
  let bits = 0
  let data: { start: number; end: number } | null = null
  let at = 12
  while (at + 8 <= buf.length) {
    const id = tag(at)
    const size = view.getUint32(at + 4, true)
    const body = at + 8
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) throw new Error('WAV fmt chunk is too short')
      format = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in the first two bytes of its sub-format GUID.
      if (format === 0xfffe && size >= 40 && body + 26 <= buf.length)
        format = view.getUint16(body + 24, true)
    } else if (id === 'data') {
      const end = size === 0 || body + size > buf.length ? buf.length : body + size
      data = { start: body, end }
      // Audio runs to the end of the file: nothing after it can be a chunk header.
      if (format || end === buf.length) break
    }
    at = body + size + (size & 1) // chunks are padded to an even size
  }
  if (!format) throw new Error('WAV has no fmt chunk')
  if (!data) throw new Error('WAV has no data chunk')
  if (!channels || !sampleRate) throw new Error('WAV fmt chunk is invalid')

  const isInt16 = format === 1 && bits === 16
  const isFloat32 = format === 3 && bits === 32
  if (!isInt16 && !isFloat32)
    throw new Error(
      `Unsupported WAV format ${format}, ${bits}-bit (need 16-bit PCM or 32-bit float)`
    )
  const bytesPerSample = bits / 8
  const frameBytes = bytesPerSample * channels
  const frames = Math.floor((data.end - data.start) / frameBytes)
  const pcm = new Float32Array(frames)
  for (let f = 0; f < frames; f++) {
    let sum = 0
    for (let c = 0; c < channels; c++) {
      const pos = data.start + f * frameBytes + c * bytesPerSample
      sum += isInt16 ? view.getInt16(pos, true) / 32768 : view.getFloat32(pos, true)
    }
    pcm[f] = sum / channels
  }
  return { pcm, sampleRate, channels }
}

/**
 * Resample to 16 kHz with a Kaiser-windowed sinc (beta 5 like scipy's resample_poly, 12 zero
 * crossings), cut off at 15/16 of the lower Nyquist: flat to ~6.5 kHz, and 44.1/48 kHz input
 * doesn't alias into the model's 0–8 kHz band. Exact rational phases (16000 / gcd), so 24k, 44.1k
 * and 48k each need only a small kernel table.
 */
export function resampleTo16k(pcm: Float32Array, rate: number): Float32Array {
  if (rate === SAMPLE_RATE) return pcm
  if (!Number.isInteger(rate) || rate <= 0) throw new Error(`Bad sample rate ${rate}`)
  const g = gcd(rate, SAMPLE_RATE)
  const up = SAMPLE_RATE / g // output samples per `down` input samples
  const down = rate / g
  const fc = 0.5 * Math.min(1, SAMPLE_RATE / rate) * (15 / 16) // cycles per input sample
  const half = Math.ceil(12 / (2 * fc)) // taps either side, in input samples
  const taps = 2 * half
  const beta = 5
  const i0Beta = besselI0(beta)

  // One normalised kernel per output phase: output j sits at input position j * down / up.
  const kernels = new Float64Array(up * taps)
  for (let p = 0; p < up; p++) {
    const frac = p / up
    let sum = 0
    for (let t = 0; t < taps; t++) {
      const d = frac - (t - half + 1) // distance from the output position to input sample base + t - half + 1
      const x = 2 * fc * d
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
      const r = d / half
      const w = Math.abs(r) < 1 ? besselI0(beta * Math.sqrt(1 - r * r)) / i0Beta : 0
      const v = sinc * w
      kernels[p * taps + t] = v
      sum += v
    }
    for (let t = 0; t < taps; t++) kernels[p * taps + t] /= sum // unity gain at DC
  }

  const outLen = Math.floor((pcm.length * up) / down)
  const out = new Float32Array(outLen)
  for (let j = 0; j < outLen; j++) {
    const pos = j * down
    const base = Math.floor(pos / up)
    const k = (pos % up) * taps
    const first = base - half + 1
    let acc = 0
    if (first >= 0 && first + taps <= pcm.length) {
      for (let t = 0; t < taps; t++) acc += kernels[k + t] * pcm[first + t]
    } else {
      for (let t = 0; t < taps; t++) {
        const n = first + t
        if (n >= 0 && n < pcm.length) acc += kernels[k + t] * pcm[n]
      }
    }
    out[j] = acc
  }
  return out
}

// Modified Bessel function of the first kind, order 0 (for the Kaiser window).
function besselI0(x: number) {
  let sum = 1
  let term = 1
  for (let k = 1; k < 50 && term > 1e-12 * sum; k++) {
    term *= (x / (2 * k)) ** 2
    sum += term
  }
  return sum
}

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b]
  return a
}

export function concatPcm(parts: Float32Array[]): Float32Array {
  let length = 0
  for (const p of parts) length += p.length
  const out = new Float32Array(length)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** 16 kHz mono 16-bit WAV. Scaled by 32768 so parseWav(encodeWav16k(x)) gives x back for 16-bit audio. */
export function encodeWav16k(pcm: Float32Array): Buffer<ArrayBuffer> {
  const dataBytes = pcm.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  let at = 44
  for (const s of pcm) {
    const v = Math.round(s * 32768)
    buf.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, at)
    at += 2
  }
  return buf
}
