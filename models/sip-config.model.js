import mongoose from 'mongoose';

const transferExtensionSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    target_type: {
        type: String,
        enum: ['extension', 'phone'],
        default: 'extension'
    },
    target: {
        type: String,
        required: true,
        trim: true
    },
    keywords: [{
        type: String,
        trim: true
    }],
    description: {
        type: String,
        default: ''
    },
    transfer_message: {
        type: String,
        default: 'জি স্যার, আমি আপনাকে আমাদের প্রতিনিধির কাছে ট্রান্সফার করছি—একটু লাইনে থাকুন।'
    },
    is_active: {
        type: Boolean,
        default: true
    }
}, { _id: true });

const sipConfigSchema = new mongoose.Schema({
    user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    workspace_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Workspace',
        default: null,
        index: true
    },
    enabled: {
        type: Boolean,
        default: false
    },
    name: {
        type: String,
        default: 'Primary SIP Trunk',
        trim: true
    },
    sip_host: {
        type: String,
        default: '',
        trim: true
    },
    sip_port: {
        type: Number,
        default: 5060
    },
    transport: {
        type: String,
        enum: ['TCP', 'UDP', 'TLS'],
        default: 'TCP'
    },
    sip_username: {
        type: String,
        default: '',
        trim: true
    },
    sip_password: {
        type: String,
        default: ''
    },
    inbound_number: {
        type: String,
        default: '',
        trim: true
    },
    ai_extension: {
        type: String,
        default: '1000',
        trim: true
    },
    call_agent_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'WhatsappCallAgent',
        default: null
    },
    transfer_extensions: {
        type: [transferExtensionSchema],
        default: []
    },
    livekit_outbound_trunk_id: {
        type: String,
        default: null
    },
    livekit_inbound_trunk_id: {
        type: String,
        default: null
    },
    livekit_dispatch_rule_id: {
        type: String,
        default: null
    },
    sync_status: {
        type: String,
        enum: ['unsynced', 'synced', 'error'],
        default: 'unsynced'
    },
    last_synced_at: {
        type: Date,
        default: null
    },
    last_sync_error: {
        type: String,
        default: null
    }
}, {
    timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
    collection: 'sip_configs'
});

sipConfigSchema.index({ user_id: 1, workspace_id: 1 }, { unique: true });

export default mongoose.model('SipConfig', sipConfigSchema);
