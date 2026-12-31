import { SipClient, RoomServiceClient, AccessToken } from 'livekit-server-sdk';
import { SIPTransport } from '@livekit/protocol';

const getLiveKitConfig = () => {
    const rawUrl = process.env.LIVEKIT_URL || process.env.VOXORA_RTC_URL || 'http://127.0.0.1:7880';
    const httpUrl = rawUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
    const apiKey = process.env.LIVEKIT_API_KEY || process.env.VOXORA_API_KEY || 'devkey';
    const apiSecret = process.env.LIVEKIT_API_SECRET || process.env.VOXORA_API_SECRET || 'secret';
    return { httpUrl, apiKey, apiSecret };
};

const mapTransport = (transport = 'TCP') => {
    switch (String(transport).toUpperCase()) {
        case 'UDP':
            return SIPTransport.SIP_TRANSPORT_UDP;
        case 'TLS':
            return SIPTransport.SIP_TRANSPORT_TLS;
        case 'TCP':
        default:
            return SIPTransport.SIP_TRANSPORT_TCP;
    }
};

export function normalizeTransferUri(target, targetType, sipHost) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) throw new Error('Transfer target is empty');

    if (cleanTarget.startsWith('sip:') || cleanTarget.startsWith('tel:')) {
        return cleanTarget;
    }

    if (targetType === 'phone' || /^\+?\d{7,15}$/.test(cleanTarget.replace(/[\s-]/g, ''))) {
        let digits = cleanTarget.replace(/[^\d+]/g, '');
        if (/^01\d{9}$/.test(digits)) {
            digits = `+88${digits}`;
        } else if (/^8801\d{9}$/.test(digits)) {
            digits = `+${digits}`;
        } else if (!digits.startsWith('+')) {
            digits = `+${digits}`;
        }
        return `tel:${digits}`;
    }

    // Internal PBX extension (e.g. 101, 102, 200)
    const host = String(sipHost || '').trim();
    if (!host) {
        throw new Error('SIP host is required to transfer to an internal PBX extension');
    }
    return `sip:${cleanTarget}@${host}`;
}

class SipLiveKitService {
    getClients() {
        const { httpUrl, apiKey, apiSecret } = getLiveKitConfig();
        return {
            sipClient: new SipClient(httpUrl, apiKey, apiSecret),
            roomClient: new RoomServiceClient(httpUrl, apiKey, apiSecret),
            httpUrl
        };
    }

    async getStatus() {
        try {
            const { sipClient, httpUrl } = this.getClients();
            const [outbound, inbound, rules] = await Promise.all([
                sipClient.listSipOutboundTrunk(),
                sipClient.listSipInboundTrunk(),
                sipClient.listSipDispatchRule()
            ]);
            return {
                online: true,
                url: httpUrl,
                outbound_trunks: outbound.length,
                inbound_trunks: inbound.length,
                dispatch_rules: rules.length
            };
        } catch (err) {
            return {
                online: false,
                error: err.message
            };
        }
    }

    async syncWorkspaceTrunk(sipConfig) {
        if (!sipConfig.sip_host || !sipConfig.sip_username || !sipConfig.sip_password) {
            throw new Error('sip_host, sip_username, and sip_password are required to sync with LiveKit SIP');
        }

        const { sipClient } = this.getClients();
        const prefix = `wajobab-${sipConfig.workspace_id || sipConfig.user_id}`;
        const address = sipConfig.sip_port && Number(sipConfig.sip_port) !== 5060
            ? `${sipConfig.sip_host}:${sipConfig.sip_port}`
            : sipConfig.sip_host;

        const numbers = [...new Set(
            [sipConfig.sip_username, sipConfig.ai_extension, sipConfig.inbound_number]
                .map(n => String(n || '').trim())
                .filter(Boolean)
        )];

        // 1. Outbound SIP Trunk
        let outboundTrunkId = sipConfig.livekit_outbound_trunk_id;
        const existingOutbound = await sipClient.listSipOutboundTrunk();
        const matchedOut = existingOutbound.find(
            t => t.sipTrunkId === outboundTrunkId || (t.name === `${prefix}-outbound`)
        );
        if (matchedOut) {
            outboundTrunkId = matchedOut.sipTrunkId;
            await sipClient.updateSipOutboundTrunkFields(outboundTrunkId, {
                name: `${prefix}-outbound`,
                address,
                transport: mapTransport(sipConfig.transport),
                numbers,
                authUsername: sipConfig.sip_username,
                authPassword: sipConfig.sip_password
            }).catch(async () => {
                await sipClient.deleteSipTrunk(outboundTrunkId).catch(() => {});
                const created = await sipClient.createSipOutboundTrunk(
                    `${prefix}-outbound`,
                    address,
                    numbers,
                    {
                        transport: mapTransport(sipConfig.transport),
                        authUsername: sipConfig.sip_username,
                        authPassword: sipConfig.sip_password
                    }
                );
                outboundTrunkId = created.sipTrunkId;
            });
        } else {
            const created = await sipClient.createSipOutboundTrunk(
                `${prefix}-outbound`,
                address,
                numbers,
                {
                    transport: mapTransport(sipConfig.transport),
                    authUsername: sipConfig.sip_username,
                    authPassword: sipConfig.sip_password
                }
            );
            outboundTrunkId = created.sipTrunkId;
        }

        // 2. Inbound SIP Trunk
        let inboundTrunkId = sipConfig.livekit_inbound_trunk_id;
        const existingInbound = await sipClient.listSipInboundTrunk();
        const matchedIn = existingInbound.find(
            t => t.sipTrunkId === inboundTrunkId || (t.name === `${prefix}-inbound`)
        );
        const inboundOpts = {
            allowedAddresses: ['127.0.0.1/32', '154.89.7.119/32', '103.163.246.124/32'],
            headersToAttributes: {
                'X-Caller-Number': 'caller_number',
                'X-Called-Number': 'called_number',
                'X-Tenant-Agent-Id': 'tenant_agent_id',
                'X-Tenant-Workspace-Id': 'tenant_workspace_id'
            }
        };
        if (matchedIn) {
            inboundTrunkId = matchedIn.sipTrunkId;
            await sipClient.updateSipInboundTrunkFields(inboundTrunkId, {
                name: `${prefix}-inbound`,
                numbers
            }).catch(async () => {
                await sipClient.deleteSipTrunk(inboundTrunkId).catch(() => {});
                const created = await sipClient.createSipInboundTrunk(`${prefix}-inbound`, numbers, inboundOpts);
                inboundTrunkId = created.sipTrunkId;
            });
        } else {
            try {
                const created = await sipClient.createSipInboundTrunk(`${prefix}-inbound`, numbers, inboundOpts);
                inboundTrunkId = created.sipTrunkId;
            } catch (err) {
                const shared = existingInbound.find(t =>
                    Array.isArray(t.numbers) && numbers.some(n => t.numbers.includes(n) || t.numbers.includes(`+${n}`))
                );
                if (shared) {
                    inboundTrunkId = shared.sipTrunkId;
                } else {
                    throw err;
                }
            }
        }

        // 3. Inbound Dispatch Rule -> route to workspace room prefix
        let dispatchRuleId = sipConfig.livekit_dispatch_rule_id;
        const existingRules = await sipClient.listSipDispatchRule();
        let matchedRule = existingRules.find(
            r => r.sipDispatchRuleId === dispatchRuleId || r.name === `${prefix}-dispatch`
        );
        // Ensure the dispatch rule points to the current inboundTrunkId (delete & recreate if trunk was replaced)
        if (matchedRule && Array.isArray(matchedRule.trunkIds) && matchedRule.trunkIds.length > 0 && !matchedRule.trunkIds.includes(inboundTrunkId)) {
            await sipClient.deleteSipDispatchRule(matchedRule.sipDispatchRuleId).catch(() => {});
            matchedRule = null;
        }
        if (!matchedRule) {
            try {
                const createdRule = await sipClient.createSipDispatchRule(
                    {
                        type: 'individual',
                        roomPrefix: `sip-${sipConfig.workspace_id || sipConfig.user_id}-`
                    },
                    {
                        name: `${prefix}-dispatch`,
                        trunkIds: [inboundTrunkId],
                        metadata: JSON.stringify({
                            user_id: String(sipConfig.user_id),
                            workspace_id: sipConfig.workspace_id ? String(sipConfig.workspace_id) : null,
                            call_agent_id: sipConfig.call_agent_id ? String(sipConfig.call_agent_id) : null,
                            ai_extension: sipConfig.ai_extension || '1000'
                        })
                    }
                );
                dispatchRuleId = createdRule.sipDispatchRuleId;
            } catch (ruleErr) {
                const sharedRule = existingRules.find(
                    r => Array.isArray(r.trunkIds) && r.trunkIds.includes(inboundTrunkId)
                );
                if (sharedRule) {
                    dispatchRuleId = sharedRule.sipDispatchRuleId;
                } else {
                    throw ruleErr;
                }
            }
        } else {
            dispatchRuleId = matchedRule.sipDispatchRuleId;
        }

        return {
            livekit_outbound_trunk_id: outboundTrunkId,
            livekit_inbound_trunk_id: inboundTrunkId,
            livekit_dispatch_rule_id: dispatchRuleId
        };
    }

    async transferCall(roomName, participantIdentity, target, targetType, sipHost) {
        const { sipClient } = this.getClients();
        const transferUri = normalizeTransferUri(target, targetType, sipHost);
        console.log(`[SIP] Transferring participant ${participantIdentity} in room ${roomName} -> ${transferUri}`);
        await sipClient.transferSipParticipant(roomName, participantIdentity, transferUri, {
            playDialtone: true
        });
        return { transferred: true, transfer_uri: transferUri };
    }

    async makeOutboundCall(sipConfig, toNumber, roomName, participantName = 'Customer') {
        if (!sipConfig.livekit_outbound_trunk_id) {
            throw new Error('SIP trunk is not synced to LiveKit yet. Please click "Sync SIP Trunk" first.');
        }
        const { sipClient } = this.getClients();
        let cleanTo = String(toNumber || '').trim();
        // Normalize BD numbers (8801XXXXXXXXX / +8801XXXXXXXXX) -> local 01XXXXXXXXX for IP-PBX trunks
        const digitsOnly = cleanTo.replace(/[^\d]/g, '');
        if (/^8801\d{9}$/.test(digitsOnly) && !cleanTo.startsWith('01')) {
            cleanTo = digitsOnly.slice(2);
        }
        const fromNumber = String(sipConfig.sip_username || sipConfig.ai_extension || '').trim();
        const participant = await sipClient.createSipParticipant(
            sipConfig.livekit_outbound_trunk_id,
            cleanTo,
            roomName,
            {
                ...(fromNumber ? { fromNumber } : {}),
                participantIdentity: `sip-${cleanTo.replace(/[^\d+]/g, '')}`,
                participantName,
                playRingtone: true
            }
        );
        return participant;
    }

    async endCall(roomName) {
        if (!roomName) return { ended: false };
        const { roomClient } = this.getClients();
        await roomClient.deleteRoom(roomName);
        return { ended: true, room_name: roomName };
    }

    async createWebParticipantToken(roomName, identity, name = 'Agent') {
        const { apiKey, apiSecret, httpUrl } = getLiveKitConfig();
        const at = new AccessToken(apiKey, apiSecret, {
            identity,
            name,
            ttl: '2h'
        });
        at.addGrant({
            roomJoin: true,
            room: roomName,
            canPublish: true,
            canSubscribe: true
        });
        const token = await at.toJwt();
        const wsUrl = httpUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
        return { token, wsUrl };
    }

    async syncBdPbxRegistrations() {
        const { httpUrl, apiSecret } = getLiveKitConfig();
        const secret = (process.env.SIP_BRAIN_SECRET || apiSecret || '').trim();
        const syncUrl = process.env.BD_PBX_SYNC_URL || `${httpUrl.replace(/\/$/, '')}/pbx-sync`;
        try {
            const res = await fetch(syncUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-sip-brain-secret': secret
                },
                signal: AbortSignal.timeout(8000)
            });
            const data = await res.json().catch(() => ({}));
            console.log('[SIP] BD PBX dynamic tenant sync:', res.status, data);
            return data;
        } catch (err) {
            console.warn('[SIP] BD PBX dynamic tenant sync skipped/failed:', err.message);
            return { synced: false, error: err.message };
        }
    }
}

export default new SipLiveKitService();
