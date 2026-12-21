import pkg from '@roamhq/wrtc';
const { RTCPeerConnection } = pkg;
const { RTCAudioSource, RTCAudioSink } = pkg.nonstandard;
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import callAutomationService from './call-automation.service.js';
import whatsappCallingService from './whatsapp-calling.service.js';
import axios from 'axios';

let geminiLiveServiceRef = null;
import('./gemini-live.service.js')
    .then((m) => { geminiLiveServiceRef = m.default; })
    .catch((err) => console.error('[WebRTC] Failed to load gemini-live.service.js:', err.message));

const OUTPUT_SAMPLE_RATE = 24000;
const OUTPUT_FRAME_SIZE = OUTPUT_SAMPLE_RATE / 100; // 240 samples = 10ms at 24kHz
const INPUT_SAMPLE_RATE = 16000;

const activeCalls = new Map();
const outputQueues = new Map();
const playbackTimers = new Map();

const agentSpeaking = new Map();
const agentStreaming = new Map();
const agentEchoTailTimers = new Map();
const speechProcessing = new Map();

class WebRTCManager extends EventEmitter {
    constructor() {
        super();
        this.connections = new Map();
        this.callData = new Map();
        this.incomingAudioBuffers = new Map();
        this.outputQueues = outputQueues;
        this.playbackIntervals = playbackTimers;
        this.outboundConnections = new Map();
    }

    async answerCall(waCallId, phoneNumberId, sdpOffer, agent, contact, callLog) {
        if (this.connections.has(waCallId)) {
            console.warn(`[WebRTC] answerCall called for ${waCallId} but connection already exists — skipping duplicate.`);
            return this.connections.get(waCallId)._lastSdpAnswer || '';
        }

        console.log(`[WebRTC] Initializing WebRTC connection for call ${waCallId}`);

        const wrtc = pkg;
        const pc = new RTCPeerConnection({
            sdpSemantics: 'unified-plan'
        });

        const audioSource = new RTCAudioSource();
        const outgoingTrack = audioSource.createTrack();
        pc.addTrack(outgoingTrack);

        const ssrcMatch = String(sdpOffer || '').match(/a=ssrc:(\d+)/);
        const ssrc = ssrcMatch ? (Number(ssrcMatch[1]) >>> 0) : (Math.floor(Math.random() * 0xFFFFFFFF) >>> 0);

        const outputQueue = [];
        outputQueues.set(waCallId, outputQueue);

        this.connections.set(waCallId, {
            pc,
            audioSource,
            ssrc,
            _lastSdpAnswer: ''
        });

        this._startPlaybackLoop(waCallId);

        let latestTimestamp = 0;

        pc.ontrack = (event) => {
            console.log(`[WebRTC] Received audio track for call ${waCallId}`);

            const incomingTrack = event.track;
            const audioSink = new RTCAudioSink(incomingTrack);
            const conn = this.connections.get(waCallId);
            if (conn) conn.audioSink = audioSink;

            let frameCount = 0;
            let expectedSampleRate = null;

            audioSink.ondata = (data) => {
                frameCount++;
                latestTimestamp += 10;

                if (!expectedSampleRate) {
                    expectedSampleRate = data.sampleRate;
                    console.log(`[WebRTC] Incoming audio sample rate: ${expectedSampleRate}Hz -> processing at ${INPUT_SAMPLE_RATE}Hz`);
                }

                if (frameCount % 100 === 0) {
                    const rms = this.calculateRMS(data.samples);
                    console.log(`[WebRTC] Incoming audio RMS: ${rms.toFixed(2)} (frameCount: ${frameCount})`);
                }

                let samplesToProcess = data.samples;
                if (data.sampleRate !== INPUT_SAMPLE_RATE) {
                    samplesToProcess = this._resampleInt16(data.samples, data.sampleRate, INPUT_SAMPLE_RATE);
                }

                this._processIncomingAudio(waCallId, samplesToProcess, INPUT_SAMPLE_RATE, agent, callLog);
            };

            console.log(`[WebRTC] Audio sink created for call ${waCallId}`);
        };

        pc.oniceconnectionstatechange = () => {
            if (pc.iceConnectionState === 'failed') {
                console.error(`[WebRTC] ICE connection failed for ${waCallId}`);
            }
        };

        pc.onconnectionstatechange = () => {
            const state = pc.connectionState;
            console.log(`[WebRTC] Connection state for ${waCallId} changed to: ${state}`);
            if (state === 'failed' || state === 'closed' || state === 'disconnected') {
                const data = this.callData.get(waCallId);
                if (data?.heartbeat) clearInterval(data.heartbeat);
                this.cleanup(waCallId);
            }
        };

        await pc.setRemoteDescription({ type: 'offer', sdp: sdpOffer });
        const answer = await pc.createAnswer();

        let modifiedSdp = answer.sdp.replace(/a=setup:actpass/g, 'a=setup:active');

        await pc.setLocalDescription({
            type: 'answer',
            sdp: modifiedSdp
        });

        const conn = this.connections.get(waCallId);
        if (conn) conn._lastSdpAnswer = modifiedSdp;

        return modifiedSdp;
    }

    _startPlaybackLoop(waCallId) {
        this._stopPlaybackLoop(waCallId);
        const state = {
            active: true,
            nextFrameTime: performance.now() + 10,
            timer: null
        };
        playbackTimers.set(waCallId, state);

        const tick = () => {
            if (!state.active || !this.connections.has(waCallId)) return;

            const now = performance.now();
            // Send 1 frame per 10ms slot; catch up at most 2 frames if event loop hiccupped
            let framesSent = 0;
            while (state.nextFrameTime <= now + 1 && framesSent < 2) {
                this.playAudioFrame(waCallId);
                state.nextFrameTime += 10;
                framesSent++;
            }

            // If we fell behind by > 60ms (e.g. heavy GC), resync clock to avoid burst
            if (now - state.nextFrameTime > 60) {
                state.nextFrameTime = now + 10;
            }

            const delay = Math.max(1, Math.round(state.nextFrameTime - performance.now()));
            state.timer = setTimeout(tick, delay);
        };

        state.timer = setTimeout(tick, 10);
    }

    _stopPlaybackLoop(waCallId) {
        const state = playbackTimers.get(waCallId);
        if (state) {
            state.active = false;
            if (state.timer) clearTimeout(state.timer);
            playbackTimers.delete(waCallId);
        }
    }

    playAudioFrame(waCallId) {
        const connection = this.connections.get(waCallId);
        if (!connection) return;

        const { audioSource } = connection;
        const outputQueue = outputQueues.get(waCallId);

        if (!outputQueue || outputQueue.length === 0) {
            // Release agentSpeaking lock shortly after queue drains (if not actively streaming)
            if (agentSpeaking.get(waCallId) && !agentStreaming.get(waCallId) && !agentEchoTailTimers.has(waCallId)) {
                const tailTimer = setTimeout(() => {
                    agentEchoTailTimers.delete(waCallId);
                    const q = outputQueues.get(waCallId);
                    if (!agentStreaming.get(waCallId) && (!q || q.length === 0)) {
                        agentSpeaking.set(waCallId, false);
                        console.log(`[WebRTC] Agent speaking lock released for ${waCallId}`);
                    }
                }, 350);
                agentEchoTailTimers.set(waCallId, tailTimer);
            }

            const silence = new Int16Array(OUTPUT_FRAME_SIZE);
            try {
                audioSource.onData({
                    samples: silence,
                    sampleRate: OUTPUT_SAMPLE_RATE,
                    bitsPerSample: 16,
                    channelCount: 1,
                    numberOfFrames: OUTPUT_FRAME_SIZE
                });
            } catch (e) {}
            return;
        }

        const frame = outputQueue.shift();
        try {
            audioSource.onData({
                samples: frame,
                sampleRate: OUTPUT_SAMPLE_RATE,
                bitsPerSample: 16,
                channelCount: 1,
                numberOfFrames: OUTPUT_FRAME_SIZE
            });
        } catch (e) {}
    }

    _processIncomingAudio(waCallId, samples, sampleRate, agent, callLog) {
        // When Gemini 4 Live is active, stream 16kHz PCM directly over bidirectional WebSocket
        // (native server VAD + STT + LLM + TTS in one ultra-low-latency session).
        if (geminiLiveServiceRef?.hasActiveSession(waCallId)) {
            geminiLiveServiceRef.sendAudioFrame(waCallId, samples);
            return;
        }

        let audioBuffer = this.incomingAudioBuffers.get(waCallId);

            if (!audioBuffer) {
            audioBuffer = {
                frames: [],
                preRoll: [],
                speechTriggerCount: 0,
                lastActivity: Date.now(),
                isSpeaking: false,
                silenceCount: 0,
                totalFramesCaptured: 0
            };
            this.incomingAudioBuffers.set(waCallId, audioBuffer);
        }

        const rms = this.calculateRMS(samples);

        const SPEECH_THRESHOLD = 200;
        const SILENCE_THRESHOLD = 100;
        const PRE_ROLL_FRAMES = 15; // 150ms pre-roll to avoid clipping first syllable
        const MIN_CONSECUTIVE_SPEECH_TO_TRIGGER = 5; // 50ms sustained audio to ignore [click] spikes

        if (audioBuffer.totalFramesCaptured % 100 === 0) {
            console.log(`[WebRTC] Debug - RMS: ${rms.toFixed(2)}, isSpeaking: ${audioBuffer.isSpeaking}, frames: ${audioBuffer.frames.length}, agentSpeaking: ${!!agentSpeaking.get(waCallId)}`);
        }

        audioBuffer.totalFramesCaptured++;

        if (rms > SPEECH_THRESHOLD) {
            audioBuffer.speechTriggerCount++;
            if (!audioBuffer.isSpeaking) {
                audioBuffer.preRoll.push(new Int16Array(samples));
                if (audioBuffer.preRoll.length > PRE_ROLL_FRAMES) {
                    audioBuffer.preRoll.shift();
                }
                if (audioBuffer.speechTriggerCount >= MIN_CONSECUTIVE_SPEECH_TO_TRIGGER) {
                    audioBuffer.isSpeaking = true;
                    audioBuffer.silenceCount = 0;
                    audioBuffer.frames.push(...audioBuffer.preRoll);
                    audioBuffer.preRoll = [];
                    audioBuffer.lastActivity = Date.now();
                }
            } else {
                audioBuffer.silenceCount = 0;
                audioBuffer.frames.push(new Int16Array(samples));
                audioBuffer.lastActivity = Date.now();
            }

            if (audioBuffer.isSpeaking && audioBuffer.frames.length % 50 === 0) {
                console.log(`[WebRTC] Capturing speech... Frames collected: ${audioBuffer.frames.length}`);
            }
        } else if (rms < SILENCE_THRESHOLD && audioBuffer.isSpeaking) {
            audioBuffer.speechTriggerCount = 0;
            audioBuffer.silenceCount++;
            // Keep trailing silence frames briefly for natural STT endpointing
            if (audioBuffer.silenceCount <= 15) {
                audioBuffer.frames.push(new Int16Array(samples));
            }

            const MIN_SPEECH_FRAMES = 30; // 300ms minimum speech
            const connObj = this.connections.get(waCallId);
            const END_OF_SPEECH_SILENCE_FRAMES = connObj?.expectingPhone ? 105 : 42; // 1.05s for phone digits, 420ms normal

            if (audioBuffer.silenceCount >= END_OF_SPEECH_SILENCE_FRAMES && audioBuffer.frames.length >= MIN_SPEECH_FRAMES) {
                if (agentSpeaking.get(waCallId)) {
                    console.log(`[WebRTC] Agent is speaking; discarding ${audioBuffer.frames.length} captured frames (echo/background suppression).`);
                    audioBuffer.frames = [];
                    audioBuffer.isSpeaking = false;
                    audioBuffer.silenceCount = 0;
                } else if (speechProcessing.get(waCallId)) {
                    console.log(`[WebRTC] Speech still being processed; discarding ${audioBuffer.frames.length} frames.`);
                    audioBuffer.frames = [];
                    audioBuffer.isSpeaking = false;
                    audioBuffer.silenceCount = 0;
                } else {
                    const framesToProcess = [...audioBuffer.frames];
                    audioBuffer.frames = [];
                    audioBuffer.isSpeaking = false;
                    audioBuffer.silenceCount = 0;

                    console.log(`[WebRTC] End of speech detected. Processing ${framesToProcess.length} frames (${(framesToProcess.length * 10 / 1000).toFixed(1)}s)`);

                    this._processSpeech(waCallId, agent, callLog, framesToProcess)
                        .catch(err => console.error('[WebRTC] Speech processing error:', err));
                }
            } else if (audioBuffer.silenceCount >= END_OF_SPEECH_SILENCE_FRAMES && audioBuffer.frames.length < MIN_SPEECH_FRAMES) {
                audioBuffer.frames = [];
                audioBuffer.isSpeaking = false;
                audioBuffer.silenceCount = 0;
            }
        } else {
            audioBuffer.speechTriggerCount = 0;
            if (audioBuffer.isSpeaking && rms >= SILENCE_THRESHOLD) {
                audioBuffer.frames.push(new Int16Array(samples));
                audioBuffer.lastActivity = Date.now();
            } else if (!audioBuffer.isSpeaking) {
                audioBuffer.preRoll.push(new Int16Array(samples));
                if (audioBuffer.preRoll.length > PRE_ROLL_FRAMES) {
                    audioBuffer.preRoll.shift();
                }
            }
        }

        const MIN_SPEECH_FRAMES_TIMEOUT = 40;
        if (audioBuffer.frames.length >= MIN_SPEECH_FRAMES_TIMEOUT && Date.now() - audioBuffer.lastActivity > 3000) {
            if (!agentSpeaking.get(waCallId) && !speechProcessing.get(waCallId)) {
                const framesToProcess = [...audioBuffer.frames];
                audioBuffer.frames = [];
                audioBuffer.isSpeaking = false;
                audioBuffer.silenceCount = 0;

                console.log(`[WebRTC] Speech timeout. Processing ${framesToProcess.length} frames`);

                this._processSpeech(waCallId, agent, callLog, framesToProcess)
                    .catch(err => console.error('[WebRTC] Speech processing error:', err));
            } else {
                audioBuffer.frames = [];
                audioBuffer.isSpeaking = false;
            }
        }

        if (audioBuffer.frames.length > 1500) {
            console.warn(`[WebRTC] Audio buffer overflow (${audioBuffer.frames.length} frames = 15s), flushing to STT...`);
            if (!agentSpeaking.get(waCallId) && !speechProcessing.get(waCallId)) {
                const framesToProcess = [...audioBuffer.frames];
                audioBuffer.frames = [];
                audioBuffer.isSpeaking = false;
                audioBuffer.silenceCount = 0;
                this._processSpeech(waCallId, agent, callLog, framesToProcess)
                    .catch(err => console.error('[WebRTC] Speech processing error:', err));
            } else {
                audioBuffer.frames = [];
                audioBuffer.isSpeaking = false;
            }
        }
    }

    calculateRMS(samples) {
        let sum = 0;
        for (let i = 0; i < samples.length; i++) {
            sum += samples[i] * samples[i];
        }
        return Math.sqrt(sum / samples.length);
    }

    generateWavBuffer(pcmBuffer, sampleRate = INPUT_SAMPLE_RATE, channels = 1, bitsPerSample = 16) {
        const dataSize = pcmBuffer.length;
        const buffer = Buffer.alloc(44 + dataSize);

        buffer.write('RIFF', 0);
        buffer.writeUInt32LE(36 + dataSize, 4);
        buffer.write('WAVE', 8);

        buffer.write('fmt ', 12);
        buffer.writeUInt32LE(16, 16);
        buffer.writeUInt16LE(1, 20);
        buffer.writeUInt16LE(channels, 22);
        buffer.writeUInt32LE(sampleRate, 24);
        buffer.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28);
        buffer.writeUInt16LE(channels * (bitsPerSample / 8), 32);
        buffer.writeUInt16LE(bitsPerSample, 34);

        buffer.write('data', 36);
        buffer.writeUInt32LE(dataSize, 40);

        pcmBuffer.copy(buffer, 44);
        return buffer;
    }


    setExpectingPhone(waCallId, expecting) {
        const conn = this.connections.get(waCallId);
        if (conn) conn.expectingPhone = Boolean(expecting);
    }

    async _processSpeech(waCallId, agent, callLog, opusFrames) {
        speechProcessing.set(waCallId, true);
        try {
            console.log(`[WebRTC] Processing speech for call ${waCallId}. Frames: ${opusFrames.length}`);

            if (agent.recording_config?.enable_user_recording) {
                try {
                    const recordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
                    if (!fs.existsSync(recordingsDir)) fs.mkdirSync(recordingsDir, { recursive: true });

                    const pcmBuffer = Buffer.concat(opusFrames.map(frame => {
                        const buf = Buffer.alloc(frame.length * 2);
                        for (let i = 0; i < frame.length; i++) {
                            buf.writeInt16LE(frame[i], i * 2);
                        }
                        return buf;
                    }));

                    const wavBuffer = this.generateWavBuffer(pcmBuffer, INPUT_SAMPLE_RATE, 1, 16);
                    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                    const filename = `user_${waCallId}_${timestamp}.wav`;
                    const audioFilePath = path.join(recordingsDir, filename);
                    fs.writeFileSync(audioFilePath, wavBuffer);
                    console.log(`[WebRTC] Saved user audio: ${audioFilePath} (${(pcmBuffer.length / (INPUT_SAMPLE_RATE * 2)).toFixed(2)}s at ${INPUT_SAMPLE_RATE}Hz)`);

                    callLog.recordings = callLog.recordings || { user: [], agent: [] };
                    if (!Array.isArray(callLog.recordings.user)) callLog.recordings.user = [];
                    callLog.recordings.user.push(`/uploads/recordings/${filename}`);
                    await callLog.save();
                } catch (saveErr) {
                    console.error('[WebRTC] Error saving audio:', saveErr.message);
                }
            }

            const transcribedText = await callAutomationService.processSTT(agent, opusFrames, waCallId);
            console.log(`[WebRTC] Transcribed: "${transcribedText}"`);

            if (transcribedText && transcribedText.trim().length > 0) {
                await callAutomationService.handleUserSpeech(waCallId, transcribedText);
            }
        } catch (err) {
            console.error('[WebRTC] Error processing speech:', err.message);
            console.error('[WebRTC] Error stack:', err.stack);
        } finally {
            speechProcessing.set(waCallId, false);
        }
    }


    beginAudioStream(waCallId) {
        if (!this.connections.has(waCallId)) return;
        const existingTail = agentEchoTailTimers.get(waCallId);
        if (existingTail) {
            clearTimeout(existingTail);
            agentEchoTailTimers.delete(waCallId);
        }
        agentStreaming.set(waCallId, true);
        agentSpeaking.set(waCallId, true);
    }

    endAudioStream(waCallId) {
        agentStreaming.set(waCallId, false);
    }

    clearOutputQueue(waCallId) {
        const outputQueue = outputQueues.get(waCallId);
        if (outputQueue) {
            outputQueue.length = 0;
        }
        const existingTail = agentEchoTailTimers.get(waCallId);
        if (existingTail) {
            clearTimeout(existingTail);
            agentEchoTailTimers.delete(waCallId);
        }
        agentSpeaking.set(waCallId, false);
    }

    enqueueAudioChunk(waCallId, pcmBuffer, inputSampleRate = OUTPUT_SAMPLE_RATE, options = {}) {
        const connection = this.connections.get(waCallId);
        if (!connection || !pcmBuffer || pcmBuffer.length < 2) return 0;

        const outputQueue = outputQueues.get(waCallId);
        if (!outputQueue) return 0;

        const existingTail = agentEchoTailTimers.get(waCallId);
        if (existingTail) {
            clearTimeout(existingTail);
            agentEchoTailTimers.delete(waCallId);
        }
        agentSpeaking.set(waCallId, true);

        const evenLen = pcmBuffer.length - (pcmBuffer.length % 2);
        let pcmSamples;
        if (pcmBuffer.byteOffset % 2 === 0) {
            pcmSamples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, evenLen / 2);
        } else {
            const aligned = Buffer.from(pcmBuffer.subarray(0, evenLen));
            pcmSamples = new Int16Array(aligned.buffer, aligned.byteOffset, evenLen / 2);
        }

        const targetSamples = inputSampleRate === OUTPUT_SAMPLE_RATE
            ? pcmSamples
            : this._resampleInt16(pcmSamples, inputSampleRate, OUTPUT_SAMPLE_RATE);

        let framesAdded = 0;
        for (let i = 0; i < targetSamples.length; i += OUTPUT_FRAME_SIZE) {
            const frame = new Int16Array(OUTPUT_FRAME_SIZE);
            const remaining = Math.min(OUTPUT_FRAME_SIZE, targetSamples.length - i);
            for (let j = 0; j < remaining; j++) {
                frame[j] = targetSamples[i + j];
            }
            // Smooth 5ms fade-in on very first frame of utterance to prevent click/pop
            if (options.fadeIn && framesAdded === 0) {
                const fadeSamples = Math.min(120, remaining);
                for (let j = 0; j < fadeSamples; j++) {
                    frame[j] = Math.round(frame[j] * (j / fadeSamples));
                }
            }
            outputQueue.push(frame);
            framesAdded++;
        }

        // Smooth 5ms fade-out on very last frame if requested
        if (options.fadeOut && framesAdded > 0) {
            const lastFrame = outputQueue[outputQueue.length - 1];
            const fadeSamples = Math.min(120, OUTPUT_FRAME_SIZE);
            const startIdx = OUTPUT_FRAME_SIZE - fadeSamples;
            for (let j = 0; j < fadeSamples; j++) {
                lastFrame[startIdx + j] = Math.round(lastFrame[startIdx + j] * (1 - j / fadeSamples));
            }
        }

        return framesAdded;
    }

    async playAudio(waCallId, pcmBuffer, inputSampleRate = OUTPUT_SAMPLE_RATE) {
        const connection = this.connections.get(waCallId);
        if (!connection) {
            console.warn(`[WebRTC] playAudio: no connection found for ${waCallId}`);
            return;
        }

        console.log(`[WebRTC] Queueing HD audio to ${waCallId}. PCM size: ${pcmBuffer.length} bytes at ${inputSampleRate}Hz`);
        const totalFrames = this.enqueueAudioChunk(waCallId, pcmBuffer, inputSampleRate, { fadeIn: true, fadeOut: true });
        console.log(`[WebRTC] Queued ${totalFrames} HD frames (${(totalFrames * 10 / 1000).toFixed(2)}s at ${OUTPUT_SAMPLE_RATE}Hz) to ${waCallId}`);
    }

    _resample(input, srcRate, dstRate, channels = 1) {
        const bytesPerSample = 2;
        const inputSamples = Math.floor(input.length / (bytesPerSample * channels));
        const outputSamples = Math.floor(inputSamples * dstRate / srcRate);
        const output = Buffer.alloc(outputSamples * bytesPerSample * channels);

        for (let i = 0; i < outputSamples; i++) {
            for (let c = 0; c < channels; c++) {
                const srcFrac = (i / outputSamples) * inputSamples;
                const srcIdxA = Math.min(Math.floor(srcFrac), inputSamples - 1);
                const srcIdxB = Math.min(srcIdxA + 1, inputSamples - 1);
                const t = srcFrac - srcIdxA;

                const sampleA = input.readInt16LE((srcIdxA * channels + c) * bytesPerSample);
                const sampleB = input.readInt16LE((srcIdxB * channels + c) * bytesPerSample);
                const out = Math.round(sampleA + t * (sampleB - sampleA));
                const clamped = Math.max(-32768, Math.min(32767, out));
                output.writeInt16LE(clamped, (i * channels + c) * bytesPerSample);
            }
        }
        return output;
    }

    _resampleInt16(input, srcRate, dstRate) {
        if (srcRate === dstRate) return input;

        // Anti-aliased box-averaging decimation for integer downsampling ratios (e.g. 48000 -> 16000 or 24000)
        if (srcRate > dstRate && srcRate % dstRate === 0) {
            const factor = srcRate / dstRate;
            const outputLength = Math.floor(input.length / factor);
            const output = new Int16Array(outputLength);
            for (let i = 0; i < outputLength; i++) {
                let sum = 0;
                const base = i * factor;
                for (let k = 0; k < factor; k++) {
                    sum += input[base + k];
                }
                output[i] = Math.round(sum / factor);
            }
            return output;
        }

        const ratio = dstRate / srcRate;
        const outputLength = Math.floor(input.length * ratio);
        const output = new Int16Array(outputLength);

        for (let i = 0; i < outputLength; i++) {
            const srcIndex = i / ratio;
            const srcFloor = Math.floor(srcIndex);
            const srcCeil = Math.min(srcFloor + 1, input.length - 1);
            const t = srcIndex - srcFloor;

            output[i] = Math.round(input[srcFloor] * (1 - t) + input[srcCeil] * t);
        }

        return output;
    }

    _resampleAndDownmix(input, srcRate, dstRate) {
        const bytesPerSample = 2;
        const inputChannels = 2;
        const outputChannels = 1;

        const inputSamples = Math.floor(input.length / (bytesPerSample * inputChannels));
        const outputSamples = Math.floor(inputSamples * dstRate / srcRate);
        const output = Buffer.alloc(outputSamples * bytesPerSample * outputChannels);

        for (let i = 0; i < outputSamples; i++) {
            const srcFrac = (i / outputSamples) * inputSamples;
            const srcIdxA = Math.min(Math.floor(srcFrac), inputSamples - 1);
            const srcIdxB = Math.min(srcIdxA + 1, inputSamples - 1);
            const t = srcFrac - srcIdxA;

            const leftA = input.readInt16LE((srcIdxA * inputChannels) * bytesPerSample);
            const rightA = input.readInt16LE((srcIdxA * inputChannels + 1) * bytesPerSample);
            const leftB = input.readInt16LE((srcIdxB * inputChannels) * bytesPerSample);
            const rightB = input.readInt16LE((srcIdxB * inputChannels + 1) * bytesPerSample);

            const sampleA = Math.round((leftA + rightA) / 2);
            const sampleB = Math.round((leftB + rightB) / 2);
            const out = Math.round(sampleA + t * (sampleB - sampleA));
            const clamped = Math.max(-32768, Math.min(32767, out));

            output.writeInt16LE(clamped, i * bytesPerSample);
        }
        return output;
    }

    cleanup(waCallId) {
        const connection = this.connections.get(waCallId);
        if (connection) {
            const { pc, audioSource } = connection;

            this._stopPlaybackLoop(waCallId);

            const tailTimer = agentEchoTailTimers.get(waCallId);
            if (tailTimer) {
                clearTimeout(tailTimer);
                agentEchoTailTimers.delete(waCallId);
            }

            outputQueues.delete(waCallId);

            this.incomingAudioBuffers.delete(waCallId);

            if (audioSource && typeof audioSource.stop === 'function') audioSource.stop();
            if (connection.audioSink && typeof connection.audioSink.stop === 'function') connection.audioSink.stop();
            if (pc && typeof pc.close === 'function') pc.close();

            this.connections.delete(waCallId);
        }

        agentSpeaking.delete(waCallId);
        agentStreaming.delete(waCallId);
        speechProcessing.delete(waCallId);

        const data = this.callData.get(waCallId);
        if (data?.heartbeat) clearInterval(data.heartbeat);
        this.callData.delete(waCallId);

        try {
            geminiLiveServiceRef?.closeSession(waCallId);
        } catch (err) {
            console.error('[WebRTC] Error closing Gemini Live session:', err.message);
        }
        console.log(`[WebRTC] Cleaned up call ${waCallId}`);
    }


    storeOutboundConnection(callId, pc, audioSource, phoneNumberId) {
        this.outboundConnections.set(callId, { pc, audioSource, phoneNumberId });
        console.log(`[WebRTC] Stored outbound connection for ${callId}`);
    }


    async connectOutboundCall(waCallId, sdpAnswer, agent, contact, callLog) {
        const outboundConn = this.outboundConnections.get(waCallId);
        if (!outboundConn) {
            console.error(`[WebRTC] No outbound connection found for ${waCallId}`);
            return;
        }

        const { pc, audioSource, phoneNumberId } = outboundConn;
        this.outboundConnections.delete(waCallId);

        console.log(`[WebRTC] Connecting outbound call ${waCallId}`);

        const outputQueue = [];
        outputQueues.set(waCallId, outputQueue);

        this.connections.set(waCallId, {
            pc, 
            audioSource,
            phoneNumberId,
            agent,
            contact,
            callLog
        });

        this._startPlaybackLoop(waCallId);

        let latestTimestamp = 0;

        pc.ontrack = (event) => {
            console.log(`[WebRTC] Received audio track for call ${waCallId}`);

            const incomingTrack = event.track;
            const audioSink = new RTCAudioSink(incomingTrack);
            const conn = this.connections.get(waCallId);
            if (conn) conn.audioSink = audioSink;

            let frameCount = 0;
            let expectedSampleRate = null;

            audioSink.ondata = (data) => {
                frameCount++;
                latestTimestamp += 10;

                if (!expectedSampleRate) {
                    expectedSampleRate = data.sampleRate;
                    console.log(`[WebRTC] Incoming audio sample rate: ${expectedSampleRate}Hz -> processing at ${INPUT_SAMPLE_RATE}Hz`);
                }

                if (frameCount % 100 === 0) {
                    const rms = this.calculateRMS(data.samples);
                    // console.log(`[WebRTC] Incoming audio RMS: ${rms.toFixed(2)} (frameCount: ${frameCount})`);
                }

                let samplesToProcess = data.samples;
                if (data.sampleRate !== INPUT_SAMPLE_RATE) {
                    samplesToProcess = this._resampleInt16(data.samples, data.sampleRate, INPUT_SAMPLE_RATE);
                }

                this._processIncomingAudio(waCallId, samplesToProcess, INPUT_SAMPLE_RATE, agent, callLog);
            };

            console.log(`[WebRTC] Audio sink created for call ${waCallId}`);
        };

        pc.oniceconnectionstatechange = () => {
            if (pc.iceConnectionState === 'failed') {
                console.error(`[WebRTC] ICE connection failed for ${waCallId}`);
            }
        };

        pc.onconnectionstatechange = () => {
            const state = pc.connectionState;
            console.log(`[WebRTC] Connection state for ${waCallId} changed to: ${state}`);
            if (state === 'failed' || state === 'closed' || state === 'disconnected') {
                this.cleanup(waCallId);
            }
        };

        await pc.setRemoteDescription({
            type: 'answer',
            sdp: sdpAnswer
        });

        console.log(`[WebRTC] Outbound call ${waCallId} remote description set`);
    }

    async waitForConnection(waCallId, timeout = 10000) {
        const startTime = Date.now();

        while (Date.now() - startTime < timeout) {
            const conn = this.connections.get(waCallId);
            if (conn && conn.pc) {
                if (conn.pc.connectionState === 'connected') {
                    return true;
                }
                if (conn.pc.connectionState === 'failed' || conn.pc.connectionState === 'closed') {
                    return false;
                }
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }

        return false;
    }


    getOutboundConnection(callId) {
        return this.outboundConnections.get(callId);
    }

    cleanupOutboundConnection(callId) {
        const conn = this.outboundConnections.get(callId);
        if (conn) {
            const { pc, audioSource } = conn;

            if (audioSource && typeof audioSource.stop === 'function') {
                audioSource.stop();
            }

            if (pc && typeof pc.close === 'function') {
                pc.close();
            }

            this.outboundConnections.delete(callId);
            console.log(`[WebRTC] Cleaned up outbound connection for ${callId}`);
        }
    }
}

export default new WebRTCManager();
