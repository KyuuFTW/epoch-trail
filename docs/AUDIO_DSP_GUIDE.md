# Epoch Trail — Audio DSP & Noise Filtering Guide

This document details the dual-track audio capture and microphone DSP pipeline in **Epoch Trail**, explaining how system audio and voice are isolated, how static, mains hum, keyboard typing, and headset feedback are suppressed, and how the Web Audio / AudioWorklet graph is structured.

---

## 1. Design Challenges in PC Gaming Audio

1. **Mains & Ground-Loop Harmonics (50 Hz / 60 Hz)**:
   - Unshielded 3.5 mm front-panel jacks, TRRS headset splitters, and USB ground loops inject AC mains hum not only at 50/60 Hz, but strongly across their 2nd and 3rd harmonics (**100 Hz, 120 Hz, 150 Hz, 180 Hz**). A shallow 80–85 Hz high-pass filter alone passes these harmonics unattenuated, keeping noise gates stuck open.
2. **Preamp Static & Mid/High Hiss (2–8+ kHz)**:
   - Analog headset preamps and USB dongles introduce broadband thermal hiss across the 2–12 kHz range.
3. **Transient Mechanical Keyboard Typing & Clicks**:
   - Standard WebRTC stationary noise suppression targets steady fan/AC hum and struggles with sharp, short-duration keystroke transients. Similarly, naive RMS noise gates open immediately on single 2.7 ms audio quanta and hold open for 100+ ms on every keypress.
4. **Paired Headset Crosstalk & Acoustic Bleed**:
   - Headsets combining headphones and a boom mic on a shared TRRS cable or open earcup leak game/voice output back into the microphone capsule. When mixed back onto the loopback game track, this produces echo/feedback unless Acoustic Echo Cancellation (AEC) is applied to the mic input.
5. **Preventing WebRTC Processing on Desktop Loopback Audio**:
   - Calling `getDisplayMedia({ audio: true })` without disabling WebRTC audio constraints allows Chromium's audio processor to downmix stereo WASAPI loopback to mono and apply Automatic Gain Control (AGC), causing unexpected volume jumps on quiet Windows audio.

---

## 2. Separated Dual-Track Audio Architecture

`AudioMixerService.prepareAudioTracks()` isolates Windows/Game loopback from Microphone DSP so system audio remains bit-transparent while voice receives dedicated cleanup:

```mermaid
graph LR
    WinAudio["Windows WASAPI Loopback<br/>(AEC/NS/AGC = false, Stereo)"] --> GameRing["Mp4RollingEncoder gameRing<br/>(Zero Web Audio DSP)"]
    GameRing --> GameM4A[".game.m4a Companion"]

    MicRaw["Microphone Input<br/>(AEC toggleable, AGC = false)"] --> AntiStatic["Anti-Static & Hum EQ<br/>24dB/oct 100Hz HPF +<br/>100/120/150/180Hz Notches + 8kHz Shelf"]
    AntiStatic --> RNNoise["Neural RNNoise AudioWorklet<br/>(48 kHz SIMD WASM)"]
    RNNoise --> Gate["EpochNoiseGateProcessor Worklet<br/>(4 dB Hysteresis + 14 ms Transient Reject)"]
    Gate --> Comp["Voice Leveler Compressor<br/>(-22 dB, 3:1)"]
    Comp --> MicGain["Mic Volume Gain"]
    MicGain --> MicRing["Mp4RollingEncoder micRing"]
    MicRing --> MicM4A[".mic.m4a Companion"]

    GameM4A --> OfflineMix["mixAudioBlobsOffline()<br/>+ softLimitAudio()"]
    MicM4A --> OfflineMix
    OfflineMix --> FinalMP4["Embedded .mp4 Audio Track"]
```

---

## 3. Detailed Pipeline Stages

### Stage 0: Capture Constraints (`RollingBuffer.ts` & `AudioMixer.ts`)
- **System / Game Loopback (`getDisplayMedia`)**:
  Explicitly sets `echoCancellation: false`, `noiseSuppression: false`, `autoGainControl: false`, and `channelCount: { ideal: 2 }` inside `RollingBufferService.requestDisplayMediaStream()`. This bypasses Chromium WebRTC APM processing so desktop audio remains stereo with fixed gain.
- **Microphone (`getUserMedia`)**:
  - `autoGainControl: false`: Prevents Chromium from boosting background hiss during silent pauses.
  - `echoCancellation: micEchoCancellation && !bypassAudioFilters`: Enables WebRTC AEC on the microphone stream to cancel headset bleed and TRRS crosstalk.
  - `noiseSuppression`: Disabled at the `getUserMedia` layer when running at `48 kHz` so full-band 48 kHz audio reaches RNNoise without WebRTC's narrowband roll-off; enabled automatically as a fallback if a non-48 kHz sample rate is configured.

### Stage 1: Anti-Static & Multi-Stage Hum Removal (`attachAntiStaticFilterChain`)
Runs **before** neural suppression and gating so mains hum does not trigger the noise gate:
- **Cascaded 24 dB/oct High-Pass (`100 Hz`, two `Q = 0.707` stages)**: Attenuates 50 Hz fundamentals by ~24 dB, 60 Hz by ~18 dB, and low desk/fan rumble without thinning vocal fundamentals.
- **Harmonic Attenuation Notches (`peaking`, `Q = 10`)**:
  - `100 Hz` (`-12 dB`) and `150 Hz` (`-12 dB`) for 50 Hz mains harmonics.
  - `120 Hz` (`-12 dB`) and `180 Hz` (`-10 dB`) for 60 Hz mains harmonics.
- **Anti-Hiss High-Shelf (`highshelf`, `8000 Hz`, `-4.5 dB`)**: Reduces high-frequency analog/USB hiss while preserving 2–6 kHz vocal articulation.

### Stage 2: Neural AI Noise Cancellation (`attachRnnoiseNode`)
- Uses `@sapphi-red/web-noise-suppressor`'s `RnnoiseWorkletNode` running on the Web Audio rendering thread at **48,000 Hz** (selecting `rnnoise_simd.wasm` when WebAssembly SIMD validation passes, otherwise `rnnoise.wasm`).
- **Offline Electron Packaging (`file://` compatibility)**:
  - Packaged Electron builds load `dist/index.html` over `file://` with `webSecurity: true`, where `fetch()` against local `.wasm` assets is blocked by CORS.
  - A custom `inlineWasmPlugin` in `vite.config.ts` compiles `.wasm?inline` imports into base64 `data:application/wasm;base64,...` strings. `AudioMixerService.loadRnnoiseWasmBinary()` decodes the data URI synchronously into an `ArrayBuffer` (with `fetch` fallback for dev servers) and transfers a fresh `.slice(0)` copy via `processorOptions.wasmBinary`.
  - The AudioWorklet script itself is imported with `?raw` and loaded via a `Blob` object URL.

### Stage 3: Transient-Rejecting Adaptive Noise Gate (`EpochNoiseGateProcessor`)
Implemented as a dedicated `AudioWorkletProcessor` running on 128-sample (`2.67 ms` @ 48 kHz) quanta:
- **Hysteresis**: Opens at `thresholdDb` (default `-42 dB`) and closes at `thresholdDb - 4 dB` (`-46 dB`) to eliminate chattering when room noise sits near the threshold.
- **Transient Rejection**:
  - Clear speech peaks (`db >= thresholdDb + 6 dB`) open the gate immediately (`6 ms` attack) so word onsets are never clipped.
  - Borderline signals (`thresholdDb <= db < thresholdDb + 6 dB`) must remain above threshold for `~14 ms` (`openConfirmFrames`) before opening, rejecting brief static ticks and stray keystroke impulses.
- **Hold & Release**: Holds open for `120 ms` after speech ends and decays smoothly (`50 ms` release).
- **Fallback**: If `AudioWorklet` is unavailable, falls back to an `AnalyserNode` + `GainNode` envelope loop.

### Stage 4: Post-Gate Voice Leveler Compressor & Gain
- **Dynamics Compressor**: `threshold: -22 dB`, `knee: 10 dB`, `ratio: 3:1`, `attack: 4 ms`, `release: 120 ms`. Placed **after** RNNoise and the Noise Gate so quiet noise floors are never compressed/lifted prior to gating.
- **Mic Volume Gain**: Applies `micVolume` (or `0` when muted) and outputs stereo (`channelCount: 2`) to `MediaStreamAudioDestinationNode`.

---

## 4. Audio Settings Reference

Located in **Settings ➔ Audio Mixing**:

| Setting | Default | Range / Options | Behavior |
| :--- | :--- | :--- | :--- |
| **Audio Bitrate** | `256 kbps` | 128k – 384k | WebCodecs AAC/Opus bitrate for game, mic, and mixed tracks. |
| **Sample Rate** | `48.0 kHz` | 44.1 kHz, 48.0 kHz, 96.0 kHz | AudioContext & encoder rate (`48.0 kHz` enables RNNoise WASM). |
| **Anti-Static & Hum Filter** | `ON` | ON / OFF | 100 Hz 24 dB/oct HPF, 50/60 Hz harmonic notches, 8 kHz hiss shelf, and post-gate compressor. |
| **AI Noise Cancellation** | `ON` | ON / OFF | Neural RNNoise AudioWorklet at 48 kHz (WebRTC NS fallback on non-48 kHz). |
| **Headset Echo Cancel** | `ON` | ON / OFF | WebRTC AEC (`echoCancellation`) on mic input to prevent headset bleed/feedback. |
| **Adaptive Noise Gate** | `ON` | ON / OFF (`-60` to `-20` dB) | Audio-thread gate with 4 dB hysteresis and 14 ms borderline transient rejection. |
| **Bypass Voice DSP (`RAW ON`)** | `OFF` (`FILTER ON`) | `RAW ON` / `FILTER ON` | Bypasses all microphone DSP filters (`Anti-Static`, `AI Noise Cancellation`, `Headset Echo Cancel`, and `Noise Gate`). The settings UI dims and badges those controls as `BYPASSED` when active. System & Game audio is always captured raw. |
