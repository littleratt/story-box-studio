"use strict";
// Turns any recording into an MP3 for the box. Used by the Studio (index.html) and the family page
// (record.html), so a story sounds the same whoever recorded it. Needs lamejs to be loaded first.
//
// Mono, 44.1 kHz, 64 kbps: clear for voices, small files, and what the box plays best.
const SOUND_RATE = 44100, SOUND_KBPS = 64;
const VOICE_LEVEL = 0.158;  // average level of the voice, 16 dB below the maximum
const MAX_GAIN = 16;        // quiet recordings get louder, but not endlessly: that would only add hiss
const CEILING = 0.89;       // nothing gets louder than this

// Looks at the sound in slices of 50 ms and finds the voice: how loud it is, where it starts and ends.
// A bump or a cough is only a few slices, so it hardly counts. That's why the loudest moment isn't used.
function findVoice(data, rate) {
  const slice = Math.round(rate / 20), n = Math.ceil(data.length / slice);
  const level = new Float32Array(n);
  let peak = 0;
  for (let k = 0; k < n; k++) {
    let sum = 0;
    const end = Math.min((k + 1) * slice, data.length);
    for (let i = k * slice; i < end; i++) {
      const v = Math.abs(data[i]);
      if (v > peak) peak = v;
      sum += v * v;
    }
    level[k] = Math.sqrt(sum / (end - k * slice));
  }
  if (peak < 0.001) throw Object.assign(new Error('The recording is silent. Check that the microphone is allowed and working.'), { silent: true });

  const at = (list, part) => list[Math.min(list.length - 1, Math.floor(list.length * part))];
  const sorted = Float32Array.from(level).sort();
  const noise = at(sorted, 0.1);  // the quietest tenth: the room between the words
  let sounds = sorted.filter((v) => v > Math.max(noise * 3, 0.001));
  if (sounds.length < 10) sounds = sorted;
  const loud = at(sounds, 0.8);
  let sum = 0, count = 0;
  for (const v of sounds) if (v > loud * 0.25 && v < loud * 2) { sum += v * v; count++; }
  const voice = count ? Math.sqrt(sum / count) : loud;

  // Cut the silence at both ends, but keep whispers (up to 30 dB quieter than the voice) and 0.3 s of pause.
  const quiet = Math.min(Math.max(noise * 1.8, voice * 0.03, 0.0005), voice * 0.1);
  let a = 0, b = n - 1;
  while (a < b && level[a] < quiet) a++;
  while (b > a && level[b] < quiet) b--;
  const pad = Math.round(0.3 * rate);
  return { voice, from: Math.max(0, a * slice - pad), to: Math.min(data.length, (b + 1) * slice + pad) };
}

// How much to turn down around loud moments, one value per millisecond. It starts turning down
// a few milliseconds early and lets go slowly, so it can't be heard working.
function loudMoments(data, from, to, gain, step) {
  const n = Math.ceil((to - from) / step) + 1, LOOK = 5;
  const need = new Float32Array(n).fill(1);
  for (let k = 0; k < n; k++) {
    let p = 0;
    const end = Math.min(from + (k + 1) * step, to);
    for (let i = from + k * step; i < end; i++) { const v = Math.abs(data[i]); if (v > p) p = v; }
    if (p * gain > CEILING) need[k] = CEILING / (p * gain);
  }
  const low = new Float32Array(n);
  for (let k = 0, last = 1; k < n; k++) {
    let m = 1;
    for (let j = Math.max(0, k - 2 * LOOK); j <= Math.min(n - 1, k + 2 * LOOK); j++) if (need[j] < m) m = need[j];
    last = low[k] = Math.min(m, last + 0.008);
  }
  const smooth = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, k - LOOK); j <= Math.min(n - 1, k + LOOK); j++) { s += low[j]; c++; }
    smooth[k] = s / c;
  }
  return smooth;
}

// blob -> { blob: the MP3, secs }. onProgress(text, 0...1) is called along the way.
async function toMp3(blob, onProgress) {
  onProgress('Reading the sound…', 0);
  const ac = new (window.AudioContext || window.webkitAudioContext)();
  let decoded;
  try { decoded = await ac.decodeAudioData(await blob.arrayBuffer()); }
  finally { ac.close(); }

  // Mix down to one channel at 44.1 kHz.
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * SOUND_RATE), SOUND_RATE);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const data = (await off.startRendering()).getChannelData(0);

  const { voice, from, to } = findVoice(data, SOUND_RATE);
  const gain = Math.min(VOICE_LEVEL / voice, MAX_GAIN);
  const STEP = 44;  // samples, about 1 ms
  const down = loudMoments(data, from, to, gain, STEP);

  const enc = new lamejs.Mp3Encoder(1, SOUND_RATE, SOUND_KBPS);
  const BLOCK = 1152 * 16, pcm = new Int16Array(BLOCK), parts = [];
  const add = (out) => { if (out.length) parts.push(new Uint8Array(out.buffer, out.byteOffset, out.length).slice()); };
  for (let i = from, n = 0; i < to; i += BLOCK, n++) {
    const end = Math.min(i + BLOCK, to);
    for (let j = i; j < end; j++) {
      const p = (j - from) / STEP, k = Math.floor(p);
      const d = down[k] + (down[Math.min(k + 1, down.length - 1)] - down[k]) * (p - k);
      const v = Math.max(-CEILING, Math.min(CEILING, data[j] * gain * d));
      pcm[j - i] = v * 32767;
    }
    add(enc.encodeBuffer(pcm.subarray(0, end - i)));
    if (n % 20 === 0) { onProgress('Making the MP3…', (i - from) / (to - from)); await new Promise((r) => setTimeout(r, 0)); }
  }
  add(enc.flush());
  return { blob: new Blob(parts, { type: 'audio/mpeg' }), secs: (to - from) / SOUND_RATE };
}
