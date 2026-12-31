import fs from 'fs';
import path from 'path';
import { SipConfig, WhatsappCallAgent, WhatsappCallLog, Contact } from '../models/index.js';
import sipLiveKitService from '../services/sip/sip-livekit.service.js';

const resolveWorkspaceId = (req) => {
    const raw = req.query?.workspace_id || req.body?.workspace_id || req.headers?.['x-workspace-id'] || null;
    if (!raw || raw === 'null' || raw === 'undefined') return null;
    return raw;
};

export const getSipConfig = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);

        const [config, agents, livekitStatus] = await Promise.all([
            SipConfig.findOne({ user_id: userId, workspace_id: workspaceId })
                .populate('call_agent_id', 'name ai_config.model_id voice_config.tts_provider is_active')
                .lean(),
            WhatsappCallAgent.find({ user_id: userId, deleted_at: null })
                .select('name ai_config.model_id is_active')
                .sort({ created_at: -1 })
                .lean(),
            sipLiveKitService.getStatus()
        ]);

        // Never leak raw SIP password back to UI; send masked indicator if saved
        const safeConfig = config
            ? {
                ...config,
                has_password: Boolean(config.sip_password),
                sip_password: config.sip_password ? '••••••••' : ''
            }
            : {
                enabled: false,
                name: 'Primary SIP Trunk',
                sip_host: '',
                sip_port: 5060,
                transport: 'TCP',
                sip_username: '',
                sip_password: '',
                has_password: false,
                inbound_number: '',
                ai_extension: '1000',
                call_agent_id: null,
                transfer_extensions: [],
                sync_status: 'unsynced',
                last_synced_at: null,
                last_sync_error: null
            };

        return res.json({
            success: true,
            data: {
                config: safeConfig,
                agents,
                livekit: livekitStatus
            }
        });
    } catch (error) {
        console.error('[SIP] getSipConfig error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const updateSipConfig = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);
        const body = req.body || {};

        let config = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId });
        if (!config) {
            config = new SipConfig({ user_id: userId, workspace_id: workspaceId });
        }

        const fields = ['enabled', 'name', 'sip_host', 'sip_port', 'transport', 'sip_username', 'inbound_number', 'ai_extension', 'call_agent_id'];
        for (const f of fields) {
            if (body[f] !== undefined) {
                config[f] = f === 'call_agent_id' && !body[f] ? null : body[f];
            }
        }

        // Only overwrite password if user entered a new non-masked value
        if (typeof body.sip_password === 'string' && body.sip_password.trim() && body.sip_password !== '••••••••') {
            config.sip_password = body.sip_password.trim();
        }

        if (Array.isArray(body.transfer_extensions)) {
            config.transfer_extensions = body.transfer_extensions
                .filter(ext => ext && ext.name && ext.target)
                .map(ext => ({
                    name: String(ext.name).trim(),
                    target_type: ext.target_type === 'phone' ? 'phone' : 'extension',
                    target: String(ext.target).trim(),
                    keywords: Array.isArray(ext.keywords)
                        ? ext.keywords.map(k => String(k).trim()).filter(Boolean)
                        : String(ext.keywords || '').split(',').map(k => k.trim()).filter(Boolean),
                    description: String(ext.description || '').trim(),
                    transfer_message: String(ext.transfer_message || 'জি স্যার, আমি আপনাকে আমাদের প্রতিনিধির কাছে ট্রান্সফার করছি—একটু লাইনে থাকুন।').trim(),
                    is_active: ext.is_active !== false
                }));
        }

        await config.save();
        if (config.enabled && config.sip_host && config.sip_username && config.sip_password) {
            sipLiveKitService.syncWorkspaceTrunk(config)
                .then(async (ids) => {
                    Object.assign(config, ids, { sync_status: 'synced', last_synced_at: new Date(), last_sync_error: null });
                    await config.save().catch(() => {});
                    await sipLiveKitService.syncBdPbxRegistrations();
                })
                .catch(() => {});
        } else {
            sipLiveKitService.syncBdPbxRegistrations().catch(() => {});
        }

        return res.json({
            success: true,
            message: 'SIP / PBX configuration saved successfully',
            data: {
                ...config.toObject(),
                has_password: Boolean(config.sip_password),
                sip_password: config.sip_password ? '••••••••' : ''
            }
        });
    } catch (error) {
        console.error('[SIP] updateSipConfig error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const syncSipTrunk = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);

        const config = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId });
        if (!config) {
            return res.status(404).json({ success: false, message: 'Please save your SIP configuration first.' });
        }

        try {
            const syncIds = await sipLiveKitService.syncWorkspaceTrunk(config);
            config.livekit_outbound_trunk_id = syncIds.livekit_outbound_trunk_id;
            config.livekit_inbound_trunk_id = syncIds.livekit_inbound_trunk_id;
            config.livekit_dispatch_rule_id = syncIds.livekit_dispatch_rule_id;
            config.sync_status = 'synced';
            config.last_synced_at = new Date();
            config.last_sync_error = null;
            await config.save();
            await sipLiveKitService.syncBdPbxRegistrations();

            return res.json({
                success: true,
                message: 'SIP trunks & inbound dispatch rule synced with LiveKit PBX!',
                data: {
                    ...config.toObject(),
                    has_password: Boolean(config.sip_password),
                    sip_password: config.sip_password ? '••••••••' : ''
                }
            });
        } catch (syncErr) {
            config.sync_status = 'error';
            config.last_sync_error = syncErr.message;
            await config.save();
            return res.status(500).json({
                success: false,
                message: `Failed to sync SIP trunk with LiveKit: ${syncErr.message}`
            });
        }
    } catch (error) {
        console.error('[SIP] syncSipTrunk error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const initiateSipOutboundCall = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);
        const { to_number, contact_name } = req.body || {};

        if (!to_number || !String(to_number).trim()) {
            return res.status(400).json({ success: false, message: 'to_number is required' });
        }

        const config = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId });
        if (!config || !config.livekit_outbound_trunk_id) {
            return res.status(400).json({ success: false, message: 'SIP trunk is not configured or synced yet.' });
        }

        const cleanTo = String(to_number).trim();
        const roomName = `sip-out-${workspaceId || userId}-${Date.now()}`;
        const participant = await sipLiveKitService.makeOutboundCall(
            config,
            cleanTo,
            roomName,
            contact_name || cleanTo
        );

        let contact = await Contact.findOne({ user_id: userId, phone_number: { $regex: cleanTo.replace(/[^\d]/g, '').slice(-10) } });
        await WhatsappCallLog.create({
            user_id: userId,
            contact_id: contact?._id || null,
            phone_number_id: config.inbound_number || config.sip_username || 'sip',
            agent_id: config.call_agent_id || null,
            wa_call_id: roomName,
            channel: 'sip',
            call_type: 'outbound',
            initiated_by: req.user._id || userId,
            status: 'ringing',
            start_time: new Date(),
            metadata: { to_number: cleanTo, contact_name: contact_name || cleanTo, sip_participant_id: participant?.participantIdentity }
        }).catch((err) => console.warn('[SIP] Failed to create outbound call log:', err.message));

        return res.json({
            success: true,
            message: `Outbound SIP call initiated to ${cleanTo}`,
            data: { room_name: roomName, participant }
        });
    } catch (error) {
        console.error('[SIP] initiateSipOutboundCall error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const transferActiveSipCall = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);
        const { room_name, participant_identity, extension_id, target, target_type } = req.body || {};

        if (!room_name || !participant_identity) {
            return res.status(400).json({ success: false, message: 'room_name and participant_identity are required' });
        }

        const config = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId });
        let resolvedTarget = target;
        let resolvedType = target_type || 'extension';

        if (!resolvedTarget && extension_id && config) {
            const ext = (config.transfer_extensions || []).id(extension_id);
            if (!ext) {
                return res.status(404).json({ success: false, message: 'Transfer extension not found' });
            }
            resolvedTarget = ext.target;
            resolvedType = ext.target_type;
        }

        const result = await sipLiveKitService.transferCall(
            room_name,
            participant_identity,
            resolvedTarget,
            resolvedType,
            config?.sip_host || ''
        );

        await WhatsappCallLog.updateOne(
            { wa_call_id: room_name },
            { $set: { transferred_to: result.transfer_uri } }
        ).catch(() => {});

        return res.json({
            success: true,
            message: `Call transferred to ${result.transfer_uri}`,
            data: result
        });
    } catch (error) {
        console.error('[SIP] transferActiveSipCall error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const getActiveSipExtension = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);

        // 1. Prefer workspace SipConfig
        const sipCfg = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId, enabled: true })
            .select('name sip_host ai_extension inbound_number sip_username sync_status call_agent_id livekit_outbound_trunk_id')
            .lean();

        if (sipCfg) {
            return res.json({
                success: true,
                data: {
                    enabled: true,
                    extension: sipCfg.ai_extension || sipCfg.sip_username || '100',
                    sip_host: sipCfg.sip_host || '',
                    inbound_number: sipCfg.inbound_number || '',
                    source: 'sip_config',
                    synced: Boolean(sipCfg.livekit_outbound_trunk_id)
                }
            });
        }

        // 2. Fallback to any active CallAgent owned by this user with sip_config.enabled=true (Step 5 config!)
        const agent = await WhatsappCallAgent.findOne({
            user_id: userId,
            deleted_at: null,
            'sip_config.enabled': true
        })
            .select('name sip_config.sip_host sip_config.ai_extension sip_config.sip_username sip_config.inbound_number')
            .sort({ updated_at: -1 })
            .lean();

        if (agent?.sip_config) {
            return res.json({
                success: true,
                data: {
                    enabled: true,
                    extension: agent.sip_config.ai_extension || agent.sip_config.sip_username || '100',
                    sip_host: agent.sip_config.sip_host || '',
                    inbound_number: agent.sip_config.inbound_number || '',
                    agent_id: agent._id,
                    agent_name: agent.name,
                    source: 'call_agent',
                    synced: false
                }
            });
        }

        return res.json({
            success: true,
            data: { enabled: false, extension: null, source: null, synced: false }
        });
    } catch (error) {
        console.error('[SIP] getActiveSipExtension error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const startWebSipCall = async (req, res) => {
    try {
        const userId = req.user.owner_id;
        const workspaceId = resolveWorkspaceId(req);
        const { to_number, contact_name, contact_id } = req.body || {};

        if (!to_number || !String(to_number).trim()) {
            return res.status(400).json({ success: false, message: 'Customer phone number is required.' });
        }

        // Resolve SIP configuration dynamically: workspace SipConfig first, then active CallAgent Step 5 sip_config
        let sipConfigDoc = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId, enabled: true });
        let agentDoc = null;

        if (!sipConfigDoc) {
            agentDoc = await WhatsappCallAgent.findOne({
                user_id: userId,
                deleted_at: null,
                'sip_config.enabled': true
            }).sort({ updated_at: -1 });

            if (!agentDoc?.sip_config) {
                return res.status(400).json({
                    success: false,
                    message: 'No SIP/PBX trunk is enabled for this workspace. Please configure SIP in AI Call Agent → Step 5: Connectivity.'
                });
            }

            if (!agentDoc.sip_config.sip_host || !agentDoc.sip_config.sip_username || !agentDoc.sip_config.sip_password) {
                return res.status(400).json({
                    success: false,
                    message: 'Please complete your SIP Host, Username, and Password in AI Call Agent → Step 5: Connectivity.'
                });
            }

            // Auto-create / reuse SipConfig backed by this agent's Step 5 config
            sipConfigDoc = await SipConfig.findOne({ user_id: userId, workspace_id: workspaceId });
            if (!sipConfigDoc) {
                sipConfigDoc = new SipConfig({ user_id: userId, workspace_id: workspaceId });
            }
            sipConfigDoc.enabled = true;
            sipConfigDoc.sip_host = agentDoc.sip_config.sip_host;
            sipConfigDoc.sip_port = agentDoc.sip_config.sip_port || 5060;
            sipConfigDoc.transport = agentDoc.sip_config.transport || 'TCP';
            sipConfigDoc.sip_username = agentDoc.sip_config.sip_username;
            sipConfigDoc.sip_password = agentDoc.sip_config.sip_password;
            sipConfigDoc.inbound_number = agentDoc.sip_config.inbound_number || '';
            sipConfigDoc.ai_extension = agentDoc.sip_config.ai_extension || agentDoc.sip_config.sip_username || '100';
            sipConfigDoc.call_agent_id = agentDoc._id;
            sipConfigDoc.transfer_extensions = agentDoc.sip_config.transfer_extensions || [];
            await sipConfigDoc.save();
        }

        // Auto-sync trunk to LiveKit if not synced yet
        if (!sipConfigDoc.livekit_outbound_trunk_id) {
            const syncIds = await sipLiveKitService.syncWorkspaceTrunk(sipConfigDoc);
            sipConfigDoc.livekit_outbound_trunk_id = syncIds.livekit_outbound_trunk_id;
            sipConfigDoc.livekit_inbound_trunk_id = syncIds.livekit_inbound_trunk_id;
            sipConfigDoc.livekit_dispatch_rule_id = syncIds.livekit_dispatch_rule_id;
            sipConfigDoc.sync_status = 'synced';
            sipConfigDoc.last_synced_at = new Date();
            await sipConfigDoc.save();
        }

        const cleanTo = String(to_number).trim();
        const fromExt = sipConfigDoc.ai_extension || sipConfigDoc.sip_username || '100';
        const roomName = `web-sip-${workspaceId || userId}-${Date.now()}`;

        const [webCreds, participant] = await Promise.all([
            sipLiveKitService.createWebParticipantToken(roomName, `agent-${req.user._id || userId}`, req.user.name || 'Agent'),
            sipLiveKitService.makeOutboundCall(sipConfigDoc, cleanTo, roomName, contact_name || cleanTo)
        ]);

        // Always log every SIP web call in unified call history (even if contact is not yet in DB)
        let resolvedContactId = contact_id || null;
        if (!resolvedContactId) {
            const digits = cleanTo.replace(/[^\d]/g, '').slice(-10);
            if (digits) {
                const c = await Contact.findOne({ user_id: userId, phone_number: { $regex: digits } }).select('_id').lean();
                resolvedContactId = c?._id || null;
            }
        }
        await WhatsappCallLog.create({
            user_id: userId,
            contact_id: resolvedContactId,
            phone_number_id: fromExt,
            agent_id: sipConfigDoc.call_agent_id || agentDoc?._id || null,
            wa_call_id: roomName,
            channel: 'sip',
            call_type: 'outbound',
            initiated_by: req.user._id || userId,
            status: 'ringing',
            start_time: new Date(),
            metadata: {
                to_number: cleanTo,
                contact_name: contact_name || cleanTo,
                from_extension: fromExt,
                sip_host: sipConfigDoc.sip_host,
                initiated_from: 'wa_chat_web'
            }
        }).catch((err) => console.warn('[SIP] Failed to create web call log:', err.message));

        return res.json({
            success: true,
            message: `SIP Web Call started from Ext ${fromExt} to ${cleanTo}`,
            data: {
                room_name: roomName,
                from_extension: fromExt,
                to_number: cleanTo,
                sip_host: sipConfigDoc.sip_host,
                token: webCreds.token,
                livekit_url: webCreds.wsUrl,
                participant_identity: participant?.participantIdentity || null
            }
        });
    } catch (error) {
        console.error('[SIP] startWebSipCall error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const hangupSipCall = async (req, res) => {
    try {
        const { room_name, duration_sec } = req.body || {};
        if (!room_name) {
            return res.status(400).json({ success: false, message: 'room_name is required' });
        }
        const result = await sipLiveKitService.endCall(room_name);
        const endTime = new Date();
        const existingLog = await WhatsappCallLog.findOne({ wa_call_id: room_name }).select('start_time status').lean();
        let computedDuration = 0;
        if (typeof duration_sec === 'number' && duration_sec >= 0) {
            computedDuration = Math.round(duration_sec);
        } else if (existingLog?.start_time) {
            computedDuration = Math.max(0, Math.round((endTime.getTime() - new Date(existingLog.start_time).getTime()) / 1000));
        }

        await WhatsappCallLog.updateOne(
            { wa_call_id: room_name },
            {
                $set: {
                    status: 'completed',
                    end_time: endTime,
                    duration: computedDuration
                }
            }
        ).catch((err) => console.warn('[SIP] Failed to update call log on hangup:', err.message));

        return res.json({ success: true, message: 'Call ended', data: { ...result, duration: computedDuration } });
    } catch (error) {
        console.error('[SIP] hangupSipCall error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const uploadSipRecording = async (req, res) => {
    try {
        const { room_name } = req.body || {};
        if (!room_name) {
            return res.status(400).json({ success: false, message: 'room_name is required' });
        }
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Audio recording file is required' });
        }

        const recordingsDir = path.join(process.cwd(), 'uploads', 'recordings');
        if (!fs.existsSync(recordingsDir)) {
            fs.mkdirSync(recordingsDir, { recursive: true });
        }

        const safeRoom = String(room_name).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'sip';
        const mime = req.file.mimetype || 'audio/webm';
        const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : mime.includes('mpeg') ? 'mp3' : 'webm';
        const filename = `sip_${safeRoom}_${Date.now()}.${ext}`;
        const fullPath = path.join(recordingsDir, filename);

        fs.writeFileSync(fullPath, req.file.buffer);
        const publicPath = `/uploads/recordings/${filename}`;

        await WhatsappCallLog.updateOne(
            { wa_call_id: room_name },
            {
                $set: {
                    recording_url: publicPath,
                    'metadata.recording_mime': mime,
                    'metadata.recording_size': req.file.size
                },
                $addToSet: {
                    'recordings.agent': publicPath
                }
            }
        );

        return res.json({
            success: true,
            message: 'SIP call recording saved successfully',
            data: { recording_url: publicPath }
        });
    } catch (error) {
        console.error('[SIP] uploadSipRecording error:', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const getSipStatus = async (req, res) => {
    const status = await sipLiveKitService.getStatus();
    return res.json({ success: true, data: status });
};

export default {
    getSipConfig,
    updateSipConfig,
    syncSipTrunk,
    initiateSipOutboundCall,
    transferActiveSipCall,
    getActiveSipExtension,
    startWebSipCall,
    hangupSipCall,
    uploadSipRecording,
    getSipStatus
};
