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
        if (contact) {
            await WhatsappCallLog.create({
                user_id: userId,
                contact_id: contact._id,
                phone_number_id: config.inbound_number || config.sip_username || 'sip',
                agent_id: config.call_agent_id || null,
                wa_call_id: roomName,
                channel: 'sip',
                status: 'ringing',
                metadata: { to_number: cleanTo, sip_participant_id: participant?.participantIdentity }
            }).catch(() => {});
        }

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
    getSipStatus
};
