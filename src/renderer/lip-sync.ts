type Sample = (now: number) => number;

// Web Speech has no audio stream. Anchor the estimate to each reported word.
// Use UTF-16 offsets throughout to match SpeechSynthesisEvent.charIndex.
export function textMotion(text: string) {
  let index = 0;
  let since = 0;
  return {
    seek(charIndex = index) {
      index = Math.max(0, Math.min(text.length, charIndex));
      since = performance.now();
    },
    sample(now: number) {
      while (index < text.length) {
        const char = text[index];
        const vowel = /[aeiouyаеёиоуыэюя]/i.test(char);
        const duration = /[.!?…]/.test(char) ? 230 : /[,;:—]/.test(char) ? 135 : vowel ? 90 : 55;
        if (now - since < duration) {
          if (!/[\p{L}\p{N}]/u.test(char)) return 0;
          if (/[bmpбмпьъ]/i.test(char)) return 0.05;
          return vowel ? 0.77 : 0.34;
        }
        since += duration;
        index++;
      }
      return 0;
    },
  };
}

export function audioMotion(analyser: AnalyserNode, fallback: Sample): Sample {
  const samples = new Float32Array(analyser.fftSize);
  let previous: number | undefined;
  let level = 0;
  let failed = false;
  return now => {
    if (failed) return fallback(now);
    try {
      analyser.getFloatTimeDomainData(samples);
    } catch {
      // A broken analyser must never abort otherwise working audio playback.
      failed = true;
      return fallback(now);
    }
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const rms = Math.sqrt(energy / samples.length);
    // Ignore residual noise and compress the range of quiet vs loud syllables.
    const target = Math.min(1, Math.sqrt(Math.max(0, rms - 0.008) * 5));
    const elapsed = previous === undefined ? 33 : Math.max(0, now - previous);
    previous = now;
    level += (target - level) * (1 - Math.exp(-elapsed / (target > level ? 22 : 55)));
    return level < 0.025 ? 0 : level;
  };
}

// The audio owner may be hidden while the OBS window is visible. Electron can
// suspend animation frames in that case, so sample at ~30 Hz during playback.
export function animateMouth(sample: Sample, emit: (value: number) => void) {
  let value = 0;
  function step() {
    const next = sample(performance.now());
    if (Math.abs(next - value) > 0.02 || (next === 0 && value !== 0)) {
      value = next;
      emit(value);
    }
  }
  step();
  const timer = setInterval(step, 34);
  return () => {
    clearInterval(timer);
    if (value) emit(0);
  };
}
