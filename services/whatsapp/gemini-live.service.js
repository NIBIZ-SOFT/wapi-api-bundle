import { GoogleGenAI } from '@google/genai';
import fs from 'fs';
import path from 'path';
import webrtcService from './webrtc.service.js';
import unifiedWhatsAppService from './unified-whatsapp.service.js';
import { WhatsappCallLog, WhatsappPhoneNumber } from '../../models/index.js';
import {
    getEcommerceLiveContext,
    getEcommerceLiveProduct,
    formatProductContext,
    placeEcommerceOrder,
    resolveProductVariation,
    resolveProductImageUrl
} from '../../utils/automated-response.service.js';
import sipLiveKitService from '../sip/sip-livekit.service.js';

const LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-4-live';
const TRANSCRIBE_MODEL = process.env.GEMINI_TRANSCRIBE_MODEL || 'gemini-transcribe-live-1';
const DEFAULT_VOICE = process.env.GEMINI_LIVE_VOICE || 'Kore';
const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const FRAME_BYTES_24K = (OUTPUT_SAMPLE_RATE / 100) * 2; // 480 bytes per 10ms frame
const SEND_BATCH_FRAMES = 6; // Batch ~60ms of 10ms 16kHz frames before sending over WS

// ElevenLabs voice IDs are typically 20-char random strings; skip them for Gemini preset voices
export function resolveGeminiVoiceName(agent) {
    const envVoice = (process.env.GEMINI_LIVE_VOICE || '').trim();
    if (envVoice) return envVoice;

    const configured = (agent?.voice_config?.gemini_voice || agent?.voice_config?.voice_id || '').trim();
    if (!configured) return DEFAULT_VOICE;

    // Heuristic: ElevenLabs IDs are 18-24 char mixed-case alphanumeric strings with no spaces
    const looksLikeElevenLabsId = /^[a-zA-Z0-9]{18,24}$/.test(configured) && !/^[A-Z][a-z]+$/.test(configured);
    if (looksLikeElevenLabsId) return DEFAULT_VOICE;

    return configured;
}

export function buildVoiceSystemPrompt(agent, options = {}) {
    const isEcommerceEnabled = Boolean(agent?.ecommerce?.enabled);
    let systemInstructionText = options.systemInstruction || agent?.ai_config?.prompt || 'You are a helpful, polite voice assistant.';
    if (options.unifiedMemory) {
        systemInstructionText += options.unifiedMemory;
    }
    if (agent?.ai_config?.include_concise_instruction !== false) {
        systemInstructionText += `\n\nIMPORTANT VOICE CALL INSTRUCTIONS:\n- Keep your responses VERY short (1-3 natural spoken sentences max).\n- Do not include markdown, asterisks, bullet points, or emojis.\n- Speak naturally and clearly in Bengali (বাংলা) or the language the customer uses.\n- Be conversational, polite, warm, and brief.\n- Do NOT repeat information you have already provided in this conversation.\n- Do NOT ask for information the customer has already given.`;
    }
    if (isEcommerceEnabled) {
        const insideDhaka = agent.ecommerce.shipping_inside_dhaka || 80;
        const outsideDhaka = agent.ecommerce.shipping_outside_dhaka || 120;
        const hotline = agent.ecommerce.support_hotline || '';
        systemInstructionText += `\n\nE-COMMERCE VOICE RULES:\n- Always use search_products with SHORT core keywords (e.g. "blazer", "hoodie", "jacket" — NOT "casual blazer men"). If a specific phrase returns nothing, try a shorter single-word search before saying out of stock!\n- Understand Bengali voice transcription variations naturally (e.g. if a caller says a similar-sounding word in Bengali for a clothing/product term, map it to the right English product keyword when searching).\n- LIVE WHATSAPP SYNC: When a customer asks if you have a product, wants to see photos/details/links, or wants options to browse, call send_whatsapp_product_message to send the product photo + price + link directly to their WhatsApp chat RIGHT NOW during the call! Then warmly tell them: "জি স্যার, আমাদের কাছে আছে! আমি আপনার হোয়াটসঅ্যাপে ছবি আর লিংক পাঠিয়ে দিয়েছি, কাইন্ডলি একটু চেক করে জানান কোনটা আপনার পছন্দ হয়েছে।"\n- Delivery charges: Inside Dhaka ৳${insideDhaka}, Outside Dhaka ৳${outsideDhaka}.${hotline ? ` Support hotline: ${hotline}.` : ''}\n- NEVER call place_ecommerce_order until you have confirmed ALL of: exact product_id, variation/color/size (if available), quantity, customer full name, full 11-digit mobile number, and full delivery address.\n- After placing an order, clearly speak the order number to the customer.`;
    }
    const transferExtensions = Array.isArray(options.transferExtensions) ? options.transferExtensions : [];
    const activeTransferExts = transferExtensions.filter(e => e && e.is_active !== false && e.target);
    if (activeTransferExts.length > 0) {
        const deptSummary = activeTransferExts.map(e => `- ${e.name} → ${e.target_type === 'phone' ? 'Mobile' : 'Ext'} ${e.target}${e.description ? ` (${e.description})` : ''}`).join('\n');
        systemInstructionText += `\n\nCALL TRANSFER / FORWARDING RULES:\nYou can transfer this call live using the transfer_call tool when the customer asks for a human representative or another department:\n${deptSummary}\nBefore transferring, politely say 1 short sentence like: "জি স্যার, আমি আপনাকে আমাদের প্রতিনিধির কাছে ট্রান্সফার করে দিচ্ছি—একটু লাইনে থাকুন।"`;
    }
    return systemInstructionText;
}

export function buildTransferTool(transferExtensions = []) {
    const activeExts = (transferExtensions || []).filter(e => e && e.is_active !== false && e.target);
    if (activeExts.length === 0) return null;
    const listDesc = activeExts
        .map(e => `"${e.name}" (${e.target_type === 'phone' ? 'mobile' : 'ext'}: ${e.target}${e.keywords?.length ? `, keywords: ${e.keywords.join('/')}` : ''})`)
        .join('; ');
    return {
        name: 'transfer_call',
        description: `Transfer/forward the active call to a human department, internal PBX extension, or external mobile number whenever the caller asks to speak with a human/customer care/another team. Available destinations: ${listDesc}`,
        parameters: {
            type: 'OBJECT',
            properties: {
                destination_name: {
                    type: 'STRING',
                    description: 'Exact name of the department/team/extension requested by the caller.'
                },
                target: {
                    type: 'STRING',
                    description: 'Optional extension number (e.g. "101") or mobile number (e.g. "017...").'
                }
            },
            required: ['destination_name']
        }
    };
}

export function buildEcommerceTools(transferExtensions = []) {
    const transferDecl = buildTransferTool(transferExtensions);
    return [
        {
            functionDeclarations: [
                ...(transferDecl ? [transferDecl] : []),
                {
                    name: 'search_products',
                    description: 'Search the live e-commerce store catalog for products. IMPORTANT: Always pass SHORT core product keywords (e.g. "blazer", "hoodie", "jacket", "saree", "backpack") instead of long phrases with gender words like "casual blazer men" so you do not miss matching products.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            query: {
                                type: 'STRING',
                                description: 'Short core product keyword (1-2 words, e.g. "blazer", "hoodie", "bag").'
                            }
                        },
                        required: ['query']
                    }
                },
                {
                    name: 'get_product_details',
                    description: 'Fetch full details of a specific product by its slug, including price, stock, and available variations/colors/sizes.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            slug: {
                                type: 'STRING',
                                description: 'The product URL slug.'
                            }
                        },
                        required: ['slug']
                    }
                },
                {
                    name: 'send_whatsapp_product_message',
                    description: 'Send real-time WhatsApp message(s) with product photo, price, name, and link directly to the caller during the active voice call! Call this whenever the customer asks to see a product, wants photos/links, or asks if you have options they can check.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            slug: {
                                type: 'STRING',
                                description: 'Specific product slug to send (optional if query is provided).'
                            },
                            query: {
                                type: 'STRING',
                                description: 'Short product keyword to search and send matching products (up to 3) if slug is not known.'
                            },
                            note: {
                                type: 'STRING',
                                description: 'Short friendly Bengali note to include with the WhatsApp message (optional).'
                            }
                        }
                    }
                },
                {
                    name: 'place_ecommerce_order',
                    description: 'Place a live Cash on Delivery order ONLY after collecting and confirming: product_id, chosen variation/color/size (if any), quantity, customer full name, full 11-digit mobile number, and full delivery address.',
                    parameters: {
                        type: 'OBJECT',
                        properties: {
                            name: { type: 'STRING', description: 'Customer full name' },
                            phone: { type: 'STRING', description: 'Customer 11-digit mobile number' },
                            address: { type: 'STRING', description: 'Full delivery address' },
                            area: { type: 'STRING', description: 'Inside Dhaka or Outside Dhaka' },
                            shipping_cost: { type: 'NUMBER', description: 'Shipping cost in BDT' },
                            product_id: { type: 'NUMBER', description: 'Numeric product ID from live store data' },
                            quantity: { type: 'NUMBER', description: 'Quantity of items' },
                            price: { type: 'NUMBER', description: 'Unit price in BDT' },
                            variation: { type: 'STRING', description: 'Selected color, size, or variation label' }
                        },
                        required: ['name', 'phone', 'address', 'product_id', 'quantity', 'price']
                    }
                }
            ]
        }
    ];
}

function generateWavBuffer(pcmBuffer, sampleRate = OUTPUT_SAMPLE_RATE, channels = 1, bitsPerSample = 16) {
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

class GeminiLiveService {
    constructor() {
        this.sessions = new Map();
    }

    hasActiveSession(waCallId) {
        const entry = this.sessions.get(waCallId);
        return Boolean(entry && !entry.closed);
    }

    _resolveApiKey(agent) {
        return agent?.ai_config?.api_key || process.env.GEMINI_API_KEY || '';
    }

    _createClient(apiKey) {
        return new GoogleGenAI({
            apiKey,
            httpOptions: { apiVersion: 'v1beta' }
        });
    }

    async startSession(waCallId, agent, callLog, options = {}) {
        if (this.hasActiveSession(waCallId)) {
            console.log(`[GeminiLive] Session already active for ${waCallId}, reusing.`);
            return this.sessions.get(waCallId);
        }

        const apiKey = this._resolveApiKey(agent);
        if (!apiKey) {
            throw new Error('No Gemini API key configured in agent.ai_config.api_key or GEMINI_API_KEY');
        }

        const ai = this._createClient(apiKey);
        const voiceName = resolveGeminiVoiceName(agent);
        const isEcommerceEnabled = Boolean(agent?.ecommerce?.enabled);

        const systemInstructionText = buildVoiceSystemPrompt(agent, options);
        const transferExtensions = Array.isArray(options.transferExtensions) ? options.transferExtensions : [];
        const activeTransferExts = transferExtensions.filter(e => e && e.is_active !== false && e.target);

        const entry = {
            waCallId,
            agent,
            callLog,
            session: null,
            closed: false,
            audioBatch: [],
            pendingOutputPcm: Buffer.alloc(0),
            turnAudioChunks: [],
            isFirstAudioChunk: true,
            currentInputTranscript: '',
            currentOutputTranscript: '',
            lastMatchedProduct: null,
            transferExtensions: activeTransferExts,
            sipContext: options.sipContext || null,
            onHangupDetected: options.onHangupDetected || null
        };

        this.sessions.set(waCallId, entry);

        const tools = isEcommerceEnabled
            ? buildEcommerceTools(activeTransferExts)
            : (activeTransferExts.length > 0 ? [{ functionDeclarations: [buildTransferTool(activeTransferExts)] }] : null);

        const config = {
            responseModalities: ['audio'],
            systemInstruction: {
                parts: [{ text: systemInstructionText }]
            },
            speechConfig: {
                voiceConfig: {
                    prebuiltVoiceConfig: {
                        voiceName
                    }
                }
            },
            thinkingConfig: {
                thinkingLevel: 'minimal'
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            ...(tools ? { tools } : {})
        };

        console.log(`[GeminiLive] Connecting session for ${waCallId} using model=${LIVE_MODEL}, voice=${voiceName}, ecommerce=${isEcommerceEnabled}`);

        const session = await ai.live.connect({
            model: LIVE_MODEL,
            config,
            callbacks: {
                onopen: () => {
                    console.log(`[GeminiLive] Connected for call ${waCallId}`);
                },
                onmessage: (message) => {
                    this._handleServerMessage(entry, message).catch((err) => {
                        console.error(`[GeminiLive] Error handling message for ${waCallId}:`, err.message);
                    });
                },
                onerror: (error) => {
                    console.error(`[GeminiLive] WebSocket error for ${waCallId}:`, error?.message || error);
                },
                onclose: (event) => {
                    console.log(`[GeminiLive] Session closed for ${waCallId} (code=${event?.code}, reason=${event?.reason || ''})`);
                    entry.closed = true;
                    this.sessions.delete(waCallId);
                    webrtcService.endAudioStream(waCallId);
                }
            }
        });

        entry.session = session;
        return entry;
    }

    async _handleServerMessage(entry, response) {
        const { waCallId, agent } = entry;

        if (response?.goAway) {
            console.warn(`[GeminiLive] GoAway received for ${waCallId}, timeLeft=${response.goAway.timeLeft}`);
        }

        if (response?.toolCall?.functionCalls?.length) {
            await this._handleToolCalls(entry, response.toolCall.functionCalls);
        }

        const content = response?.serverContent;
        if (!content) return;

        // Handle barge-in / interruption immediately
        if (content.interrupted === true) {
            console.log(`[GeminiLive] Interruption detected for ${waCallId} — clearing playback queue.`);
            entry.pendingOutputPcm = Buffer.alloc(0);
            entry.turnAudioChunks = [];
            entry.isFirstAudioChunk = true;
            webrtcService.clearOutputQueue(waCallId);
            webrtcService.endAudioStream(waCallId);
        }

        // Accumulate live STT transcript from Gemini 4 Live
        if (content.inputTranscription?.text) {
            entry.currentInputTranscript += content.inputTranscription.text;
        }

        // Accumulate live TTS output transcript from Gemini 4 Live
        if (content.outputTranscription?.text) {
            entry.currentOutputTranscript += content.outputTranscription.text;
        }

        // Process ALL parts in each server event (audio chunks, etc.)
        if (content.modelTurn?.parts?.length) {
            for (const part of content.modelTurn.parts) {
                if (part?.inlineData?.data) {
                    const chunk = Buffer.from(part.inlineData.data, 'base64');
                    if (chunk.length === 0) continue;

                    if (entry.isFirstAudioChunk) {
                        webrtcService.beginAudioStream(waCallId);
                    }

                    entry.turnAudioChunks.push(chunk);
                    entry.pendingOutputPcm = entry.pendingOutputPcm.length > 0
                        ? Buffer.concat([entry.pendingOutputPcm, chunk])
                        : chunk;

                    const completeBytes = Math.floor(entry.pendingOutputPcm.length / FRAME_BYTES_24K) * FRAME_BYTES_24K;
                    if (completeBytes > 0) {
                        const toSend = entry.pendingOutputPcm.subarray(0, completeBytes);
                        entry.pendingOutputPcm = entry.pendingOutputPcm.subarray(completeBytes);
                        webrtcService.enqueueAudioChunk(waCallId, toSend, OUTPUT_SAMPLE_RATE, {
                            fadeIn: entry.isFirstAudioChunk
                        });
                        entry.isFirstAudioChunk = false;
                    }
                }
            }
        }

        if (content.turnComplete || content.generationComplete) {
            // Flush any remaining tail bytes
            if (entry.pendingOutputPcm.length >= 2) {
                webrtcService.enqueueAudioChunk(waCallId, entry.pendingOutputPcm, OUTPUT_SAMPLE_RATE, {
                    fadeIn: entry.isFirstAudioChunk,
                    fadeOut: true
                });
                entry.pendingOutputPcm = Buffer.alloc(0);
            }
            webrtcService.endAudioStream(waCallId);

            const userText = entry.currentInputTranscript.trim();
            const agentText = entry.currentOutputTranscript.trim();
            entry.currentInputTranscript = '';
            entry.currentOutputTranscript = '';

            if (userText) {
                console.log(`[GeminiLive][STT] User (${waCallId}): "${userText}"`);
            }
            if (agentText) {
                console.log(`[GeminiLive][TTS] Agent (${waCallId}): "${agentText}"`);
            }

            // Save transcripts and optional agent recording
            const turnPcm = entry.turnAudioChunks.length > 0 ? Buffer.concat(entry.turnAudioChunks) : null;
            entry.turnAudioChunks = [];
            entry.isFirstAudioChunk = true;

            await this._persistTurn(entry, userText, agentText, turnPcm);

            // Check hangup keyword trigger
            if (userText && agent?.hangup_config?.enabled && typeof entry.onHangupDetected === 'function') {
                const normalized = userText.toLowerCase();
                const matchedKeyword = (agent.hangup_config.trigger_keywords || []).find(
                    (kw) => kw && normalized.includes(kw.toLowerCase())
                );
                if (matchedKeyword) {
                    console.log(`[GeminiLive] Hangup trigger "${matchedKeyword}" detected for ${waCallId}`);
                    await entry.onHangupDetected(matchedKeyword, userText);
                }
            }
        }
    }

    async _persistTurn(entry, userText, agentText, turnPcm) {
        try {
            const { callLog, agent, waCallId } = entry;
            if (!callLog?._id) return;

            let updated = false;
            const freshCallLog = await WhatsappCallLog.findById(callLog._id);
            if (!freshCallLog) return;

            if (agent?.recording_config?.enable_transcription) {
                freshCallLog.transcription_json = freshCallLog.transcription_json || [];
                if (userText) {
                    freshCallLog.transcription = (freshCallLog.transcription || '') + `\nUser: ${userText}`;
                    freshCallLog.transcription_json.push({ role: 'user', text: userText, timestamp: new Date() });
                    updated = true;
                }
                if (agentText) {
                    freshCallLog.transcription = (freshCallLog.transcription || '') + `\nAgent: ${agentText}`;
                    freshCallLog.transcription_json.push({ role: 'agent', text: agentText, timestamp: new Date() });
                    updated = true;
                }
            }

            if (agent?.recording_config?.enable_agent_recording && turnPcm && turnPcm.length > 0) {
                const recordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
                if (!fs.existsSync(recordingsDir)) fs.mkdirSync(recordingsDir, { recursive: true });
                const filename = `agent_live_${waCallId}_${Date.now()}.wav`;
                fs.writeFileSync(
                    path.join(recordingsDir, filename),
                    generateWavBuffer(turnPcm, OUTPUT_SAMPLE_RATE, 1, 16)
                );
                freshCallLog.recordings = freshCallLog.recordings || { user: [], agent: [] };
                if (!Array.isArray(freshCallLog.recordings.agent)) freshCallLog.recordings.agent = [];
                freshCallLog.recordings.agent.push(`/uploads/recordings/${filename}`);
                updated = true;
            }

            if (updated) {
                await freshCallLog.save();
            }
        } catch (err) {
            console.error('[GeminiLive] Failed to persist turn:', err.message);
        }
    }

    async executeSingleTool(entry, name, args) {
        const { agent, callLog, waCallId } = entry;
        let result = { error: 'Unknown tool' };
        try {
            if (name === 'search_products') {
                const liveRes = await getEcommerceLiveContext(agent.ecommerce, args?.query || '', '');
                if (liveRes?.matchedProduct) {
                    entry.lastMatchedProduct = liveRes.matchedProduct;
                }
                result = {
                    context: liveRes?.context || 'No matching products found.',
                    matched_product: liveRes?.matchedProduct
                        ? {
                            id: liveRes.matchedProduct.id,
                            name: liveRes.matchedProduct.name,
                            slug: liveRes.matchedProduct.slug,
                            price: liveRes.matchedProduct.sale_price || liveRes.matchedProduct.price
                        }
                        : null
                };
            } else if (name === 'get_product_details') {
                const product = await getEcommerceLiveProduct(agent.ecommerce, args?.slug || '');
                if (product) {
                    entry.lastMatchedProduct = product;
                    result = { details: formatProductContext(product, agent.ecommerce) };
                } else {
                    result = { details: 'Product not found.' };
                }
            } else if (name === 'send_whatsapp_product_message') {
                result = await this._sendWhatsAppProductCards(entry, args || {});
            } else if (name === 'transfer_call') {
                const destName = String(args?.destination_name || '').toLowerCase();
                const matched = (entry.transferExtensions || []).find(
                    e => e.name.toLowerCase() === destName || e.target === args?.target || (e.keywords || []).some(k => destName.includes(k.toLowerCase()))
                ) || (entry.transferExtensions || [])[0];
                if (!matched) {
                    result = { transferred: false, error: 'No matching transfer extension configured.' };
                } else if (entry.sipContext?.roomName && entry.sipContext?.participantIdentity) {
                    const tx = await sipLiveKitService.transferCall(
                        entry.sipContext.roomName,
                        entry.sipContext.participantIdentity,
                        matched.target,
                        matched.target_type,
                        entry.sipContext.sipHost
                    );
                    if (entry.callLog?._id) {
                        await WhatsappCallLog.updateOne(
                            { _id: entry.callLog._id },
                            { $set: { transferred_to: tx.transfer_uri } }
                        ).catch(() => {});
                    }
                    result = { ...tx, department: matched.name, message: matched.transfer_message };
                } else {
                    result = { transferred: false, pending: true, department: matched.name, target: matched.target, message: `Transfer target resolved: ${matched.name} (${matched.target}). Live SIP REFER requires an active SIP room.` };
                }
            } else if (name === 'place_ecommerce_order') {
                const od = args || {};
                const qty = Number(od.quantity);
                if (!qty || qty < 1) {
                    result = { success: false, error: 'MISSING_QUANTITY: Please ask the customer how many pieces (quantity) they want before placing the order.' };
                } else {
                    let variationInfo = null;
                    const targetProd = entry.lastMatchedProduct;
                    let vars = targetProd?.variations;
                    if (typeof vars === 'string') {
                        try { vars = JSON.parse(vars); } catch (_) { vars = []; }
                    }
                    const hasVariations = Array.isArray(vars) && vars.length > 0;
                    if (hasVariations && (!od.variation || !String(od.variation).trim())) {
                        result = { success: false, error: 'MISSING_VARIATION: This product has multiple color/size variations. Please ask the customer which exact color/size they want before placing the order.' };
                    } else {
                        if (targetProd) {
                            variationInfo = resolveProductVariation(targetProd, od.variation || '', od);
                        }
                        const orderRes = await placeEcommerceOrder(agent.ecommerce, {
                            name: od.name,
                            phone: String(od.phone || '').replace(/[^\d+]/g, ''),
                            address: od.address,
                            area: od.area || 'Inside Dhaka',
                            shipping_cost: Number(od.shipping_cost) || agent.ecommerce.shipping_inside_dhaka || 80,
                            notes: `Placed via Gemini 4 Live Voice Call (${waCallId})`,
                            products: [{
                                product_id: Number(od.product_id),
                                ...(variationInfo?.variationId ? { product_variation_id: variationInfo.variationId } : {}),
                                ...(variationInfo?.snapshot ? { variation_snapshot: variationInfo.snapshot } : {}),
                                quantity: qty,
                                price: Number(od.price)
                            }]
                        });

                        const freshCallLog = callLog?._id ? await WhatsappCallLog.findById(callLog._id) : null;
                        if (freshCallLog) {
                            freshCallLog.triggered_functions = freshCallLog.triggered_functions || [];
                            freshCallLog.triggered_functions.push({
                                function_id: 'valokichu_place_order',
                                function_name: 'place_ecommerce_order',
                                matched_keyword: 'gemini_live_order',
                                triggered_at: new Date(),
                                executed_at: new Date(),
                                result: orderRes
                            });
                            await freshCallLog.save().catch(() => {});
                        }

                        result = orderRes;
                    }
                }
            }
        } catch (err) {
            console.error(`[GeminiLive][Tool] ${name} failed:`, err.message);
            result = { success: false, error: err.message };
        }
        return result;
    }

    async _handleToolCalls(entry, functionCalls) {
        const { waCallId } = entry;
        const functionResponses = [];

        for (const call of functionCalls) {
            const { id, name, args } = call;
            console.log(`[GeminiLive][Tool] Executing ${name} for ${waCallId}`, args);
            const result = await this.executeSingleTool(entry, name, args);
            functionResponses.push({
                id,
                name,
                response: { result }
            });
        }

        if (entry.session && !entry.closed) {
            try {
                entry.session.sendToolResponse({ functionResponses });
            } catch (err) {
                console.error('[GeminiLive] Failed to send tool response:', err.message);
            }
        }
    }

    async _sendWhatsAppProductCards(entry, { slug, query, note }) {
        const { agent, callLog, waCallId } = entry;
        try {
            if (!callLog?.contact_id) {
                return { sent: false, error: 'Missing caller contact_id for WhatsApp messaging.' };
            }

            let phoneDoc = callLog.phone_number_id
                ? await WhatsappPhoneNumber.findOne({
                    phone_number_id: callLog.phone_number_id,
                    deleted_at: null
                }).populate('waba_id').lean()
                : null;

            if (!phoneDoc && agent?.user_id) {
                phoneDoc = await WhatsappPhoneNumber.findOne({
                    user_id: agent.user_id,
                    deleted_at: null
                }).sort({ is_active: -1, updated_at: -1 }).populate('waba_id').lean();
            }

            if (!phoneDoc) {
                return { sent: false, error: 'WhatsApp phone number configuration not found.' };
            }

            const productsToSend = [];
            if (slug) {
                const product = await getEcommerceLiveProduct(agent.ecommerce, slug);
                if (product) productsToSend.push(product);
            } else if (entry.lastMatchedProduct && !query) {
                productsToSend.push(entry.lastMatchedProduct);
            }

            if (productsToSend.length === 0 && query) {
                const liveRes = await getEcommerceLiveContext(agent.ecommerce, query, '');
                if (liveRes?.matchedProduct) {
                    productsToSend.push(liveRes.matchedProduct);
                }
                // Extract any additional product slugs from search context (up to 3 total)
                const slugMatches = [...(liveRes?.context || '').matchAll(/\/products\/([a-zA-Z0-9_-]+)/g)]
                    .map(m => m[1]);
                for (const s of [...new Set(slugMatches)]) {
                    if (productsToSend.length >= 3) break;
                    if (productsToSend.some(p => p.slug === s)) continue;
                    const p = await getEcommerceLiveProduct(agent.ecommerce, s);
                    if (p) productsToSend.push(p);
                }
            }

            if (productsToSend.length === 0) {
                return { sent: false, error: 'No matching products found to send.' };
            }

            const curr = agent.ecommerce?.currency || '৳';
            const storeUrl = (agent.ecommerce?.store_url || '').replace(/\/$/, '');
            const sentSummary = [];

            for (let i = 0; i < productsToSend.length; i++) {
                const p = productsToSend[i];
                const price = p.sale_price || p.price;
                const link = storeUrl ? `${storeUrl}/products/${p.slug}` : p.slug;
                const imageUrl = resolveProductImageUrl(p, agent.ecommerce);
                const header = i === 0 && note ? `${note}\n\n` : '';
                let vars = p.variations;
                if (typeof vars === 'string') {
                    try { vars = JSON.parse(vars); } catch (_) { vars = []; }
                }
                const colors = [...new Set((Array.isArray(vars) ? vars : []).map(v => (v.color || '').trim()).filter(Boolean))];
                const sizes = [...new Set((Array.isArray(vars) ? vars : []).map(v => (v.attributes?.Size || v.size || '').trim()).filter(Boolean))];
                const varLines = [];
                if (colors.length > 0) varLines.push(`🎨 কালার: ${colors.slice(0, 10).join(', ')}`);
                if (sizes.length > 0) varLines.push(`📏 সাইজ: ${sizes.slice(0, 10).join(', ')}`);
                const varBlock = varLines.length > 0 ? `\n${varLines.join('\n')}` : '';

                const caption = `${header}🛍️ *${p.name}*\n💰 দাম: ${curr}${price}${varBlock}\n🔗 লিংক: ${link}\n\nকাইন্ডলি দেখে জানান কোন ${varLines.length > 0 ? 'কালার/সাইজটি' : 'প্রোডাক্টটি'} এবং কয় পিস নিতে চান!`;

                await unifiedWhatsAppService.sendMessage(agent.user_id, {
                    whatsappPhoneNumber: phoneDoc,
                    contactId: callLog.contact_id,
                    messageType: imageUrl ? 'image' : 'text',
                    ...(imageUrl ? { mediaUrl: imageUrl } : {}),
                    messageText: caption
                });

                sentSummary.push({ id: p.id, name: p.name, slug: p.slug, price });
                entry.lastMatchedProduct = p;
            }

            console.log(`[GeminiLive][WhatsApp] Sent ${sentSummary.length} product message(s) to contact ${callLog.contact_id} during call ${waCallId}`);
            return {
                sent: true,
                count: sentSummary.length,
                products: sentSummary
            };
        } catch (err) {
            console.error(`[GeminiLive][WhatsApp] Failed sending product message during call ${waCallId}:`, err.message);
            return { sent: false, error: err.message };
        }
    }

    sendAudioFrame(waCallId, int16Samples) {
        const entry = this.sessions.get(waCallId);
        if (!entry || entry.closed || !entry.session) return;

        const buf = Buffer.allocUnsafe(int16Samples.length * 2);
        for (let i = 0; i < int16Samples.length; i++) {
            buf.writeInt16LE(int16Samples[i], i * 2);
        }

        entry.audioBatch.push(buf);
        if (entry.audioBatch.length >= SEND_BATCH_FRAMES) {
            const merged = Buffer.concat(entry.audioBatch);
            entry.audioBatch = [];
            try {
                entry.session.sendRealtimeInput({
                    audio: {
                        data: merged.toString('base64'),
                        mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`
                    }
                });
            } catch (err) {
                console.error(`[GeminiLive] Failed to send audio chunk for ${waCallId}:`, err.message);
            }
        }
    }

    async speakPersonalizedGreeting(waCallId, fallbackWelcomeText, callLog) {
        const entry = this.sessions.get(waCallId);
        if (!entry || entry.closed || !entry.session) return;

        console.log(`[GeminiLive][TTS] Sending instant natural CS greeting for ${waCallId}`);
        entry.session.sendRealtimeInput({
            text: `The call JUST connected right now! Answer IMMEDIATELY like a real, warm Bangladeshi customer service agent picking up the phone. Say 1 very short natural sentence in Bengali (e.g. if you know their name from UNIFIED CUSTOMER MEMORY: "জি [নাম] ভাই/স্যার, ভালোকিছু থেকে বলছি—বলুন!"; or if unknown: "জি স্যার, ভালোকিছু থেকে বলছি—বলুন!"). Keep it super brief and human. Do NOT say robotic phrases like "আমি আপনাকে কীভাবে সহায়তা করতে পারি?" or "আমি আপনাকে কী সাহায্য করতে পারি?". Context reference: "${fallbackWelcomeText}".`
        });
    }

    async speakPersonalizedGreeting(waCallId, fallbackWelcomeText, callLog) {
        const entry = this.sessions.get(waCallId);
        if (!entry || entry.closed || !entry.session) return;

        console.log(`[GeminiLive][TTS] Sending instant natural CS greeting for ${waCallId}`);
        entry.session.sendRealtimeInput({
            text: `The call JUST connected right now! Answer IMMEDIATELY like a real, warm Bangladeshi customer service agent picking up the phone. Say 1 very short natural sentence in Bengali (e.g. if you know their name from UNIFIED CUSTOMER MEMORY: "জি [নাম] ভাই/স্যার, ভালোকিছু থেকে বলছি—বলুন!"; or if unknown: "জি স্যার, ভালোকিছু থেকে বলছি—বলুন!"). Keep it super brief and human. Do NOT say robotic phrases like "আমি আপনাকে কীভাবে সহায়তা করতে পারি?" or "আমি আপনাকে কী সাহায্য করতে পারি?". Context reference: "${fallbackWelcomeText}".`
        });
    }

    async speakText(waCallId, text, agent, callLog) {
        if (!text || !text.trim()) return;

        const entry = this.sessions.get(waCallId);
        if (entry && !entry.closed && entry.session) {
            console.log(`[GeminiLive][TTS] Speaking via active session (${waCallId}): "${text}"`);
            entry.session.sendRealtimeInput({
                text: `Please say the following message naturally and warmly verbatim, without adding extra commentary: ${text}`
            });
            return;
        }

        // One-shot fallback session if no persistent call session is active yet
        const apiKey = this._resolveApiKey(agent);
        if (!apiKey) {
            console.warn('[GeminiLive][TTS] No Gemini API key available for speakText.');
            return;
        }

        const ai = this._createClient(apiKey);
        const voiceName = resolveGeminiVoiceName(agent);
        console.log(`[GeminiLive][TTS] One-shot speak for ${waCallId} (voice=${voiceName}): "${text}"`);

        let pendingBuf = Buffer.alloc(0);
        const allChunks = [];
        let isFirst = true;

        await new Promise(async (resolve, reject) => {
            let tempSession = null;
            const timeout = setTimeout(() => {
                try { tempSession?.close(); } catch (_) {}
                webrtcService.endAudioStream(waCallId);
                resolve();
            }, 20000);

            try {
                tempSession = await ai.live.connect({
                    model: LIVE_MODEL,
                    config: {
                        responseModalities: ['audio'],
                        systemInstruction: {
                            parts: [{ text: 'Read the user text aloud naturally and clearly verbatim without adding anything extra.' }]
                        },
                        speechConfig: {
                            voiceConfig: {
                                prebuiltVoiceConfig: { voiceName }
                            }
                        },
                        thinkingConfig: { thinkingLevel: 'minimal' }
                    },
                    callbacks: {
                        onmessage: (msg) => {
                            const sc = msg?.serverContent;
                            if (sc?.modelTurn?.parts?.length) {
                                for (const part of sc.modelTurn.parts) {
                                    if (part?.inlineData?.data) {
                                        const chunk = Buffer.from(part.inlineData.data, 'base64');
                                        allChunks.push(chunk);
                                        if (waCallId) {
                                            if (isFirst) webrtcService.beginAudioStream(waCallId);
                                            pendingBuf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, chunk]) : chunk;
                                            const complete = Math.floor(pendingBuf.length / FRAME_BYTES_24K) * FRAME_BYTES_24K;
                                            if (complete > 0) {
                                                webrtcService.enqueueAudioChunk(waCallId, pendingBuf.subarray(0, complete), OUTPUT_SAMPLE_RATE, { fadeIn: isFirst });
                                                pendingBuf = pendingBuf.subarray(complete);
                                                isFirst = false;
                                            }
                                        }
                                    }
                                }
                            }
                            if (sc?.turnComplete || sc?.generationComplete) {
                                if (waCallId && pendingBuf.length >= 2) {
                                    webrtcService.enqueueAudioChunk(waCallId, pendingBuf, OUTPUT_SAMPLE_RATE, { fadeIn: isFirst, fadeOut: true });
                                }
                                if (waCallId) webrtcService.endAudioStream(waCallId);
                                clearTimeout(timeout);
                                try { tempSession?.close(); } catch (_) {}
                                resolve();
                            }
                        },
                        onerror: (err) => {
                            clearTimeout(timeout);
                            if (waCallId) webrtcService.endAudioStream(waCallId);
                            reject(err);
                        },
                        onclose: () => {
                            clearTimeout(timeout);
                            if (waCallId) webrtcService.endAudioStream(waCallId);
                            resolve();
                        }
                    }
                });

                tempSession.sendRealtimeInput({ text });
            } catch (err) {
                clearTimeout(timeout);
                reject(err);
            }
        });

        // Save agent recording & transcript if requested
        if (callLog?._id && agent?.recording_config?.enable_agent_recording && allChunks.length > 0) {
            try {
                const recordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
                if (!fs.existsSync(recordingsDir)) fs.mkdirSync(recordingsDir, { recursive: true });
                const filename = `agent_live_${waCallId || 'unknown'}_${Date.now()}.wav`;
                fs.writeFileSync(
                    path.join(recordingsDir, filename),
                    generateWavBuffer(Buffer.concat(allChunks), OUTPUT_SAMPLE_RATE, 1, 16)
                );
                const fresh = await WhatsappCallLog.findById(callLog._id);
                if (fresh) {
                    fresh.recordings = fresh.recordings || { user: [], agent: [] };
                    fresh.recordings.agent.push(`/uploads/recordings/${filename}`);
                    if (agent.recording_config?.enable_transcription) {
                        fresh.transcription = (fresh.transcription || '') + `\nAgent: ${text}`;
                        fresh.transcription_json = fresh.transcription_json || [];
                        fresh.transcription_json.push({ role: 'agent', text, timestamp: new Date() });
                    }
                    await fresh.save();
                }
            } catch (err) {
                console.error('[GeminiLive][TTS] Failed saving recording/transcript:', err.message);
            }
        }
    }

    async transcribeAudio(pcmBuffer, apiKey, sampleRate = INPUT_SAMPLE_RATE) {
        if (!pcmBuffer || pcmBuffer.length === 0) return '';
        const key = apiKey || process.env.GEMINI_API_KEY;
        if (!key) return '';

        const ai = this._createClient(key);
        let finalTranscript = '';

        await new Promise(async (resolve) => {
            let session = null;
            const timeout = setTimeout(() => {
                try { session?.close(); } catch (_) {}
                resolve();
            }, 15000);

            try {
                session = await ai.live.connect({
                    model: TRANSCRIBE_MODEL,
                    config: {
                        responseModalities: ['TEXT'],
                        inputAudioTranscription: {
                            mode: 'SMART'
                        }
                    },
                    callbacks: {
                        onmessage: (msg) => {
                            const sc = msg?.serverContent;
                            if (sc?.inputTranscription) {
                                finalTranscript = sc.inputTranscription.text ?? '';
                            }
                            if (sc?.generationComplete || sc?.turnComplete) {
                                clearTimeout(timeout);
                                try { session?.close(); } catch (_) {}
                                resolve();
                            }
                        },
                        onerror: (err) => {
                            console.error('[GeminiLive][STT] Transcription error:', err?.message || err);
                            clearTimeout(timeout);
                            resolve();
                        },
                        onclose: () => {
                            clearTimeout(timeout);
                            resolve();
                        }
                    }
                });

                const chunkSize = 3200; // 100ms of 16kHz 16-bit mono PCM
                for (let offset = 0; offset < pcmBuffer.length; offset += chunkSize) {
                    const chunk = pcmBuffer.subarray(offset, offset + chunkSize);
                    session.sendRealtimeInput({
                        audio: {
                            data: chunk.toString('base64'),
                            mimeType: `audio/pcm;rate=${sampleRate}`
                        }
                    });
                }
                session.sendRealtimeInput({ audioStreamEnd: true });
            } catch (err) {
                console.error('[GeminiLive][STT] Failed to connect:', err.message);
                clearTimeout(timeout);
                resolve();
            }
        });

        return finalTranscript.trim();
    }

    closeSession(waCallId) {
        const entry = this.sessions.get(waCallId);
        if (!entry) return;

        entry.closed = true;
        this.sessions.delete(waCallId);
        try {
            entry.session?.close();
        } catch (err) {
            console.error(`[GeminiLive] Error closing session ${waCallId}:`, err.message);
        }
        console.log(`[GeminiLive] Closed session for ${waCallId}`);
    }
}

export default new GeminiLiveService();
