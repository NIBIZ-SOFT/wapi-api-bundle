import { Contact, WabaConfiguration, WhatsappPhoneNumber, ChatAssignment, Message, Chatbot } from '../models/index.js';
import { isWithinWorkingHours, sendAutomatedReply } from './automated-response.service.js';
import unifiedWhatsAppService from '../services/whatsapp/unified-whatsapp.service.js';
import mongoose from 'mongoose';

class AutomatedResponseWorker {
    constructor() {
        this.interval = null;
        this.checkIntervalMs = 30000; // Check every 30s for crisp 2-5 min delayed AI takeover
        this.running = false;
    }

    start() {
        if (this.running) return;
        this.running = true;
        console.log('Starting Automated Response Worker...');

        this.process();
        this.interval = setInterval(() => this.process(), this.checkIntervalMs);
    }

    stop() {
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }
        this.running = false;
        console.log('Automated Response Worker stopped.');
    }

    async process() {
        try {
            const configs = await WabaConfiguration.find({
                $or: [
                    { 'delayed_reply.id': { $ne: null } },
                    { 'reengagement_message.id': { $ne: null } },
                    { 'delayed_ai_takeover.enabled': true }
                ]
            });

            for (const config of configs) {
                await this.handleDelayedAiTakeover(config);
                await this.handleDelayedReplies(config);
                await this.handleReengagements(config);
            }
        } catch (error) {
            console.error('Error in AutomatedResponseWorker process:', error);
        }
    }

    async handleDelayedAiTakeover(config) {
        try {
            const { waba_id, delayed_ai_takeover } = config;
            if (!delayed_ai_takeover || !delayed_ai_takeover.enabled) return;

            const delayMinutes = Math.max(1, Number(delayed_ai_takeover.delay_minutes) || 3);
            const delayMs = delayMinutes * 60 * 1000;
            const now = new Date();
            const cutoff = new Date(now.getTime() - delayMs);

            const phone = await WhatsappPhoneNumber.findOne({ waba_id, deleted_at: null }).lean();
            if (!phone) return;

            // Respect working-hours trigger mode
            const mode = delayed_ai_takeover.trigger_mode || 'always';
            if (mode !== 'always') {
                const open = await isWithinWorkingHours(waba_id);
                if (mode === 'business_hours' && !open) return;
                if (mode === 'after_hours' && open) return;
            }

            // Pick configured chatbot, or fallback to user's active chatbot
            let chatbotId = delayed_ai_takeover.chatbot_id;
            if (!chatbotId) {
                const activeBot = await Chatbot.findOne({ user_id: phone.user_id, status: 'active', deleted_at: null })
                    .sort({ updated_at: -1 })
                    .select('_id')
                    .lean();
                chatbotId = activeBot?._id || null;
            }

            const fallbackMsg = (delayed_ai_takeover.fallback_message || '').trim()
                || 'একটু অপেক্ষা করুন, আমাদের সম্মানিত কাস্টমার কেয়ার প্রতিনিধি এসে আপনার সাথে যোগাযোগ করছেন।';

            // Find contacts whose latest incoming message has gone unanswered for >= delayMinutes
            // (and ignore very old messages > 23h so we stay within the WhatsApp 24h window)
            const oldestWindow = new Date(now.getTime() - 23 * 60 * 60 * 1000);
            const waitingContacts = await Contact.find({
                user_id: phone.user_id,
                deleted_at: null,
                source: { $in: ['whatsapp', 'baileys'] },
                last_incoming_message_at: { $gte: oldestWindow, $lte: cutoff },
                $or: [
                    { last_outgoing_message_at: null },
                    { $expr: { $gt: ['$last_incoming_message_at', '$last_outgoing_message_at'] } }
                ]
            }).limit(25);

            for (const contact of waitingContacts) {
                const assignment = await ChatAssignment.findOne({
                    sender_number: contact.phone_number,
                    whatsapp_phone_number_id: phone._id
                }).lean();

                if (assignment?.is_solved) continue;
                if (delayed_ai_takeover.skip_if_assigned && assignment?.agent_id) continue;

                // Strictly scope to THIS specific WhatsApp phone number so multi-WABA accounts
                // NEVER reply to one business number's customer from a different business number!
                const lastInboundOnThisPhone = await Message.findOne({
                    contact_id: contact._id,
                    whatsapp_phone_number_id: phone._id,
                    direction: 'inbound',
                    deleted_at: null,
                    wa_timestamp: { $gte: oldestWindow, $lte: cutoff }
                })
                    .sort({ wa_timestamp: -1 })
                    .lean();

                if (!lastInboundOnThisPhone) continue;

                const lastOutboundOnThisPhone = await Message.findOne({
                    contact_id: contact._id,
                    whatsapp_phone_number_id: phone._id,
                    direction: 'outbound',
                    deleted_at: null
                })
                    .sort({ wa_timestamp: -1 })
                    .lean();

                if (lastOutboundOnThisPhone && lastOutboundOnThisPhone.wa_timestamp >= lastInboundOnThisPhone.wa_timestamp) {
                    continue;
                }

                // Gather the customer's unanswered inbound message(s) on THIS phone number
                const sinceDate = lastOutboundOnThisPhone?.wa_timestamp || new Date(now.getTime() - 60 * 60 * 1000);
                const unansweredMsgs = await Message.find({
                    contact_id: contact._id,
                    whatsapp_phone_number_id: phone._id,
                    direction: 'inbound',
                    deleted_at: null,
                    wa_timestamp: { $gt: sinceDate }
                })
                    .sort({ wa_timestamp: 1 })
                    .limit(5)
                    .lean();

                const combinedIncomingText = unansweredMsgs
                    .map(m => (typeof m.content === 'string' ? m.content.trim() : ''))
                    .filter(Boolean)
                    .join('\n')
                    .trim();

                if (!combinedIncomingText) continue;

                console.log(`[DelayedAI] Taking over unanswered chat for ${contact.phone_number} (waiting >= ${delayMinutes}m, msgs=${unansweredMsgs.length})`);

                const triggerStart = new Date();
                // Mark last_outgoing_message_at immediately to prevent duplicate triggers on concurrent ticks
                await Contact.updateOne({ _id: contact._id }, { last_outgoing_message_at: triggerStart });

                const sendFallback = async (reason) => {
                    console.warn(`[DelayedAI] Sending fallback message to ${contact.phone_number} (reason: ${reason})`);
                    await unifiedWhatsAppService.sendMessage(phone.user_id, {
                        recipientNumber: contact.phone_number,
                        messageText: fallbackMsg,
                        messageType: 'text',
                        whatsappPhoneNumberId: phone._id
                    }).catch((e) => console.error('[DelayedAI] Fallback send error:', e.message));
                };

                if (!chatbotId) {
                    await sendFallback('no_active_chatbot');
                    continue;
                }

                try {
                    await sendAutomatedReply({
                        wabaId: waba_id,
                        contactId: contact._id,
                        replyType: 'chatbot',
                        replyId: chatbotId,
                        senderNumber: contact.phone_number,
                        incomingText: combinedIncomingText,
                        userId: phone.user_id,
                        whatsappPhoneNumberId: phone._id
                    });

                    // Verify an outbound message was ACTUALLY sent (sendAutomatedReply swallows AI 503/rate-limit errors internally!)
                    const sentOutbound = await Message.findOne({
                        contact_id: contact._id,
                        whatsapp_phone_number_id: phone._id,
                        direction: 'outbound',
                        deleted_at: null,
                        wa_timestamp: { $gte: triggerStart }
                    }).lean();

                    if (!sentOutbound) {
                        await sendFallback('ai_did_not_send_reply');
                    }
                } catch (aiErr) {
                    console.error(`[DelayedAI] Chatbot reply failed for ${contact.phone_number}:`, aiErr.message);
                    await sendFallback('ai_error');
                }
            }
        } catch (error) {
            console.error(`[DelayedAI] Error for WABA ${config.waba_id}:`, error);
        }
    }

    async handleDelayedReplies(config) {
        try {
            const { waba_id, delayed_reply } = config;
            if (!delayed_reply || !delayed_reply.id) return;

            const delayMinutes = delayed_reply.delay_minutes || 15;
            const delayMs = delayMinutes * 60 * 1000;
            const now = new Date();

            const phone = await WhatsappPhoneNumber.findOne({ waba_id }).lean();
            if (!phone) return;

            const open = await isWithinWorkingHours(waba_id);
            if (!open) return;

            const waitingContacts = await Contact.find({
                created_by: phone.user_id,
                deleted_at: null,
                source: { $in: ['whatsapp', 'baileys'] },
                last_incoming_message_at: { $ne: null },
                $or: [
                    { last_outgoing_message_at: null },
                    { $expr: { $gt: ["$last_incoming_message_at", "$last_outgoing_message_at"] } }
                ],
                last_incoming_message_at: { $lt: new Date(now - delayMs) }
            });

            for (const contact of waitingContacts) {
                console.log(`Sending delayed reply to ${contact.phone_number} (waiting ${delayMinutes}m)`);
                await sendAutomatedReply({
                    wabaId: waba_id,
                    contactId: contact._id,
                    replyType: delayed_reply.type,
                    replyId: delayed_reply.id,
                    senderNumber: contact.phone_number,
                    incomingText: '',
                    userId: phone.user_id,
                    whatsappPhoneNumberId: phone._id
                });
                await Contact.updateOne({ _id: contact._id }, { last_outgoing_message_at: new Date(), snooze_count: 0, is_snoozed: false });
            }
        } catch (error) {
            console.error(`Error handling delayed replies for WABA ${config.waba_id}:`, error);
        }
    }

    async handleReengagements(config) {
        try {
            const { waba_id, reengagement_message } = config;
            if (!reengagement_message || !reengagement_message.id) return;

            const now = new Date();
            const reengageStart = new Date(now - 23.9 * 60 * 60 * 1000);
            const reengageEnd = new Date(now - 23 * 60 * 60 * 1000);

            const phone = await WhatsappPhoneNumber.findOne({ waba_id }).lean();
            if (!phone) return;

            const contactsToReengage = await Contact.find({
                created_by: phone.user_id,
                deleted_at: null,
                source: { $in: ['whatsapp', 'baileys'] },
                last_incoming_message_at: { $gte: reengageStart, $lte: reengageEnd },
                $or: [
                    { last_outgoing_message_at: null },
                    { $expr: { $gt: ["$last_incoming_message_at", "$last_outgoing_message_at"] } }
                ]
            });

            for (const contact of contactsToReengage) {
                const assignment = await ChatAssignment.findOne({
                    sender_number: contact.phone_number,
                    whatsapp_phone_number_id: phone._id
                }).lean();

                if (assignment && assignment.is_solved) {
                    continue;
                }

                console.log(`Sending re-engagement message to ${contact.phone_number} (almost 24h)`);
                await sendAutomatedReply({
                    wabaId: waba_id,
                    contactId: contact._id,
                    replyType: reengagement_message.type,
                    replyId: reengagement_message.id,
                    senderNumber: contact.phone_number,
                    incomingText: '',
                    userId: phone.user_id,
                    whatsappPhoneNumberId: phone._id
                });
                await Contact.updateOne({ _id: contact._id }, { last_outgoing_message_at: new Date(), snooze_count: 0, is_snoozed: false });
            }
        } catch (error) {
            console.error(`Error handling re-engagements for WABA ${config.waba_id}:`, error);
        }
    }
}

export default new AutomatedResponseWorker();
