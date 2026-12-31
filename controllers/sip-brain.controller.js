import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
    Contact,
    SipConfig,
    WhatsappCallAgent,
    WhatsappCallLog
} from '../models/index.js';
import callAutomationService from '../services/whatsapp/call-automation.service.js';
import geminiLiveService, {
    buildEcommerceTools,
    buildTransferTool,
    buildVoiceSystemPrompt,
    resolveGeminiVoiceName
} from '../services/whatsapp/gemini-live.service.js';
import { getEcommerceLiveProduct } from '../utils/automated-response.service.js';

export function verifySipBrainSecret(req, res, next) {
    const expected = (process.env.SIP_BRAIN_SECRET || process.env.LIVEKIT_API_SECRET || '').trim();
    const provided = String(req.headers['x-sip-brain-secret'] || '').trim();
    if (!expected || !provided || expected.length !== provided.length) {
        return res.status(401).json({ success: false, message: 'Unauthorized SIP brain request' });
    }
    const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
    if (!ok) {
        return res.status(401).json({ success: false, message: 'Unauthorized SIP brain request' });
    }
    return next();
}

function normalizeBdPhone(raw) {
    let digits = String(raw || '').replace(/[^\d]/g, '');
    if (/^01\d{9}$/.test(digits)) {
        digits = `88${digits}`;
    } else if (/^1\d{9}$/.test(digits)) {
        digits = `880${digits}`;
    }
    return digits;
}

async function resolveSipConfigAndAgent({ callerNumber, calledNumber, agentId, workspaceId }) {
    let sipConfig = null;
    const cleanCalled = String(calledNumber || '').replace(/[^\d]/g, '');

    if (workspaceId) {
        sipConfig = await SipConfig.findOne({ workspace_id: workspaceId, enabled: true }).lean();
    }
    if (!sipConfig && cleanCalled) {
        const suffix = cleanCalled.slice(-8);
        sipConfig = await SipConfig.findOne({
            enabled: true,
            $or: [
                { inbound_number: { $regex: suffix } },
                { sip_username: cleanCalled },
                { ai_extension: cleanCalled }
            ]
        }).sort({ updated_at: -1 }).lean();
    }
    if (!sipConfig) {
        sipConfig = await SipConfig.findOne({ enabled: true }).sort({ updated_at: -1 }).lean();
    }

    let agent = null;
    if (agentId) {
        agent = await WhatsappCallAgent.findOne({ _id: agentId, deleted_at: null }).lean();
    }
    if (!agent && sipConfig?.call_agent_id) {
        agent = await WhatsappCallAgent.findOne({ _id: sipConfig.call_agent_id, deleted_at: null }).lean();
    }
    if (!agent) {
        agent = await WhatsappCallAgent.findOne({ deleted_at: null, 'sip_config.enabled': true })
            .sort({ updated_at: -1 })
            .lean();
    }
    return { sipConfig, agent };
}

export const initInboundBrain = async (req, res) => {
    try {
        const {
            room_name,
            caller_number,
            called_number,
            participant_identity,
            agent_id,
            workspace_id
        } = req.body || {};

        if (!room_name) {
            return res.status(400).json({ success: false, message: 'room_name is required' });
        }

        const { sipConfig, agent } = await resolveSipConfigAndAgent({
            callerNumber: caller_number,
            calledNumber: called_number,
            agentId: agent_id,
            workspaceId: workspace_id
        });

        if (!agent) {
            return res.status(404).json({ success: false, message: 'No active AI Call Agent configured for SIP' });
        }

        const transferExtensions = (sipConfig?.transfer_extensions?.length
            ? sipConfig.transfer_extensions
            : agent?.sip_config?.transfer_extensions) || [];
        const fromExt = sipConfig?.inbound_number || sipConfig?.ai_extension || agent?.sip_config?.ai_extension || '100';
        const normalizedCaller = normalizeBdPhone(caller_number);
        const displayCaller = String(caller_number || '').trim() || 'Unknown';

        let contact = null;
        if (normalizedCaller.length >= 6) {
            const suffix = normalizedCaller.slice(-10);
            contact = await Contact.findOne({
                user_id: agent.user_id,
                phone_number: { $regex: suffix }
            });
            if (!contact && /^8801\d{9}$/.test(normalizedCaller)) {
                contact = await Contact.create({
                    user_id: agent.user_id,
                    workspace_id: sipConfig?.workspace_id || undefined,
                    phone_number: normalizedCaller,
                    name: displayCaller,
                    source: 'sip_inbound'
                }).catch(() => null);
            }
        }

        let callLog = await WhatsappCallLog.findOne({ wa_call_id: room_name });
        if (!callLog) {
            callLog = await WhatsappCallLog.create({
                user_id: agent.user_id,
                contact_id: contact?._id || null,
                phone_number_id: fromExt,
                agent_id: agent._id,
                wa_call_id: room_name,
                channel: 'sip',
                call_type: 'inbound',
                status: 'answered',
                start_time: new Date(),
                metadata: {
                    caller_number: displayCaller,
                    normalized_caller: normalizedCaller,
                    called_number: called_number || fromExt,
                    sip_host: sipConfig?.sip_host || agent?.sip_config?.sip_host || '',
                    participant_identity: participant_identity || null,
                    handled_by: 'bd_sip_voice_worker'
                }
            });
        }

        const unifiedMemory = await callAutomationService.buildUnifiedCustomerMemory(callLog);
        const systemInstruction = buildVoiceSystemPrompt(agent, {
            unifiedMemory,
            transferExtensions
        });

        const isEcommerceEnabled = Boolean(agent?.ecommerce?.enabled);
        const activeTransferExts = transferExtensions.filter(e => e && e.is_active !== false && e.target);
        const tools = isEcommerceEnabled
            ? buildEcommerceTools(activeTransferExts)
            : (activeTransferExts.length > 0 ? [{ functionDeclarations: [buildTransferTool(activeTransferExts)] }] : null);

        return res.json({
            success: true,
            data: {
                call_log_id: String(callLog._id),
                agent_id: String(agent._id),
                agent_name: agent.name,
                caller_name: contact?.name || displayCaller,
                caller_number: normalizedCaller || displayCaller,
                welcome_message: agent.welcome_message || 'জি স্যার, ভালোকিছু থেকে বলছি—বলুন!',
                system_instruction: systemInstruction,
                gemini_api_key: agent?.ai_config?.api_key || process.env.GEMINI_API_KEY || '',
                gemini_model: process.env.GEMINI_LIVE_MODEL || 'gemini-4-live',
                voice_name: resolveGeminiVoiceName(agent),
                sip_host: sipConfig?.sip_host || agent?.sip_config?.sip_host || '',
                transfer_extensions: activeTransferExts,
                tools: tools || []
            }
        });
    } catch (error) {
        console.error('[SIP Brain] initInboundBrain error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const executeBrainTool = async (req, res) => {
    try {
        const {
            call_log_id,
            room_name,
            participant_identity,
            sip_host,
            tool_name,
            args,
            last_matched_slug
        } = req.body || {};

        if (!tool_name) {
            return res.status(400).json({ success: false, message: 'tool_name is required' });
        }

        const callLog = call_log_id
            ? await WhatsappCallLog.findById(call_log_id)
            : await WhatsappCallLog.findOne({ wa_call_id: room_name });

        if (!callLog) {
            return res.status(404).json({ success: false, message: 'Call log not found' });
        }

        const agent = await WhatsappCallAgent.findById(callLog.agent_id).lean();
        if (!agent) {
            return res.status(404).json({ success: false, message: 'Agent not found' });
        }

        const sipConfig = await SipConfig.findOne({ user_id: agent.user_id, enabled: true }).lean();
        const transferExtensions = (sipConfig?.transfer_extensions?.length
            ? sipConfig.transfer_extensions
            : agent?.sip_config?.transfer_extensions) || [];

        let lastMatchedProduct = null;
        if (last_matched_slug && agent?.ecommerce?.enabled) {
            lastMatchedProduct = await getEcommerceLiveProduct(agent.ecommerce, last_matched_slug).catch(() => null);
        }

        const entry = {
            waCallId: room_name || callLog.wa_call_id,
            agent,
            callLog,
            transferExtensions: transferExtensions.filter(e => e && e.is_active !== false && e.target),
            lastMatchedProduct,
            sipContext: {
                roomName: room_name || callLog.wa_call_id,
                participantIdentity: participant_identity || callLog?.metadata?.participant_identity,
                sipHost: sip_host || sipConfig?.sip_host || agent?.sip_config?.sip_host || ''
            }
        };

        const result = await geminiLiveService.executeSingleTool(entry, tool_name, args || {});

        return res.json({
            success: true,
            data: {
                result,
                last_matched_slug: entry.lastMatchedProduct?.slug || last_matched_slug || null
            }
        });
    } catch (error) {
        console.error('[SIP Brain] executeBrainTool error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const finalizeBrainCallLog = async (req, res) => {
    try {
        const {
            call_log_id,
            room_name,
            duration_sec,
            transcription,
            transcription_json
        } = req.body || {};

        const callLog = call_log_id
            ? await WhatsappCallLog.findById(call_log_id)
            : await WhatsappCallLog.findOne({ wa_call_id: room_name });

        if (!callLog) {
            return res.status(404).json({ success: false, message: 'Call log not found' });
        }

        const endTime = new Date();
        const dur = Number(duration_sec);
        const computedDuration = !Number.isNaN(dur) && dur >= 0
            ? Math.round(dur)
            : (callLog.start_time ? Math.max(0, Math.round((endTime.getTime() - new Date(callLog.start_time).getTime()) / 1000)) : 0);

        callLog.status = 'completed';
        callLog.end_time = endTime;
        callLog.duration = computedDuration;

        if (transcription) {
            callLog.transcription = transcription;
        }
        if (transcription_json) {
            try {
                callLog.transcription_json = typeof transcription_json === 'string'
                    ? JSON.parse(transcription_json)
                    : transcription_json;
            } catch (_) {
                // ignore malformed json
            }
        }

        if (req.file) {
            const recordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
            if (!fs.existsSync(recordingsDir)) fs.mkdirSync(recordingsDir, { recursive: true });
            const safeRoom = String(room_name || callLog.wa_call_id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'sip';
            const filename = `sip_ai_${safeRoom}_${Date.now()}.wav`;
            fs.writeFileSync(path.join(recordingsDir, filename), req.file.buffer);
            const publicPath = `/uploads/recordings/${filename}`;
            callLog.recording_url = publicPath;
            callLog.recordings = callLog.recordings || { user: [], agent: [] };
            if (!Array.isArray(callLog.recordings.agent)) callLog.recordings.agent = [];
            callLog.recordings.agent.push(publicPath);
        }

        await callLog.save();

        return res.json({
            success: true,
            message: 'Inbound AI SIP call log saved',
            data: { call_log_id: String(callLog._id), duration: computedDuration }
        });
    } catch (error) {
        console.error('[SIP Brain] finalizeBrainCallLog error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const getAllActiveTrunks = async (_req, res) => {
    try {
        const [sipConfigs, agents] = await Promise.all([
            SipConfig.find({ enabled: true }).sort({ updated_at: -1 }).lean(),
            WhatsappCallAgent.find({ deleted_at: null, 'sip_config.enabled': true })
                .sort({ updated_at: -1 })
                .lean()
        ]);

        const seen = new Set();
        const trunks = [];

        for (const cfg of sipConfigs) {
            if (!cfg.sip_host || !cfg.sip_username || !cfg.sip_password) continue;
            const port = Number(cfg.sip_port || 5060);
            const key = `${cfg.sip_host}:${port}:${cfg.sip_username}`;
            if (seen.has(key)) continue;
            seen.add(key);

            trunks.push({
                tenant_key: `sc_${String(cfg._id)}`,
                user_id: String(cfg.user_id),
                workspace_id: cfg.workspace_id ? String(cfg.workspace_id) : '',
                agent_id: cfg.call_agent_id ? String(cfg.call_agent_id) : '',
                sip_host: String(cfg.sip_host).trim(),
                sip_port: port,
                transport: String(cfg.transport || 'TCP').toUpperCase(),
                sip_username: String(cfg.sip_username).trim(),
                sip_password: String(cfg.sip_password),
                inbound_number: String(cfg.inbound_number || cfg.ai_extension || cfg.sip_username).trim(),
                ai_extension: String(cfg.ai_extension || cfg.sip_username).trim()
            });
        }

        for (const ag of agents) {
            const sc = ag.sip_config || {};
            if (!sc.sip_host || !sc.sip_username || !sc.sip_password) continue;
            const port = Number(sc.sip_port || 5060);
            const key = `${sc.sip_host}:${port}:${sc.sip_username}`;
            if (seen.has(key)) continue;
            seen.add(key);

            trunks.push({
                tenant_key: `ag_${String(ag._id)}`,
                user_id: String(ag.user_id),
                workspace_id: '',
                agent_id: String(ag._id),
                sip_host: String(sc.sip_host).trim(),
                sip_port: port,
                transport: String(sc.transport || 'TCP').toUpperCase(),
                sip_username: String(sc.sip_username).trim(),
                sip_password: String(sc.sip_password),
                inbound_number: String(sc.inbound_number || sc.ai_extension || sc.sip_username).trim(),
                ai_extension: String(sc.ai_extension || sc.sip_username).trim()
            });
        }

        return res.json({ success: true, data: trunks });
    } catch (error) {
        console.error('[SIP Brain] getAllActiveTrunks error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export default {
    verifySipBrainSecret,
    initInboundBrain,
    executeBrainTool,
    finalizeBrainCallLog,
    getAllActiveTrunks
};
