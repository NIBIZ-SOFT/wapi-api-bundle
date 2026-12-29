import mongoose from 'mongoose';

const whatsappCallAgentSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    welcome_message: {
        type: String,
        default: 'Hello, how can I help you today?'
    },
    ai_config: {
        model_id: { type: String, required: true },
        api_key: { type: String, required: true },
        prompt: { type: String, default: '' },
        training_url: { type: String, default: '' },
        include_concise_instruction: { type: Boolean, default: true }
    },
    voice_config: {
        stt_provider: { type: String, enum: ['openai', 'google', 'elevenlabs'], default: 'openai' },
        tts_provider: { type: String, enum: ['openai', 'google', 'elevenlabs'], default: 'elevenlabs' },
        api_key: { type: String, default: null },
        voice_id: { type: String, default: null }
    },
    recording_config: {
        enable_agent_recording: { type: Boolean, default: true },
        enable_user_recording: { type: Boolean, default: true },
        enable_transcription: { type: Boolean, default: true }
    },
    nodes: [
        {
            id: { type: String, required: true },
            type: {
                type: String,
                required: true,
                enum: ['welcome', 'ai_info', 'function', 'hang_up']
            },
            name: { type: String, default: '' },
            parameters: {
                type: mongoose.Schema.Types.Mixed,
                default: {}
            },
            next_node_id: { type: String, default: null }
        }
    ],
    available_functions: [
        {
            id: { type: String, required: true },
            name: { type: String, required: true },
            description: { type: String, default: '' },
            is_active: { type: Boolean, default: true },
            trigger_keywords: [{ type: String }],
            parameters: [
                {
                    id: { type: String, required: true },
                    name: { type: String, required: true },
                    type: {
                        type: String,
                        enum: ['string', 'number', 'boolean', 'email', 'phone'],
                        default: 'string'
                    },
                    description: { type: String, default: '' },
                    required: { type: Boolean, default: false },
                    example: { type: String, default: '' }
                }
            ],
            api_config: {
                url: { type: String, default: '' },
                method: {
                    type: String,
                    enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
                    default: 'POST'
                },
                headers: [{
                    key: { type: String },
                    value: { type: String }
                }],
                body_template: { type: String, default: '' }
            }
        }
    ],
    hangup_config: {
        enabled: { type: Boolean, default: false },
        trigger_keywords: [{ type: String }],
        farewell_message: { type: String, default: 'Thank you for calling. Goodbye!' }
    },
    sip_config: {
        enabled: { type: Boolean, default: false },
        sip_host: { type: String, trim: true, default: '' },
        sip_port: { type: Number, default: 5060 },
        transport: { type: String, enum: ['TCP', 'UDP', 'TLS'], default: 'TCP' },
        sip_username: { type: String, trim: true, default: '' },
        sip_password: { type: String, default: '' },
        inbound_number: { type: String, trim: true, default: '' },
        ai_extension: { type: String, trim: true, default: '100' },
        transfer_extensions: [
            {
                name: { type: String, trim: true, default: '' },
                target_type: { type: String, enum: ['extension', 'phone'], default: 'extension' },
                target: { type: String, trim: true, default: '' },
                keywords: [{ type: String, trim: true }],
                transfer_message: { type: String, default: 'জি স্যার, আমি আপনাকে আমাদের প্রতিনিধির কাছে ট্রান্সফার করছি—একটু লাইনে থাকুন।' },
                is_active: { type: Boolean, default: true }
            }
        ]
    },
    ecommerce: {
        enabled: { type: Boolean, default: false },
        store_url: { type: String, trim: true, default: '' },
        api_base_url: { type: String, trim: true, default: '' },
        image_base_url: { type: String, trim: true, default: '' },
        product_search_path: { type: String, trim: true, default: '' },
        product_detail_path: { type: String, trim: true, default: '' },
        order_checkout_path: { type: String, trim: true, default: '' },
        order_track_url: { type: String, trim: true, default: '' },
        support_hotline: { type: String, trim: true, default: '' },
        shipping_inside_dhaka: { type: Number, default: 80 },
        shipping_outside_dhaka: { type: Number, default: 120 },
        currency: { type: String, trim: true, default: '৳' },
        payment_methods: { type: [String], default: ['Cash on Delivery'] },
        store_rules: { type: String, default: '' }
    },
    is_active: {
        type: Boolean,
        default: true
    },
    deleted_at: {
        type: Date,
        default: null
    }
}, {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    collection: 'whatsapp_call_agents'
});

whatsappCallAgentSchema.index({ user_id: 1, is_active: 1 });
whatsappCallAgentSchema.index({ deleted_at: 1 });

export default mongoose.model('WhatsappCallAgent', whatsappCallAgentSchema);
