/**
 * Offline render of the Clay Forest living soundscape, from code only: no recorded samples, no network, no
 * playback. Layers: a seamless forest bed, gentle wind, spatial birds with varied intervals, gain and pitch,
 * fern rustle, and a wing flap only where the scene has a wing gesture. The bed ducks smoothly during speech
 * and comes back after it. Sources are placed relative to the camera (x to the right, z ahead) for pan and
 * distance attenuation. The same input gives the same bytes.
 *
 *   node render.js <spec.json> <out dir>   writes soundscape.wav and cues.json
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BED_GAIN = 0.12;
const WIND_GAIN = 0.07;
const BIRD_GAIN = 0.22;
const FERN_GAIN = 0.05;
const WING_GAIN = 0.3;
const LOOP_CROSSFADE_S = 0.5;
const DUCK_ATTACK_S = 0.15;
const DUCK_RELEASE_S = 0.4;

function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function between(random, low, high) {
  return low + (high - low) * random();
}

function panGains(pan) {
  let angle = (pan + 1) * Math.PI / 4;
  return {
    left: Math.cos(angle),
    right: Math.sin(angle),
  };
}

/** Camera-relative placement: pan from the azimuth, gain from the distance (reference 3 m). */
function placement({ x, z }) {
  let distance = Math.hypot(x, z);
  return {
    pan: Math.max(-1, Math.min(1, x / Math.max(distance, 0.001))),
    attenuation: 1 / (1 + Math.max(0, distance - 3) / 3),
    distance,
  };
}

function rms(samples, from = 0, to = samples.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

function db(value) {
  return value > 0 ? 20 * Math.log10(value) : -Infinity;
}

function addMono(bus, source, start, gain, pan) {
  let { left, right } = panGains(pan);
  for (let i = 0; i < source.length; i++) {
    let at = start + i;
    if (at < 0 || at >= bus.left.length) continue;
    bus.left[at] += source[i] * gain * left;
    bus.right[at] += source[i] * gain * right;
  }
}

function forestBed(random, frames, rate) {
  let fade = Math.round(LOOP_CROSSFADE_S * rate);
  let raw = new Float32Array(frames + fade);
  let brown = 0;
  let low = 0;
  for (let i = 0; i < raw.length; i++) {
    brown = 0.995 * brown + 0.05 * (random() * 2 - 1);
    low += 0.08 * (brown - low);
    raw[i] = low;
  }
  // Seamless loop: the rendered tail fades into the head, so the last frame flows into the first.
  let bed = raw.slice(0, frames);
  for (let i = 0; i < fade && i < frames; i++) {
    let mix = i / fade;
    bed[i] = raw[i] * mix + raw[frames + i] * (1 - mix);
  }
  let level = rms(bed) || 1;
  return bed.map(value => value / level);
}

function wind(random, frames, rate) {
  let out = new Float32Array(frames);
  let low = 0;
  let phase = random() * Math.PI * 2;
  for (let i = 0; i < frames; i++) {
    let t = i / rate;
    let gust = 0.55 + 0.45 * Math.sin(2 * Math.PI * 0.08 * t + phase);
    low += (0.02 + 0.04 * gust) * ((random() * 2 - 1) - low);
    out[i] = low * gust;
  }
  let level = rms(out) || 1;
  return out.map(value => value / level);
}

function chirp(random, rate, pitch) {
  let syllables = 2 + Math.floor(random() * 3);
  let parts = [];
  for (let s = 0; s < syllables; s++) {
    let length = Math.round(between(random, 0.06, 0.12) * rate);
    let gap = Math.round(between(random, 0.02, 0.05) * rate);
    let from = pitch * between(random, 0.9, 1.05);
    let to = from * (random() < 0.5 ? 1.25 : 0.8);
    let phase = 0;
    let part = new Float32Array(length + gap);
    for (let i = 0; i < length; i++) {
      let progress = i / length;
      phase += 2 * Math.PI * (from + (to - from) * progress) / rate;
      part[i] = Math.sin(phase) * Math.sin(Math.PI * progress);
    }
    parts.push(part);
  }
  let total = parts.reduce((sum, part) => sum + part.length, 0);
  let out = new Float32Array(total);
  let offset = 0;
  for (let part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function noiseBurst(random, rate, seconds, smoothing) {
  let length = Math.round(seconds * rate);
  let out = new Float32Array(length);
  let low = 0;
  for (let i = 0; i < length; i++) {
    low += smoothing * ((random() * 2 - 1) - low);
    out[i] = low * Math.sin(Math.PI * i / length);
  }
  return out;
}

function defaultBirds(random, count = 3) {
  let birds = [];
  for (let index = 0; index < count; index++) {
    birds.push({
      id: `bird-${index + 1}`,
      x: between(random, -8, 8),
      z: between(random, 2, 14),
    });
  }
  return birds;
}

/** Smoothed ducking gain of the bed: full outside speech, `depth` inside, with attack and release. */
function duckingCurve(frames, rate, speech, depth) {
  let gain = new Float32Array(frames);
  let attack = 1 - Math.exp(-1 / (DUCK_ATTACK_S * rate));
  let release = 1 - Math.exp(-1 / (DUCK_RELEASE_S * rate));
  let current = 1;
  for (let i = 0; i < frames; i++) {
    let t = i / rate;
    let speaking = speech.some(window => t >= window.startS && t < window.endS);
    let target = speaking ? depth : 1;
    current += (target < current ? attack : release) * (target - current);
    gain[i] = current;
  }
  return gain;
}

export function renderSoundscape(spec) {
  let rate = spec.sampleRate ?? 22050;
  let frames = Math.round(spec.durationS * rate);
  let random = prng(spec.seed);
  let speech = spec.speech ?? [];
  let duckDb = spec.duckDb ?? 9;
  let events = [];
  let bus = () => ({
    left: new Float32Array(frames),
    right: new Float32Array(frames),
  });
  let beds = bus();
  let birds = bus();
  let foley = bus();

  addMono(beds, forestBed(random, frames, rate), 0, BED_GAIN, 0);
  let windSamples = wind(random, frames, rate);
  addMono(beds, windSamples, 0, WIND_GAIN, between(random, -0.3, 0.3));

  let sources = spec.birds?.length ? spec.birds : defaultBirds(random);
  sources.forEach((source, index) => {
    let place = placement(source);
    let basePitch = between(random, 2400, 4200);
    let t = between(random, 0.3, 2.5);
    while (t < spec.durationS - 0.4) {
      let pitch = basePitch * between(random, 0.97, 1.03);
      let gain = BIRD_GAIN * place.attenuation * between(random, 0.7, 1.0);
      addMono(birds, chirp(random, rate, pitch), Math.round(t * rate), gain, place.pan);
      events.push({
        layer: 'birds',
        source: source.id ?? `bird-${index + 1}`,
        atS: Number(t.toFixed(3)),
        pitchHz: Math.round(pitch),
        gain: Number(gain.toFixed(4)),
        pan: Number(place.pan.toFixed(3)),
      });
      t += between(random, 1.8, 5.5);
    }
  });

  let rustle = between(random, 1, 4);
  while (rustle < spec.durationS - 0.5) {
    let pan = between(random, -0.6, 0.6);
    addMono(foley, noiseBurst(random, rate, 0.3, 0.35), Math.round(rustle * rate), FERN_GAIN, pan);
    events.push({
      layer: 'fern',
      atS: Number(rustle.toFixed(3)),
      pan: Number(pan.toFixed(3)),
    });
    rustle += between(random, 4, 9);
  }

  // Wing flaps exist only where the scene has a wing gesture: no gesture, no wing cue.
  for (let gesture of spec.gestures ?? []) {
    for (let flap = 0; flap < 4; flap++) {
      let at = gesture.atS + flap / 9;
      addMono(foley, noiseBurst(random, rate, 0.04, 0.06), Math.round(at * rate), WING_GAIN, 0);
    }
    events.push({
      layer: 'wing',
      atS: gesture.atS,
      flaps: 4,
    });
  }

  let duck = duckingCurve(frames, rate, speech, 10 ** (-duckDb / 20));
  let left = new Float32Array(frames);
  let right = new Float32Array(frames);
  let bedMono = new Float32Array(frames);
  let peak = 0;
  for (let i = 0; i < frames; i++) {
    let bedLeft = beds.left[i] * duck[i];
    let bedRight = beds.right[i] * duck[i];
    bedMono[i] = (bedLeft + bedRight) / 2;
    left[i] = Math.tanh(bedLeft + birds.left[i] + foley.left[i]);
    right[i] = Math.tanh(bedRight + birds.right[i] + foley.right[i]);
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }

  let inside = [];
  let outside = [];
  let settle = Math.round(0.5 * rate);
  for (let i = 0; i < frames; i++) {
    let t = i / rate;
    let window = speech.find(item => t >= item.startS && t < item.endS);
    let near = speech.some(item => Math.abs(t - item.startS) < 0.5 || Math.abs(t - item.endS) < 0.5);
    if (window && i - Math.round(window.startS * rate) > settle) inside.push(bedMono[i]);
    else if (!window && !near) outside.push(bedMono[i]);
  }
  let measured = inside.length && outside.length ? {
    bedRmsSpeech: Number(rms(inside).toFixed(5)),
    bedRmsOutside: Number(rms(outside).toFixed(5)),
    reductionDb: Number((db(rms(outside)) - db(rms(inside))).toFixed(2)),
  } : null;
  return {
    rate,
    frames,
    left,
    right,
    cues: {
      format: 'clay-forest-cues/v1',
      provenance: 'synthesized by render.js from the seed; no recorded samples, no external service',
      sampleRate: rate,
      durationS: spec.durationS,
      seed: spec.seed,
      peak: Number(peak.toFixed(4)),
      layers: {
        bed: {
          loopCrossfadeS: LOOP_CROSSFADE_S,
        },
        birds: {
          sources: sources.length,
          chirps: events.filter(event => event.layer === 'birds').length,
        },
        fern: {
          bursts: events.filter(event => event.layer === 'fern').length,
        },
        wing: {
          cues: events.filter(event => event.layer === 'wing').length,
        },
      },
      ducking: {
        windows: speech.length,
        depthDb: duckDb,
        measured,
      },
      events,
    },
  };
}

export function wavBytes({ rate, frames, left, right }) {
  let header = Buffer.alloc(44);
  let dataBytes = frames * 4;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  let data = Buffer.alloc(dataBytes);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left[i])) * 32767), i * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, right[i])) * 32767), i * 4 + 2);
  }
  return Buffer.concat([
    header,
    data,
  ]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let [specFile, outDir] = process.argv.slice(2);
  let render = renderSoundscape(JSON.parse(fs.readFileSync(specFile, 'utf8')));
  let wav = wavBytes(render);
  fs.writeFileSync(path.join(outDir, 'soundscape.wav'), wav);
  fs.writeFileSync(path.join(outDir, 'cues.json'), `${JSON.stringify({
    ...render.cues,
    wavSha256: crypto.createHash('sha256').update(wav).digest('hex'),
  }, null, 2)}\n`);
}
