import { RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletCode from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?raw';
import rnnoiseWasmAsset from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?inline';
import rnnoiseSimdWasmAsset from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?inline';
import { AudioConfig, AudioDevice } from '../types';

export interface SeparatedAudioTracks {
  gameAudioTrack: MediaStreamTrack | null;
  micAudioTrack: MediaStreamTrack | null;
}

const NOISE_GATE_WORKLET_NAME = 'epoch-noise-gate';
const WASM_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3,
  2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

function decodeInlineWasmAsset(asset: string): ArrayBuffer | null {
  if (!asset.startsWith('data:')) return null;
  const commaIndex = asset.indexOf(',');
  if (commaIndex === -1) return null;
  const base64 = asset.slice(commaIndex + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

const NOISE_GATE_WORKLET_CODE = `
class EpochNoiseGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.thresholdDb = -42;
    this.currentGain = 1.0;
    this.isGateOpen = false;
    this.holdFramesRemaining = 0;
    this.openConfirmFrames = 0;
    this.meterFrames = 0;
    this.peakDb = -80;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (!data) return;
      if (typeof data.enabled === 'boolean') this.enabled = data.enabled;
      if (typeof data.thresholdDb === 'number') this.thresholdDb = data.thresholdDb;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    if (!input || input.length === 0) {
      for (let ch = 0; ch < output.length; ch++) {
        output[ch].fill(0);
      }
      return true;
    }

    const frameCount = output[0].length;
    const channelCount = input.length;

    let sumSq = 0;
    let totalSamples = 0;
    for (let ch = 0; ch < channelCount; ch++) {
      const inCh = input[ch];
      if (!inCh) continue;
      for (let i = 0; i < inCh.length; i++) {
        const s = inCh[i];
        sumSq += s * s;
      }
      totalSamples += inCh.length;
    }

    const rms = totalSamples > 0 ? Math.sqrt(sumSq / totalSamples) : 0;
    const db = Math.max(-80, Math.round(20 * Math.log10(Math.max(rms, 0.0001))));
    if (db > this.peakDb) this.peakDb = db;

    const holdSamples = Math.round(sampleRate * 0.12);
    const closeThresholdDb = this.thresholdDb - 4;
    // Require ~14ms sustained signal for borderline levels to reject short static/key clicks
    const requiredConfirmFrames = Math.max(1, Math.round((sampleRate * 0.014) / Math.max(1, frameCount)));
    const attackCoeff = Math.exp(-1 / Math.max(1, sampleRate * 0.006));
    const releaseCoeff = Math.exp(-1 / Math.max(1, sampleRate * 0.05));

    let targetGain = 1.0;
    if (this.enabled) {
      if (this.isGateOpen) {
        this.openConfirmFrames = 0;
        if (db >= closeThresholdDb) {
          this.holdFramesRemaining = holdSamples;
          targetGain = 1.0;
        } else if (this.holdFramesRemaining > 0) {
          this.holdFramesRemaining = Math.max(0, this.holdFramesRemaining - frameCount);
          targetGain = 1.0;
        } else {
          this.isGateOpen = false;
          targetGain = 0.0;
        }
      } else if (db >= this.thresholdDb) {
        // Clear voice transients (+6 dB over threshold) open immediately; borderline ripples must sustain
        if (db >= this.thresholdDb + 6) {
          this.openConfirmFrames = 0;
          this.holdFramesRemaining = holdSamples;
          this.isGateOpen = true;
          targetGain = 1.0;
        } else {
          this.openConfirmFrames++;
          if (this.openConfirmFrames >= requiredConfirmFrames) {
            this.openConfirmFrames = 0;
            this.holdFramesRemaining = holdSamples;
            this.isGateOpen = true;
            targetGain = 1.0;
          } else {
            targetGain = 0.0;
          }
        }
      } else {
        this.openConfirmFrames = 0;
        this.isGateOpen = false;
        targetGain = 0.0;
      }
    } else {
      this.openConfirmFrames = 0;
      this.isGateOpen = true;
      targetGain = 1.0;
    }

    const coeff = targetGain > this.currentGain ? attackCoeff : releaseCoeff;
    let g = this.currentGain;
    for (let i = 0; i < frameCount; i++) {
      g = targetGain + (g - targetGain) * coeff;
      for (let ch = 0; ch < output.length; ch++) {
        const srcCh = input[Math.min(ch, channelCount - 1)];
        output[ch][i] = srcCh ? srcCh[i] * g : 0;
      }
    }
    this.currentGain = g;

    this.meterFrames += frameCount;
    if (this.meterFrames >= Math.round(sampleRate * 0.04)) {
      this.meterFrames = 0;
      const reportedDb = this.peakDb;
      this.peakDb = -80;
      this.port.postMessage({
        db: reportedDb,
        isGateOpen: this.isGateOpen,
      });
    }

    return true;
  }
}
registerProcessor('${NOISE_GATE_WORKLET_NAME}', EpochNoiseGateProcessor);
`;

export class AudioMixerService {
  private audioContext: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSourceNode: MediaStreamAudioSourceNode | null = null;
  private micGainNode: GainNode | null = null;
  private micGateGainNode: GainNode | null = null;
  private micGateWorkletNode: AudioWorkletNode | null = null;
  private micRnnoiseNode: RnnoiseWorkletNode | null = null;
  private destinationNode: MediaStreamAudioDestinationNode | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micFilterNodes: AudioNode[] = [];
  private micCompressorNode: DynamicsCompressorNode | null = null;
  private rnnoiseWasmBuffer: ArrayBuffer | null = null;
  private levelIntervalId: number | null = null;
  private levelListeners: ((data: { level: number; isGateOpen: boolean; db: number }) => void)[] = [];
  private gameLevelListeners: ((data: { level: number; db: number }) => void)[] = [];

  private lastSpeechTime = 0;
  private currentGateOpen = true;
  private isInitializing = false;
  private liveGameTrackAvailable = false;

  private config: AudioConfig = {
    gameVolume: 1.0,
    micVolume: 1.0,
    micDeviceId: 'default',
    playbackDeviceId: 'default',
    audioSourceMode: 'system',
    isGameAudioMuted: false,
    isMicMuted: false,
    micNoiseSuppression: true,
    micEchoCancellation: true,
    noiseGateEnabled: true,
    noiseGateThresholdDb: -42,
    antiStaticFilter: true,
    audioBitrate: 256_000,
    audioSampleRate: 48_000,
    bypassAudioFilters: false,
  };

  constructor() {
    // Lazy audio context initialization on first interaction
  }

  public getConfig(): AudioConfig {
    return { ...this.config };
  }

  public setConfig(config: Partial<AudioConfig>): void {
    this.config = { ...this.config, ...config };
    this.setGameVolume(this.config.gameVolume);
    this.setMicVolume(this.config.micVolume);
    this.syncGateWorkletConfig();
  }

  public async getAvailableMicrophones(): Promise<AudioDevice[]> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = devices.filter(d => d.kind === 'audioinput');
      return audioInputs.map((d, index) => ({
        deviceId: d.deviceId,
        label: d.label || `Microphone ${index + 1}`,
      }));
    } catch (e) {
      console.warn('Could not enumerate audio devices:', e);
      return [{ deviceId: 'default', label: 'Default Microphone' }];
    }
  }

  public async getAvailableAudioOutputs(): Promise<AudioDevice[]> {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const audioOutputs = devices.filter(d => d.kind === 'audiooutput');
      const list: AudioDevice[] = [
        { deviceId: 'default', label: 'Default System Output (Speakers / Headphones)' },
      ];
      audioOutputs.forEach((d, index) => {
        if (d.deviceId && d.deviceId !== 'default') {
          list.push({
            deviceId: d.deviceId,
            label: d.label || `Output Device ${index + 1}`,
          });
        }
      });
      return list;
    } catch (e) {
      console.warn('Could not enumerate audio output devices:', e);
      return [{ deviceId: 'default', label: 'Default System Output' }];
    }
  }

  /**
   * Separates Window/System audio and Microphone audio cleanly before filtering:
   * - Window/System audio stays untouched as its own independent track (zero Web Audio DSP).
   * - Microphone audio is captured independently and filtered on its own Web Audio graph
   *   (85Hz high-pass, 13.5kHz high-shelf, vocal compressor, and audio-thread noise gate).
   */
  public async prepareAudioTracks(
    gameAudioTrack?: MediaStreamTrack | null,
    audioConfig?: Partial<AudioConfig>,
  ): Promise<SeparatedAudioTracks> {
    this.isInitializing = true;
    try {
      this.cleanup();

      if (audioConfig) {
        this.config = { ...this.config, ...audioConfig };
      }

      const hasLiveGameTrack = Boolean(
        gameAudioTrack && gameAudioTrack.kind === 'audio' && gameAudioTrack.readyState === 'live',
      );
      this.liveGameTrackAvailable = hasLiveGameTrack;
      // Keep the raw Window/System track wired when available so muting/unmuting
      // during capture is instantaneous with zero buffer restart.
      const outGameTrack = hasLiveGameTrack ? (gameAudioTrack || null) : null;

      if (this.config.isMicMuted) {
        return { gameAudioTrack: outGameTrack, micAudioTrack: null };
      }

      const outMicTrack = await this.initFilteredMicTrack();
      return {
        gameAudioTrack: outGameTrack,
        micAudioTrack: outMicTrack,
      };
    } finally {
      this.isInitializing = false;
    }
  }

  /**
   * Legacy single-track helper kept for WebM MediaRecorder fallback.
   * Prefers separated tracks via prepareAudioTracks() for Mp4RollingEncoder.
   */
  public async initAudioMixer(
    gameAudioTrack?: MediaStreamTrack | null,
    audioConfig?: Partial<AudioConfig>,
  ): Promise<MediaStreamTrack | null> {
    const { gameAudioTrack: gameTrack, micAudioTrack: micTrack } = await this.prepareAudioTracks(
      gameAudioTrack,
      audioConfig,
    );
    const activeGameTrack = this.config.isGameAudioMuted ? null : gameTrack;
    return activeGameTrack || micTrack || null;
  }

  private async initFilteredMicTrack(): Promise<MediaStreamTrack | null> {
    try {
      const useAiNoiseSuppression = this.config.micNoiseSuppression && !this.config.bypassAudioFilters;
      const useEchoCancellation = Boolean(this.config.micEchoCancellation && !this.config.bypassAudioFilters);
      const configuredRate = this.config.audioSampleRate || 48_000;
      const preferRnnoise = useAiNoiseSuppression && configuredRate === 48_000;
      const micConstraints: MediaTrackConstraints = {
        echoCancellation: useEchoCancellation,
        // Use full-band 48kHz RNNoise neural suppression when running at 48kHz;
        // fall back to Chromium WebRTC noiseSuppression for other sample rates.
        noiseSuppression: useAiNoiseSuppression && !preferRnnoise,
        autoGainControl: false,
      };
      if (this.config.micDeviceId && this.config.micDeviceId !== 'default') {
        micConstraints.deviceId = { exact: this.config.micDeviceId };
      }

      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: micConstraints,
        video: false,
      });

      const rawMicTrack = this.micStream.getAudioTracks()[0];
      if (!rawMicTrack || rawMicTrack.readyState !== 'live') {
        return null;
      }

      const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioContextClass) {
        return rawMicTrack;
      }

      const micTrackRate = rawMicTrack.getSettings()?.sampleRate;
      const targetSampleRate = configuredRate > 48_000
        ? (micTrackRate === 44_100 || micTrackRate === 48_000 ? micTrackRate : 48_000)
        : configuredRate;

      try {
        this.audioContext = new AudioContextClass({ sampleRate: targetSampleRate });
      } catch {
        this.audioContext = new AudioContextClass();
      }

      this.audioContext.onstatechange = () => {
        if (this.audioContext && this.audioContext.state === 'suspended' && !this.isInitializing) {
          void this.audioContext.resume().catch(() => undefined);
        }
      };

      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume();
      }
      if (this.audioContext.state !== 'running') {
        console.warn('Mic AudioContext is not running; using raw microphone track.');
        this.closeAudioContextOnly();
        return rawMicTrack;
      }

      this.destinationNode = this.audioContext.createMediaStreamDestination();
      this.destinationNode.channelCount = 2;
      this.destinationNode.channelCountMode = 'explicit';
      this.destinationNode.channelInterpretation = 'speakers';

      this.micSourceNode = this.audioContext.createMediaStreamSource(this.micStream);
      this.micGainNode = this.audioContext.createGain();
      this.micGainNode.channelCount = 2;
      this.micGainNode.channelCountMode = 'explicit';
      this.micGainNode.channelInterpretation = 'speakers';
      this.micGainNode.gain.value = this.config.isMicMuted ? 0 : this.config.micVolume;

      let lastMicNode: AudioNode = this.micSourceNode;

      // 1. Anti-Static & Multi-Stage Mains Hum Removal before AI/Gate so 50/60Hz harmonics never hold the gate open
      if (this.config.antiStaticFilter && !this.config.bypassAudioFilters) {
        lastMicNode = this.attachAntiStaticFilterChain(lastMicNode);
      }

      // 2. Neural RNNoise AI Noise Cancellation (removes keyboard typing, clicks, fans & static hiss)
      if (useAiNoiseSuppression) {
        lastMicNode = await this.attachRnnoiseNode(lastMicNode);
      }

      // 3. Place transparent voice leveler compressor after gate output (or directly before micGainNode)
      let postGateTarget: AudioNode = this.micGainNode;
      if (this.config.antiStaticFilter && !this.config.bypassAudioFilters) {
        this.micCompressorNode = this.audioContext.createDynamicsCompressor();
        this.micCompressorNode.threshold.value = -22;
        this.micCompressorNode.knee.value = 10;
        this.micCompressorNode.ratio.value = 3;
        this.micCompressorNode.attack.value = 0.004;
        this.micCompressorNode.release.value = 0.12;
        this.micCompressorNode.connect(this.micGainNode);
        postGateTarget = this.micCompressorNode;
      }

      // 4. Adaptive Noise Gate on the audio thread (pre-compressor, pre-gain)
      const gateAttached = await this.attachNoiseGate(lastMicNode, postGateTarget);
      if (!gateAttached) {
        this.micAnalyser = this.audioContext.createAnalyser();
        this.micAnalyser.fftSize = 256;
        this.micAnalyser.smoothingTimeConstant = 0.2;

        this.micGateGainNode = this.audioContext.createGain();
        this.micGateGainNode.gain.value = 1.0;
        this.currentGateOpen = true;
        this.lastSpeechTime = performance.now();

        lastMicNode.connect(this.micAnalyser);
        lastMicNode.connect(this.micGateGainNode);
        this.micGateGainNode.connect(postGateTarget);
        this.startFallbackLevelMonitoring();
      }

      this.micGainNode.connect(this.destinationNode);

      const processedTracks = this.destinationNode.stream.getAudioTracks();
      return processedTracks.length > 0 ? processedTracks[0] : rawMicTrack;
    } catch (micErr) {
      console.warn('Microphone permission not granted or device busy:', micErr);
      return null;
    }
  }

  private attachAntiStaticFilterChain(sourceNode: AudioNode): AudioNode {
    if (!this.audioContext) return sourceNode;

    const createHighPass = (frequency: number): BiquadFilterNode => {
      const node = this.audioContext!.createBiquadFilter();
      node.type = 'highpass';
      node.frequency.value = frequency;
      node.Q.value = 0.707;
      return node;
    };

    const createHumNotch = (frequency: number, gainDb: number): BiquadFilterNode => {
      const node = this.audioContext!.createBiquadFilter();
      node.type = 'peaking';
      node.frequency.value = frequency;
      node.Q.value = 10;
      node.gain.value = gainDb;
      return node;
    };

    // Cascaded 24 dB/oct high-pass at 100 Hz strongly cuts 50/60 Hz mains hum & desk rumble
    const hp1 = createHighPass(100);
    const hp2 = createHighPass(100);

    // Narrow harmonic attenuators for 50 Hz (100/150 Hz) and 60 Hz (120/180 Hz) ground-loop hum
    const notch100 = createHumNotch(100, -12);
    const notch120 = createHumNotch(120, -12);
    const notch150 = createHumNotch(150, -12);
    const notch180 = createHumNotch(180, -10);

    // Gentle high-shelf above 8 kHz to tame analog/USB preamp static hiss while keeping vocal clarity
    const highShelf = this.audioContext.createBiquadFilter();
    highShelf.type = 'highshelf';
    highShelf.frequency.value = 8000;
    highShelf.gain.value = -4.5;

    const chain: BiquadFilterNode[] = [hp1, hp2, notch100, notch120, notch150, notch180, highShelf];
    let prev: AudioNode = sourceNode;
    for (const node of chain) {
      prev.connect(node);
      this.micFilterNodes.push(node);
      prev = node;
    }
    return prev;
  }

  private async loadRnnoiseWasmBinary(): Promise<ArrayBuffer> {
    if (this.rnnoiseWasmBuffer) {
      return this.rnnoiseWasmBuffer;
    }
    const supportsSimd = typeof WebAssembly !== 'undefined' && WebAssembly.validate(WASM_SIMD_PROBE);
    const asset = supportsSimd ? rnnoiseSimdWasmAsset : rnnoiseWasmAsset;
    const decoded = decodeInlineWasmAsset(asset);
    if (decoded) {
      this.rnnoiseWasmBuffer = decoded;
      return decoded;
    }
    const resp = await fetch(asset);
    const buf = await resp.arrayBuffer();
    this.rnnoiseWasmBuffer = buf;
    return buf;
  }

  private async attachRnnoiseNode(sourceNode: AudioNode): Promise<AudioNode> {
    if (!this.audioContext || !this.audioContext.audioWorklet || this.audioContext.sampleRate !== 48_000) {
      return sourceNode;
    }

    let workletUrl: string | null = null;
    try {
      const wasmBinary = await this.loadRnnoiseWasmBinary();
      if (!this.audioContext) return sourceNode;

      const blob = new Blob([rnnoiseWorkletCode], { type: 'application/javascript' });
      workletUrl = URL.createObjectURL(blob);
      await this.audioContext.audioWorklet.addModule(workletUrl);

      if (!this.audioContext) return sourceNode;

      // Pass a fresh copy of wasmBinary because AudioWorklet constructor transfers/detaches buffers
      this.micRnnoiseNode = new RnnoiseWorkletNode(this.audioContext, {
        maxChannels: 2,
        wasmBinary: wasmBinary.slice(0),
      });
      sourceNode.connect(this.micRnnoiseNode);
      return this.micRnnoiseNode;
    } catch (err) {
      console.warn('RNNoise AudioWorklet unavailable, continuing without neural suppressor:', err);
      this.micRnnoiseNode = null;
      return sourceNode;
    } finally {
      if (workletUrl) {
        URL.revokeObjectURL(workletUrl);
      }
    }
  }

  private async attachNoiseGate(lastMicNode: AudioNode, targetNode: AudioNode): Promise<boolean> {
    if (!this.audioContext || !this.micGainNode || !this.audioContext.audioWorklet) {
      return false;
    }

    let workletUrl: string | null = null;
    try {
      const blob = new Blob([NOISE_GATE_WORKLET_CODE], { type: 'application/javascript' });
      workletUrl = URL.createObjectURL(blob);
      await this.audioContext.audioWorklet.addModule(workletUrl);

      if (!this.audioContext || !this.micGainNode) return false;

      this.micGateWorkletNode = new AudioWorkletNode(this.audioContext, NOISE_GATE_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });

      this.syncGateWorkletConfig();

      this.micGateWorkletNode.port.onmessage = (event) => {
        const data = event.data as { db?: number; isGateOpen?: boolean } | undefined;
        if (!data || typeof data.db !== 'number') return;
        this.currentGateOpen = this.config.isMicMuted ? false : Boolean(data.isGateOpen);
        if (this.levelListeners.length === 0) return;

        if (this.config.isMicMuted) {
          this.levelListeners.forEach(fn => fn({ level: 0, isGateOpen: false, db: -80 }));
          return;
        }

        const normalized = Math.min(1, Math.max(0, (data.db + 60) / 60));
        const payload = {
          level: normalized,
          isGateOpen: this.currentGateOpen,
          db: data.db,
        };
        this.levelListeners.forEach(fn => fn(payload));
      };

      lastMicNode.connect(this.micGateWorkletNode);
      this.micGateWorkletNode.connect(targetNode);
      return true;
    } catch (err) {
      console.warn('AudioWorklet noise gate unavailable, using fallback gate:', err);
      this.micGateWorkletNode = null;
      return false;
    } finally {
      if (workletUrl) {
        URL.revokeObjectURL(workletUrl);
      }
    }
  }

  private syncGateWorkletConfig(): void {
    const gateActive = Boolean(this.config.noiseGateEnabled && !this.config.bypassAudioFilters);
    const thresholdDb = this.config.noiseGateThresholdDb ?? -42;
    if (this.micGateWorkletNode) {
      this.micGateWorkletNode.port.postMessage({
        enabled: gateActive,
        thresholdDb,
      });
    }
    if (!gateActive && this.micGateGainNode && this.audioContext) {
      this.micGateGainNode.gain.setTargetAtTime(1.0, this.audioContext.currentTime, 0.01);
    }
  }

  public setGameVolume(volume: number): void {
    this.config.gameVolume = Math.max(0, Math.min(1, volume));
  }

  public setGameAudioMuted(muted: boolean): void {
    this.config.isGameAudioMuted = muted;
    if (muted) {
      this.reportGameAudioLevel(-80);
    }
  }

  public setMicVolume(volume: number): void {
    this.config.micVolume = Math.max(0, Math.min(1, volume));
    if (this.micGainNode && this.audioContext) {
      const targetGain = this.config.isMicMuted ? 0 : this.config.micVolume;
      this.micGainNode.gain.setValueAtTime(targetGain, this.audioContext.currentTime);
    }
  }

  public setMicMuted(muted: boolean): void {
    this.config.isMicMuted = muted;
    this.setMicVolume(this.config.micVolume);
    if (muted && this.levelListeners.length > 0) {
      this.levelListeners.forEach(fn => fn({ level: 0, isGateOpen: false, db: -80 }));
    }
  }

  public hasLiveMic(): boolean {
    return Boolean(this.micStream && this.micStream.getAudioTracks().some(t => t.readyState === 'live'));
  }

  public hasLiveGameTrack(): boolean {
    return this.liveGameTrackAvailable;
  }

  public reportGameAudioLevel(db: number): void {
    if (this.gameLevelListeners.length === 0) return;
    const clampedDb = Math.max(-80, Math.min(0, Math.round(db)));
    const normalized = this.config.isGameAudioMuted
      ? 0
      : Math.min(1, Math.max(0, (clampedDb + 60) / 60));
    const payload = {
      level: normalized,
      db: this.config.isGameAudioMuted ? -80 : clampedDb,
    };
    this.gameLevelListeners.forEach(fn => fn(payload));
  }

  public onGameLevelChange(callback: (data: { level: number; db: number }) => void): () => void {
    this.gameLevelListeners.push(callback);
    return () => {
      this.gameLevelListeners = this.gameLevelListeners.filter(l => l !== callback);
    };
  }

  public setMicNoiseSuppression(enabled: boolean): void {
    this.config.micNoiseSuppression = enabled;
  }

  public setMicEchoCancellation(enabled: boolean): void {
    this.config.micEchoCancellation = enabled;
  }

  public setNoiseGateEnabled(enabled: boolean): void {
    this.config.noiseGateEnabled = enabled;
    this.syncGateWorkletConfig();
  }

  public setNoiseGateThreshold(thresholdDb: number): void {
    this.config.noiseGateThresholdDb = thresholdDb;
    this.syncGateWorkletConfig();
  }

  public setAudioSourceMode(mode: 'system' | 'window'): void {
    this.config.audioSourceMode = mode;
  }

  public async setMicDevice(deviceId: string, gameTrack?: MediaStreamTrack | null): Promise<void> {
    this.config.micDeviceId = deviceId;
    await this.initAudioMixer(gameTrack, this.config);
  }

  public onMicLevelChange(callback: (data: { level: number; isGateOpen: boolean; db: number }) => void): () => void {
    this.levelListeners.push(callback);
    return () => {
      this.levelListeners = this.levelListeners.filter(l => l !== callback);
    };
  }

  private startFallbackLevelMonitoring(): void {
    if (!this.micAnalyser) return;
    const timeDomainData = new Uint8Array(this.micAnalyser.fftSize);

    const update = () => {
      if (!this.micAnalyser || !this.audioContext) return;

      this.micAnalyser.getByteTimeDomainData(timeDomainData);
      let sumSq = 0;
      for (let i = 0; i < timeDomainData.length; i++) {
        const sample = (timeDomainData[i] - 128) / 128;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / timeDomainData.length);
      const currentDb = Math.max(-80, Math.round(20 * Math.log10(Math.max(rms, 0.0001))));
      const normalized = Math.min(1, Math.max(0, (currentDb + 60) / 60));

      const gateActive = Boolean(this.config.noiseGateEnabled && !this.config.bypassAudioFilters);
      if (gateActive && this.micGateGainNode) {
        const thresholdDb = this.config.noiseGateThresholdDb ?? -42;
        const now = performance.now();

        if (currentDb >= thresholdDb) {
          this.lastSpeechTime = now;
          if (!this.currentGateOpen) {
            this.currentGateOpen = true;
            this.micGateGainNode.gain.setTargetAtTime(1.0, this.audioContext.currentTime, 0.01);
          }
        } else {
          const holdTimeMs = 120;
          if (now - this.lastSpeechTime > holdTimeMs && this.currentGateOpen) {
            this.currentGateOpen = false;
            this.micGateGainNode.gain.setTargetAtTime(0.0, this.audioContext.currentTime, 0.045);
          }
        }
      } else {
        this.currentGateOpen = true;
        if (this.micGateGainNode) {
          this.micGateGainNode.gain.setTargetAtTime(1.0, this.audioContext.currentTime, 0.01);
        }
      }

      if (this.levelListeners.length > 0) {
        const payload = {
          level: normalized,
          isGateOpen: this.currentGateOpen,
          db: currentDb,
        };
        this.levelListeners.forEach(fn => fn(payload));
      }
    };

    this.levelIntervalId = window.setInterval(update, 25);
  }

  private closeAudioContextOnly(): void {
    if (this.micRnnoiseNode) {
      try {
        this.micRnnoiseNode.destroy();
      } catch {
        // ignore
      }
    }

    const nodes: Array<AudioNode | null> = [
      this.micSourceNode,
      ...this.micFilterNodes,
      this.micRnnoiseNode,
      this.micCompressorNode,
      this.micGateWorkletNode,
      this.micGateGainNode,
      this.micAnalyser,
      this.micGainNode,
      this.destinationNode,
    ];
    nodes.forEach(node => {
      if (!node) return;
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    });

    if (this.micGateWorkletNode) {
      this.micGateWorkletNode.port.onmessage = null;
    }

    if (this.audioContext && this.audioContext.state !== 'closed') {
      this.audioContext.onstatechange = null;
      try {
        void this.audioContext.close();
      } catch {
        // ignore
      }
    }
    this.audioContext = null;
    this.micSourceNode = null;
    this.micFilterNodes = [];
    this.micRnnoiseNode = null;
    this.micGainNode = null;
    this.micGateGainNode = null;
    this.micGateWorkletNode = null;
    this.destinationNode = null;
    this.micAnalyser = null;
    this.micCompressorNode = null;
  }

  public cleanup(): void {
    if (this.levelIntervalId !== null) {
      clearInterval(this.levelIntervalId);
      this.levelIntervalId = null;
    }
    this.liveGameTrackAvailable = false;
    this.closeAudioContextOnly();
    if (this.micStream) {
      this.micStream.getTracks().forEach(t => t.stop());
      this.micStream = null;
    }
    if (this.levelListeners.length > 0) {
      this.levelListeners.forEach(fn => fn({ level: 0, isGateOpen: true, db: -80 }));
    }
    if (this.gameLevelListeners.length > 0) {
      this.gameLevelListeners.forEach(fn => fn({ level: 0, db: -80 }));
    }
  }
}

export const audioMixer = new AudioMixerService();
