import { animateMouth, audioMotion, textMotion } from './lip-sync';

export interface TtsSpeakPayload { id: string; text: string; engine: 'webspeech' | 'silero' | 'openai' | 'elevenlabs'; audio?: string; mime?: string; voice?: string; language?: string; volume?: number; outputDeviceId?: string }
export interface LipSyncPublisher { send(payload: { type: string; payload: unknown }): void }
type SinkAudioContext = AudioContext & { setSinkId?: (id: string) => Promise<void> };
type SinkAudioElement = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };

export function selectSystemVoice(voices: SpeechSynthesisVoice[], selected: string | undefined, language: string) {
  const exact = selected ? voices.find(v => v.voiceURI === selected || v.name === selected) : undefined;
  const compatible = voices.find(v => v.lang.toLowerCase() === language.toLowerCase()) || voices.find(v => v.lang.split('-')[0] === language.split('-')[0]);
  return { voice: exact || compatible, missing: Boolean(selected && !exact) };
}

class AudioPlayer {
  private ctx?: SinkAudioContext;
  private analyser?: AnalyserNode;
  private audio?: SinkAudioElement;
  private generation = 0;
  private lastSinkId = '';

  constructor(private warn: (message: string) => void) {}

  private initGraph(outputDeviceId: string) {
    if (this.audio) return;
    this.audio = new Audio();
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      try {
        // Keep one AudioContext for the whole session; repeated contexts hit
        // Chromium's hardware-context limit during long TTS queues.
        this.ctx = new AudioCtx();
        // A media source connected to Web Audio uses the context's destination.
        // Keep the element route when only the element supports output selection.
        if (outputDeviceId && !this.ctx.setSinkId && typeof this.audio.setSinkId === 'function') {
          void this.ctx.close(); this.ctx = undefined; return;
        }
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        const source = this.ctx.createMediaElementSource(this.audio);
        source.connect(this.analyser);
        this.analyser.connect(this.ctx.destination);
      } catch {
        // A media element already connected to a failed graph cannot play directly.
        void this.ctx?.close().catch(() => {});
        this.ctx = undefined;
        this.analyser = undefined;
        this.audio = new Audio();
      }
    }
  }

  async play(src: string, payload: TtsSpeakPayload, onStarted: (analyser?: AnalyserNode) => void, onEnded: () => void, onError: (error: string) => void) {
    this.stop();
    const generation = this.generation;
    this.initGraph(payload.outputDeviceId || '');
    if (!this.audio) {
      onError('Аудиоплеер недоступен.');
      return;
    }
    this.audio.volume = Math.max(0, Math.min(1, payload.volume ?? 1));
    const desiredSink = payload.outputDeviceId || '';
    const sink = this.ctx?.setSinkId ? this.ctx : typeof this.audio.setSinkId === 'function' ? this.audio : undefined;
    if (desiredSink || this.lastSinkId) {
      if (!sink) {
        if (desiredSink) this.warn('Выбор аудиовыхода недоступен: используется системное устройство.');
      } else {
        try {
          await sink.setSinkId!(desiredSink);
          this.lastSinkId = desiredSink;
        } catch {
          if (generation !== this.generation) return;
          try { await sink.setSinkId!(''); this.lastSinkId = ''; }
          catch { onError('Аудиовыход недоступен. Выберите системное устройство.'); return; }
          this.warn('Выбранный аудиовыход недоступен: используется системное устройство.');
        }
      }
    }
    if (generation !== this.generation) return;
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    this.audio.src = src;
    this.audio.onended = () => {
      if (generation !== this.generation) return;
      this.stop();
      onEnded();
    };
    this.audio.onerror = () => {
      if (generation !== this.generation) return;
      this.stop();
      onError('Не удалось воспроизвести аудио.');
    };
    try {
      await this.audio.play();
      if (generation !== this.generation) return;
      onStarted(this.analyser);
    } catch {
      if (generation !== this.generation) return;
      this.stop();
      onError('Воспроизведение заблокировано или аудиоустройство недоступно.');
    }
  }

  stop() {
    this.generation++;
    if (this.audio) {
      this.audio.onended = null;
      this.audio.onerror = null;
      try { this.audio.pause(); } catch { /* noop */ }
      this.audio.removeAttribute('src');
    }
  }

  dispose() {
    this.stop();
    if (this.ctx) { try { void this.ctx.close(); } catch { /* noop */ } }
    this.ctx = undefined;
    this.audio = undefined;
    this.analyser = undefined;
    this.lastSinkId = '';
  }
}

export class TtsClient {
  private audioPlayer: AudioPlayer;
  private stopMotion?: () => void;
  private current: { id: string; text: string; isUtterance: boolean } | null = null;

  constructor(private publisher: LipSyncPublisher, private options: { onWarning?: (message: string) => void } = {}) {
    this.audioPlayer = new AudioPlayer(message => this.warn(message));
  }

  init() {
    // Voice discovery is owned by the form; avoid overwriting its event listener.
  }

  speak(payload: TtsSpeakPayload) {
    this.cancel();
    const current = { id: payload.id, text: payload.text, isUtterance: !payload.audio };
    this.current = current;
    const motion = textMotion(payload.text);
    const startMotion = (analyser?: AnalyserNode) => {
      if (this.current !== current || this.stopMotion || payload.volume === 0) return;
      motion.seek();
      this.stopMotion = animateMouth(analyser ? audioMotion(analyser, motion.sample) : motion.sample,
        value => this.publisher.send({ type: 'lipsync', payload: { value } }));
    };
    if (payload.audio) {
      const src = `data:${payload.mime ?? 'audio/mpeg'};base64,${payload.audio}`;
      void this.audioPlayer.play(
        src, payload,
        analyser => { this.started(current); startMotion(analyser); },
        () => this.finish(current),
        (error) => this.finish(current, error),
      );
    } else {
      if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') { this.finish(current, 'Системный синтез речи недоступен.'); return; }
      const utterance = new SpeechSynthesisUtterance(payload.text);
      utterance.lang = payload.language || 'ru-RU';
      utterance.volume = Math.max(0, Math.min(1, payload.volume ?? 1));
      const { voice, missing } = selectSystemVoice(window.speechSynthesis.getVoices(), payload.voice, utterance.lang);
      if (voice) utterance.voice = voice;
      if (missing) this.warn('Сохранённый системный голос не найден: выбран доступный голос указанного языка.');
      utterance.onstart = () => { this.started(current); startMotion(); };
      utterance.onboundary = event => {
        if (this.current === current && this.stopMotion) motion.seek(event.charIndex);
      };
      utterance.onpause = () => { if (this.current === current) this.stopMouth(); };
      utterance.onresume = () => startMotion();
      utterance.onend = () => this.finish(current);
      utterance.onerror = () => this.finish(current, 'Системный синтез речи завершился с ошибкой.');
      try {
        window.speechSynthesis.speak(utterance);
      } catch {
        this.finish(current, 'Не удалось запустить системный синтез речи.');
      }
    }
  }

  cancel() {
    if (!this.current) return;
    const current = this.current;
    this.current = null;
    this.audioPlayer.stop();
    this.stopMouth();
    if (current.isUtterance && 'speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch { /* noop */ }
    }
    this.publisher.send({ type: 'tts_done', payload: { text: current.text, id: current.id } });
  }

  dispose() {
    this.cancel();
    this.audioPlayer.dispose();
    this.stopMouth();
  }

  private stopMouth() {
    this.stopMotion?.();
    this.stopMotion = undefined;
  }

  private warn(message: string) { this.options.onWarning?.(message); this.publisher.send({ type: 'player_warning', payload: { message } }); }
  private started(current: NonNullable<TtsClient['current']>) { if (this.current === current) this.publisher.send({ type: 'tts_started', payload: { text: current.text, id: current.id } }); }
  private finish(current: NonNullable<TtsClient['current']>, error?: string) {
    if (this.current !== current) return;
    this.current = null;
    this.audioPlayer.stop();
    this.stopMouth();
    this.publisher.send({ type: 'tts_done', payload: { text: current.text, id: current.id, ...(error ? { error } : {}) } });
  }
}
