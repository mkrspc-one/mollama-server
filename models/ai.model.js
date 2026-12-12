import mongoose from 'mongoose';
import { Joi } from '../utils/validator.js';

export const SERVICE = 'ai-base';

const gpuSchema = new mongoose.Schema({
    name: { type: String, required: true },
    memoryMb: { type: Number, required: true }
}, { _id: false });

// A computer's private network addresses, for pooling: never its public one.
const networkSchema = new mongoose.Schema({
    addresses: { type: [new mongoose.Schema({ address: String, prefix: Number, interface: String, wired: Boolean, category: String }, { _id: false })], default: [] },
    // Each network adapter as the desktop app (1.0.23 on) reads it: its kind, whether it has a link, its addresses,
    // whether the internet goes through it, and on Windows its network's category.
    adapters: { type: [new mongoose.Schema({ name: String, kind: String, link: Boolean, addresses: [String], local6: Boolean, internet: Boolean, category: String }, { _id: false })], default: undefined },
    // Each cable port's own IPv6 address (fe80::), from desktop app 1.0.24: pooling uses these, so two cables both work.
    links: { type: [new mongoose.Schema({ address: String, interface: String }, { _id: false })], default: undefined }
}, { _id: false });
// Every graphics card the computer has, and whether Ollama can use it (why not, when it cannot).
const cardSchema = new mongoose.Schema({ name: String, memoryMb: Number, shared: Boolean, usable: Boolean, why: String }, { _id: false });

const hardwareSchema = new mongoose.Schema({
    hostname: String,
    platform: String,
    cpu: String,
    cpuThreads: Number,
    memoryMb: Number,
    gpus: { type: [gpuSchema], default: [] },
    gpuMemoryMb: Number,
    cards: { type: [cardSchema], default: undefined },
    form: { type: String, enum: ['laptop', 'desktop', 'mini', 'allinone', 'tablet'], default: undefined },
    diskFreeMb: Number,
    diskTotalMb: Number,
    modelsPath: String,
    network: { type: networkSchema, default: undefined },
    detectedAt: Date
}, { _id: false });

const overridesSchema = new mongoose.Schema({
    memoryMb: { type: Number, default: null },
    gpuName: { type: String, default: null },
    gpuMemoryMb: { type: Number, default: null }
}, { _id: false });

const deviceSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    kind: { type: String, enum: ['local', 'companion', 'pool'], required: true },
    hostname: { type: String, required: true },
    registeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    keyHash: { type: String, default: null, select: false },
    hardware: { type: hardwareSchema, default: null },
    overrides: { type: overridesSchema, default: () => ({}) },
    paused: { type: Boolean, default: false },
    poolRole: { type: String, enum: ['off', 'lend', 'main'], default: 'off' },
    // Set on a rented computer: the rental it belongs to. A rented computer is never part of a pool.
    rental: { type: mongoose.Schema.Types.ObjectId, ref: 'Rental', default: null },
    // What the desktop app may install on this computer by itself, without asking; switched off it is removed.
    installs: {
        ollama: { type: Boolean, default: true },
        pooling: { type: Boolean, default: true },
        training: { type: Boolean, default: true },
        specialists: { type: Boolean, default: false }
    },
    // People the owner lets chat on this computer's models. `as` is what the owner typed; a name that matched no
    // account is kept with no `user`, so adding one never says whether an account exists.
    sharedWith: {
        type: [new mongoose.Schema({
            user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            as: { type: String, trim: true, maxlength: 254, required: true },
            at: { type: Date, default: Date.now }
        })],
        default: []
    },
    lastSeenAt: { type: Date, default: Date.now }
}, { timestamps: true });

deviceSchema.index({ service: 1, kind: 1, hostname: 1 }, { unique: true });
deviceSchema.index({ service: 1, 'sharedWith.user': 1 });

const settingSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, unique: true },
    ollamaBaseUrl: { type: String, default: null },
    defaultModel: { type: String, default: null },
    maxConcurrentGenerations: { type: Number, default: 1, min: 1, max: 8 },
    keepAliveMinutes: { type: Number, default: 5, min: 0, max: 1440 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

export const Device = mongoose.models.Device || mongoose.model('Device', deviceSchema);

// What a person allows everywhere, so a chat never asks: `save` (keep what a model makes in their files), `programs` (a
// program reads the files a call names) and `act` (a model acts in their connected tools). Mollama's own collection.
const preferenceSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    allowed: { type: [String], default: [] }
}, { timestamps: true });
preferenceSchema.index({ service: 1, owner: 1 }, { unique: true });
export const Preference = mongoose.models.Preference || mongoose.model('Preference', preferenceSchema);
export const ALLOWANCES = ['save', 'programs', 'act'];

// What a chat shows that is too large for its messages, such as an object's GLB; deleted with the chat. Mollama's own.
const chatAssetSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    chat: { type: mongoose.Schema.Types.ObjectId, ref: 'Chat', required: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    name: { type: String, maxlength: 200 },
    kind: { type: String, maxlength: 20 },
    data: { type: Buffer, required: true },
    // A file a reply made and offered: its offer and place in it, and when it is taken away (the database removes it
    // then by itself). Specialist models have no until and stay with their chat.
    offer: { type: String, maxlength: 32, index: true },
    index: { type: Number },
    until: { type: Date }
}, { timestamps: true });
chatAssetSchema.index({ until: 1 }, { expireAfterSeconds: 0 });
export const ChatAsset = mongoose.models.ChatAsset || mongoose.model('ChatAsset', chatAssetSchema);

// The model guide from public benchmarks, one record, rebuilt weekly. Mollama's own.
const modelGuideSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, unique: true },
    at: { type: Date, default: Date.now },
    sources: { type: mongoose.Schema.Types.Mixed, default: {} },
    kinds: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Each specialist job's recommended models, scored (Stage 8A).
    picks: { type: mongoose.Schema.Types.Mixed, default: undefined }
}, { timestamps: true, minimize: false });
export const ModelGuide = mongoose.models.ModelGuide || mongoose.model('ModelGuide', modelGuideSchema);
export const Setting = mongoose.models.Setting || mongoose.model('Setting', settingSchema);

const personalModelSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    name: { type: String, required: true },
    displayName: { type: String, required: true, trim: true, maxlength: 80 },
    from: { type: String, required: true },
    system: { type: String, default: '' },
    parameters: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true }
}, { timestamps: true });

personalModelSchema.index({ service: 1, name: 1 }, { unique: true });

const downloadSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    model: { type: String, required: true },
    status: {
        type: String,
        enum: ['queued', 'downloading', 'paused', 'completed', 'failed', 'cancelled'],
        default: 'queued',
        index: true
    },
    completedBytes: { type: Number, default: 0 },
    totalBytes: { type: Number, default: 0 },
    errorCode: { type: String, default: null },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null }
}, { timestamps: true });

export const PersonalModel = mongoose.models.PersonalModel || mongoose.model('PersonalModel', personalModelSchema);
export const Download = mongoose.models.Download || mongoose.model('Download', downloadSchema);

const ollamaUrl = Joi.string().uri({ scheme: ['http', 'https'] }).max(300);

export const deviceSchemas = {
    deviceId: Joi.object({
        id: Joi.objectId().required()
    }),
    installs: Joi.object({ ollama: Joi.boolean(), pooling: Joi.boolean(), training: Joi.boolean(), specialists: Joi.boolean() }).min(1),
    allowances: Joi.object({ allowed: Joi.array().max(3).items(Joi.string().valid('save', 'programs', 'act')).unique().required() }),

    shareId: Joi.object({
        id: Joi.objectId().required(),
        user: Joi.alternatives(Joi.objectId(), Joi.string().valid('me')).required()
    }),

    share: Joi.object({
        name: Joi.string().trim().min(1).max(254).required()
    }),

    link: Joi.object({
        hostname: Joi.string().trim().min(1).max(120).required(),
        name: Joi.string().trim().min(1).max(80),
        hardware: Joi.object({
            hostname: Joi.string().max(120),
            platform: Joi.string().max(40),
            form: Joi.string().valid('laptop', 'desktop', 'mini', 'allinone', 'tablet'),
            cpu: Joi.string().max(200).allow(null, ''),
            cpuThreads: Joi.number().integer().min(1).max(4096).allow(null),
            memoryMb: Joi.number().integer().min(0).max(16777216).allow(null),
            gpus: Joi.array().max(16).items(Joi.object({
                name: Joi.string().max(200).required(),
                memoryMb: Joi.number().integer().min(1).max(4194304).required()
            })),
            gpuMemoryMb: Joi.number().integer().min(0).max(4194304).allow(null),
            cards: Joi.array().max(8).items(Joi.object({
                name: Joi.string().max(120).required(),
                memoryMb: Joi.number().integer().min(0).max(4194304),
                shared: Joi.boolean(),
                usable: Joi.boolean(),
                why: Joi.string().max(20)
            })),
            diskFreeMb: Joi.number().integer().min(0).allow(null),
            diskTotalMb: Joi.number().integer().min(0).allow(null),
            modelsPath: Joi.string().max(500).allow(null, ''),
            network: Joi.object({
                addresses: Joi.array().max(16).items(Joi.object({
                    address: Joi.string().ip({ version: ['ipv4'], cidr: 'forbidden' }).required(),
                    prefix: Joi.number().integer().min(0).max(32).required(),
                    interface: Joi.string().max(120).allow(''),
                    wired: Joi.boolean(),
                    category: Joi.string().valid('public', 'private', 'domain').allow(null)
                })),
                adapters: Joi.array().max(12).items(Joi.object({
                    name: Joi.string().max(60).required(),
                    kind: Joi.string().valid('wifi', 'ethernet', 'thunderbolt'),
                    link: Joi.boolean(),
                    addresses: Joi.array().max(4).items(Joi.string().ip({ version: ['ipv4'], cidr: 'forbidden' })),
                    local6: Joi.boolean(),
                    internet: Joi.boolean(),
                    category: Joi.string().valid('public', 'private', 'domain')
                })),
                links: Joi.array().max(8).items(Joi.object({
                    address: Joi.string().pattern(/^fe80:[0-9a-f:]+$/i).max(45).required(),
                    interface: Joi.string().max(60).allow('')
                }))
            }),
            detectedAt: Joi.date()
        })
    }),

    memory: Joi.object({
        model: Joi.string().trim().min(1).max(200).required(),
        pooled: Joi.boolean(),
        stop: Joi.boolean()
    }),

    pool: Joi.object({
        role: Joi.string().valid('off', 'lend', 'main').required()
    }),

    updateDevice: Joi.object({
        name: Joi.string().trim().min(1).max(80),
        overrides: Joi.object({
            memoryMb: Joi.number().integer().min(512).max(4194304).allow(null),
            gpuName: Joi.string().trim().max(120).allow(null, ''),
            gpuMemoryMb: Joi.number().integer().min(0).max(1048576).allow(null)
        })
    }).min(1),

    updateSettings: Joi.object({
        ollamaBaseUrl: ollamaUrl.allow(null, ''),
        defaultModel: Joi.string().trim().max(200).pattern(/^[A-Za-z0-9._\-/:]+$/).allow(null, ''),
        maxConcurrentGenerations: Joi.number().integer().min(1).max(8),
        keepAliveMinutes: Joi.number().integer().min(0).max(1440)
    }).min(1),

    testConnection: Joi.object({
        ollamaBaseUrl: ollamaUrl.required()
    })
};

const modelName = Joi.string().min(1).max(200).pattern(/^[A-Za-z0-9._\-/:]+$/)
    .messages({ 'string.pattern.base': 'Model name may only contain letters, digits and . - _ / :' });

const megabytes = Joi.number().integer().min(0).max(4194304);

export const modelSchemas = {
    named: Joi.object({
        name: modelName.required()
    }),

    load: Joi.object({
        name: modelName.allow(null, ''),
        swap: Joi.boolean()
    }),

    // Stage 6B's scores for the models named, and the plan checker's warnings for the steps given.
    scores: Joi.object({
        models: Joi.array().items(Joi.string().trim().max(200)).max(100).default([]),
        steps: Joi.array().items(Joi.object({
            id: Joi.string().max(200).required(),
            model: Joi.string().allow('').max(200),
            acts: Joi.string().max(40),
            skills: Joi.array().items(Joi.string().max(200)).max(20),
            tools: Joi.array().items(Joi.string().max(200)).max(40),
            files: Joi.array().items(Joi.string().max(500)).max(40),
            permissions: Joi.array().items(Joi.string().max(20)).max(5)
        }).unknown(true)).max(100).default([])
    }),

    create: Joi.object({
        name: Joi.string().min(1).max(63).pattern(/^[a-z0-9][a-z0-9._-]*$/).required()
            .messages({ 'string.pattern.base': 'Use lower-case letters, digits, dots, dashes and underscores only' }),
        displayName: Joi.string().trim().min(1).max(80).required(),
        from: modelName.required(),
        system: Joi.string().max(20000).allow(''),
        template: Joi.string().max(20000).allow(''),
        parameters: Joi.object().pattern(
            Joi.string().max(60),
            Joi.alternatives().try(Joi.string().max(500), Joi.number(), Joi.boolean())
        ).max(30)
    }),
    update: Joi.object({
        name: modelName.required(),
        displayName: Joi.string().trim().min(1).max(80),
        from: modelName,
        system: Joi.string().max(20000).allow(''),
        parameters: Joi.object().pattern(
            Joi.string().max(60),
            Joi.alternatives().try(Joi.string().max(500), Joi.number(), Joi.boolean())
        ).max(30)
    }).or('displayName', 'from', 'system', 'parameters'),

    downloadAction: Joi.object({
        id: Joi.objectId().required(),
        action: Joi.string().valid('pause', 'cancel').required()
    }),

    hubSearch: Joi.object({ q: Joi.string().trim().max(80).allow('') }),
    hubFiles: Joi.object({ repo: Joi.string().trim().pattern(/^[\w.-]{1,96}\/[\w.-]{1,96}$/).required(), device: Joi.objectId() }),
    specialistModels: Joi.object({ device: Joi.objectId(), all: Joi.boolean() }),
    catalogueQuery: Joi.object({
        memoryMb: megabytes,
        gpuMemoryMb: megabytes,
        q: Joi.string().trim().max(60).allow(''),
        page: Joi.number().integer().min(1).max(500),
        // How many models a computer's list holds before more are asked for: 200 at first, 200 more each time.
        limit: Joi.number().integer().min(200).max(2000),
        size: Joi.number().valid(4, 8, 12, 24, 48),
        sort: Joi.string().valid('fit', 'largest', 'smallest', 'popular', 'name'),
        purpose: Joi.string().valid('chat', 'writing', 'code', 'reasoning'),
        can: Joi.string().pattern(/^(tools|vision|thinking)(,(tools|vision|thinking))*$/),
        fits: Joi.boolean(),
        minSizeMb: megabytes,
        maxSizeMb: megabytes,
        minMemoryMb: megabytes,
        maxMemoryMb: megabytes,
        minParams: Joi.number().min(0).max(5000),
        maxParams: Joi.number().min(0).max(5000),
        all: Joi.boolean(),
        sample: Joi.boolean(),
        shared: Joi.boolean()
    })
};

const chatAttachmentSchema = new mongoose.Schema({
    name: { type: String, required: true, maxlength: 255 },
    source: { type: String, enum: [SERVICE, 'fs-one'], default: SERVICE },
    path: { type: String, default: null },
    text: { type: String, default: '', required: function needsText() { return !this.image && !this.indexed; } },
    image: { type: String, default: null },
    mime: { type: String, default: null },
    chars: { type: Number, required: true },
    tokens: { type: Number, required: true },
    sent: { type: Boolean, default: false },
    // A document too long to send whole is indexed instead (its pieces are IndexedFile records) and each reply is sent the
    // passages that match; `indexedOn` says where the numbers were made: 'device' (free) or 'server' (charged).
    indexed: { type: Boolean, default: false },
    indexedOn: { type: String, default: null },
    // A file from the person's own computer indexed there is kept there too: the computer that holds its pieces.
    keptOn: { type: String, default: null }
}, { timestamps: { createdAt: true, updatedAt: false } });

const chatMessageSchema = new mongoose.Schema({
    role: { type: String, enum: ['user', 'assistant'], required: true },
    content: { type: String, default: '' },
    thinking: { type: String, default: '' },
    model: { type: String, default: null },
    stats: {
        evalCount: { type: Number, default: null },
        promptEvalCount: { type: Number, default: null },
        durationMs: { type: Number, default: null },
        tokensPerSecond: { type: Number, default: null },
        readSeconds: { type: Number, default: null },
        writeSeconds: { type: Number, default: null },
        toolSeconds: { type: Number, default: null },
        requests: { type: Number, default: null },
        sentTokens: { type: Number, default: null },
        cachedTokens: { type: Number, default: null },
        route: { type: String, default: null }
    },
    errorCode: { type: String, default: null },
    errorDetail: { type: String, default: null },
    stopped: { type: Boolean, default: false },
    steps: { type: [new mongoose.Schema({ tool: String, input: String, sent: String, failed: String, answer: String, save: { type: mongoose.Schema.Types.Mixed, default: undefined } }, { _id: false })], default: [] },
    unverified: { type: [String], default: [] },
    attachmentIds: { type: [mongoose.Schema.Types.ObjectId], default: [] }
}, { timestamps: { createdAt: true, updatedAt: false } });

const instructionSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 120 },
    text: { type: String, required: true },
    source: { type: String, enum: [SERVICE, 'fs-one'], default: SERVICE },
    path: { type: String, default: null }
}, { _id: false });

const promptSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    text: { type: String, required: true },
    source: { type: String, enum: [SERVICE, 'fs-one'], default: SERVICE },
    path: { type: String, default: null }
}, { timestamps: true });

export const Prompt = mongoose.models.Prompt || mongoose.model('Prompt', promptSchema);

export const GUIDE_STEPS = [
    'nav.chat', 'nav.models', 'nav.devices', 'nav.settings',
    'chat.send', 'chat.new',
    'models.installed', 'models.running', 'models.mine', 'models.refresh', 'models.download',
    'devices.read', 'devices.correct'
];
export const MANAGER_GUIDE_STEPS = ['models.download', 'devices.read', 'devices.correct'];

const guideSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    on: { type: Boolean, default: true },
    seen: { type: [String], default: [] }
}, { timestamps: true });
guideSchema.index({ service: 1, user: 1 }, { unique: true });

export const Guide = mongoose.models.Guide || mongoose.model('Guide', guideSchema);
export const guideSchemas = {
    update: Joi.object({ on: Joi.boolean().required() }),
    seen: Joi.object({ key: Joi.string().valid(...GUIDE_STEPS).required() })
};

const noteSchema = new mongoose.Schema({
    key: { type: String, required: true, maxlength: 60 },
    text: { type: String, required: true, maxlength: 2000 },
    updatedAt: { type: Date, default: Date.now }
}, { _id: false });

const chatSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, default: 'New chat', trim: true, maxlength: 120 },
    titled: { type: Boolean, default: false },
    model: { type: String, default: null },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    system: { type: String, default: '' },
    systemSource: { type: String, default: null },
    instructions: { type: [instructionSchema], default: [] },
    skills: { type: [String], default: undefined },
    tools: { type: [String], default: undefined },
    // The model a person picked for each specialist in this chat (Stage 8A), by the specialist's tool name.
    specialistModels: { type: mongoose.Schema.Types.Mixed, default: undefined },
    allowedTools: { type: [String], default: undefined },
    // A chat that plans with skills alone (the Arena's master model): no built-in or connected tools, no web search.
    skillsOnly: { type: Boolean, default: false },
    // The benchmark's comparison: no reply is sent back and no note is added; only what a model never sees stays on.
    bare: { type: Boolean, default: false },
    // With bare: the finished reply is not tidied either, so it is kept exactly as the model wrote it.
    raw: { type: Boolean, default: false },
    // A benchmark round: the skills' worked examples (whole objects) are held back, so a score never comes from copying one.
    noExamples: { type: Boolean, default: false },
    webSearch: { type: Boolean, default: true },
    summary: { type: String, default: '' },
    // A long chat's earlier messages folded into a memory: the model is sent the memory and the messages after it.
    memory: { type: String, default: '' },
    memoryThrough: { type: Number, default: 0 },
    // The numbers of the folded messages' pieces, for searching them (one signed byte a number); never loaded with the chat.
    recall: { type: [new mongoose.Schema({ hash: String, numbers: Buffer }, { _id: false })], default: undefined, select: false },
    draft: { type: new mongoose.Schema({ content: String, thinking: String, model: String, steps: { type: [mongoose.Schema.Types.Mixed], default: undefined }, at: Date }, { _id: false }) },
    // Notes a model kept with save_note, sent with every message of the chat.
    notes: { type: [noteSchema], default: [] },
    continuedFrom: { type: mongoose.Schema.Types.ObjectId, default: null },
    options: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    messages: { type: [chatMessageSchema], default: [] },
    attachments: { type: [chatAttachmentSchema], default: [] },
    // A chat the Arena runs a step or its master in: never listed with the person's chats.
    arena: { type: mongoose.Schema.Types.ObjectId, default: null }
}, { timestamps: true, minimize: false });

chatSchema.index({ service: 1, owner: 1, updatedAt: -1 });

export const Chat = mongoose.models.Chat || mongoose.model('Chat', chatSchema);

// Searching a person's FilesystemOne folders: one record per person with the folders, the key of the personal
// integration Mollama reads them with (sealed, never sent to the page) and what indexing has cost so far, and one record
// per indexed file with its pieces and their numbers (one signed byte a number).
const fileSearchSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    integration: { type: String, default: null },
    key: { type: String, default: null, select: false },
    folders: { type: [String], default: [] },
    state: { type: String, enum: ['waiting', 'indexing', 'ready', 'paused', 'failed'], default: 'waiting' },
    problem: { type: String, default: null },
    files: { type: Number, default: 0 },
    pieces: { type: Number, default: 0 },
    owed: { type: Number, default: 0 },
    spent: { type: Number, default: 0 },
    checkedAt: { type: Date, default: null }
}, { timestamps: true });
fileSearchSchema.index({ service: 1, owner: 1 }, { unique: true });
export const FileSearch = mongoose.models.FileSearch || mongoose.model('FileSearch', fileSearchSchema);

const indexedFileSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    path: { type: String, required: true },
    changedAt: { type: Date, default: null },
    size: { type: Number, default: 0 },
    count: { type: Number, default: 0 },
    problem: { type: String, default: null },
    pieces: { type: [new mongoose.Schema({ at: Number, text: String, hash: String, numbers: Buffer }, { _id: false })], default: [] }
}, { timestamps: true });
indexedFileSchema.index({ service: 1, owner: 1, path: 1 }, { unique: true });
export const IndexedFile = mongoose.models.IndexedFile || mongoose.model('IndexedFile', indexedFileSchema);

export const fileSearchSchemas = {
    folders: Joi.object({ folders: Joi.array().items(Joi.string().trim().min(1).max(1024).pattern(/^\//)).min(1).max(10).required() })
};

export const TOOL_HEALTH_STATES = ['unchecked', 'healthy', 'signin', 'refused', 'unreachable', 'busy', 'blocked', 'empty', 'offline', 'outdated', 'stopped', 'missing', 'waiting'];

const toolSchema = new mongoose.Schema({
    name: { type: String, required: true },
    title: { type: String, default: null },
    description: { type: String, default: '' },
    readOnly: { type: Boolean, default: false },
    input: { type: mongoose.Schema.Types.Mixed, default: null }
}, { _id: false });

// A tool server a person has added. Remote ones are reached from this server by their address; local ones run on
// a linked computer and are reached through the desktop app there, which is the only place their start command is kept.
const toolServerSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    kind: { type: String, enum: ['remote', 'local'], required: true },
    address: { type: String, default: null },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    localId: { type: String, default: null },
    signIn: { type: String, enum: ['none', 'key', 'account'], default: 'none' },
    sealed: { type: String, default: null, select: false },
    signInState: { type: String, default: null, select: false, index: true },
    tools: { type: [toolSchema], default: [] },
    health: { type: String, enum: TOOL_HEALTH_STATES, default: 'unchecked' },
    healthDetail: { type: String, default: null },
    checkedAt: { type: Date, default: null }
}, { timestamps: true });

export const ToolServer = mongoose.models.ToolServer || mongoose.model('ToolServer', toolServerSchema);

const toolServerName = Joi.string().trim().min(1).max(60);
export const toolSchemas = {
    serverId: Joi.object({ id: Joi.objectId().required() }),
    add: Joi.object({
        kind: Joi.string().valid('remote', 'local').required(),
        name: toolServerName.required(),
        address: Joi.when('kind', { is: 'remote', then: Joi.string().trim().uri({ scheme: ['https'] }).max(500).required(), otherwise: Joi.forbidden() }),
        key: Joi.when('kind', { is: 'remote', then: Joi.string().trim().max(4000).allow('', null), otherwise: Joi.forbidden() }),
        device: Joi.when('kind', { is: 'local', then: Joi.objectId().required(), otherwise: Joi.forbidden() }),
        localId: Joi.when('kind', { is: 'local', then: Joi.string().pattern(/^[a-z0-9-]{8,40}$/).required(), otherwise: Joi.forbidden() })
    }),
    update: Joi.object({ name: toolServerName, key: Joi.string().trim().max(4000).allow('', null) }).min(1),
    callback: Joi.object({ state: Joi.string().max(200), code: Joi.string().max(4000), iss: Joi.string().max(1000) }).unknown(true)
};

export const PROVIDER_HEALTH_STATES = ['unchecked', 'healthy', 'refused', 'credit', 'busy', 'unreachable', 'empty'];

// A company that runs models online, connected by one person with their own key. The key is kept sealed.
const providerSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, required: true },
    name: { type: String, required: true },
    sealed: { type: String, default: null, select: false },
    models: { type: [new mongoose.Schema({ name: String, title: String, contextLength: Number, vision: Boolean, maxOutput: Number, tools: Boolean, costIn: Number, costOut: Number }, { _id: false })], default: [] },
    // Cloud only: what has been used but not yet charged, in cents (the ledger takes whole cents), and whether the
    // person turned it off.
    owed: { type: Number, default: 0 },
    off: { type: Boolean, default: false },
    health: { type: String, enum: PROVIDER_HEALTH_STATES, default: 'unchecked' },
    checkedAt: { type: Date, default: null }
}, { timestamps: true });
providerSchema.index({ service: 1, owner: 1, kind: 1 }, { unique: true });

export const Provider = mongoose.models.Provider || mongoose.model('Provider', providerSchema);

const providerKey = Joi.string().trim().min(8).max(4000).required();
// A skill a person added by its address. The text is kept as it was read, so it does not change under them.
const skillSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, default: '', maxlength: 400 },
    text: { type: String, required: true },
    address: { type: String, required: true, maxlength: 600 },
    checkedAt: { type: Date, default: Date.now }
}, { timestamps: true });
skillSchema.index({ service: 1, owner: 1, address: 1 }, { unique: true });

export const Skill = mongoose.models.Skill || mongoose.model('Skill', skillSchema);


export const skillSchemas = {
    skillId: Joi.object({ id: Joi.string().pattern(/^[a-z0-9-]{1,60}$/).required() }),
    file: Joi.object({ path: Joi.string().trim().max(200).pattern(/^[\w./ -]+$/).required() }),
    add: Joi.object({ address: Joi.string().trim().uri({ scheme: ['https'] }).max(600).required() })
};

// One run of training a model on a person's own computer: what was asked for and how it went. The lessons themselves
// are sent to the computer and not kept here.
const trainScoreSchema = new mongoose.Schema({
    recalled: { type: Number, default: 0 },
    of: { type: Number, default: 0 },
    kept: { type: Number, default: 0 },
    keptOf: { type: Number, default: 0 }
}, { _id: false });
const trainingSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // Where it runs: one of the person's computers. A rented graphics card will be the second kind.
    where: { type: String, enum: ['computer'], default: 'computer' },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true },
    name: { type: String, required: true },
    base: { type: String, required: true },
    kind: { type: String, enum: ['habits', 'facts'], required: true },
    settings: { type: mongoose.Schema.Types.Mixed, default: null },
    lessons: { type: Number, required: true },
    status: { type: String, enum: ['queued', 'setting-up', 'scoring', 'training', 'saving', 'done', 'failed', 'stopped'], default: 'queued' },
    stage: { type: String, default: null },
    percent: { type: Number, default: 0 },
    loss: { type: Number, default: null },
    before: { type: trainScoreSchema, default: undefined },
    after: { type: trainScoreSchema, default: undefined },
    seconds: { type: Number, default: null },
    detail: { type: String, default: null },
    // The computer kept what this run learned (its adapter), so it can be merged with another run of the same original.
    adapter: { type: Boolean, default: false },
    // How much the run changed each kind of weight matrix (query, value...), measured from its adapter: mean and per layer.
    change: { type: Object, default: undefined },
    // A merge of two trained models: their names.
    merged: { type: [String], default: undefined },
    finishedAt: { type: Date, default: null }
}, { timestamps: true });
export const Training = mongoose.models.Training || mongoose.model('Training', trainingSchema);
// A person's own Hugging Face key, for downloading a model whose makers let in only those who agreed to their terms.
// Sealed, never sent back, and used only for checking access and for that download.
const hubKeySchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    account: { type: String, default: null },
    sealed: { type: String, required: true, select: false }
}, { timestamps: true });
hubKeySchema.index({ service: 1, owner: 1 }, { unique: true });
export const HubKey = mongoose.models.HubKey || mongoose.model('HubKey', hubKeySchema);
export const trainingSchemas = {
    trainingId: Joi.object({ id: Joi.objectId().required() }),
    merge: Joi.object({
        first: Joi.objectId().required(),
        second: Joi.objectId().required(),
        name: Joi.string().trim().lowercase().pattern(/^[a-z0-9][a-z0-9-]{1,38}$/).required().messages({ 'string.pattern.base': 'Name the model with 2 to 39 small letters, digits and hyphens.' })
    }),
    hubKey: Joi.object({ key: Joi.string().trim().pattern(/^hf_[A-Za-z0-9]{20,80}$/).required().messages({ 'string.pattern.base': 'A Hugging Face key starts with hf_. Copy it from Settings, Access Tokens on Hugging Face.' }) }),
    base: Joi.object({ device: Joi.objectId().required(), source: Joi.string().trim().max(220).required(), kind: Joi.string().valid('habits', 'facts').default('habits') }),
    models: Joi.object({ device: Joi.objectId().required(), kind: Joi.string().valid('habits', 'facts').default('habits') }),
    start: Joi.object({
        device: Joi.objectId().required(),
        base: Joi.string().trim().max(220).required(),
        name: Joi.string().trim().lowercase().pattern(/^[a-z0-9][a-z0-9-]{1,38}$/).required().messages({ 'string.pattern.base': 'Name the model with 2 to 39 small letters, digits and hyphens.' }),
        kind: Joi.string().valid('habits', 'facts').required(),
        lessons: Joi.string().max(1200000).required(),
        settings: Joi.object().unknown(true).max(40)
    }),
    plan: Joi.object({
        device: Joi.objectId().required(),
        base: Joi.string().trim().max(220).required(),
        kind: Joi.string().valid('habits', 'facts').required(),
        count: Joi.number().integer().min(0).max(100000).default(0),
        longest: Joi.number().integer().min(0).max(2000000).default(0),
        settings: Joi.object().unknown(true).max(40)
    })
};

export const providerSchemas = {
    providerId: Joi.object({ id: Joi.objectId().required() }),
    add: Joi.object({ kind: Joi.string().pattern(/^[a-z]{2,20}$/).required(), key: providerKey }),
    update: Joi.object({ key: providerKey }),
    cloud: Joi.object({ on: Joi.boolean().required() })
};

const generationOptions = Joi.object({
    temperature: Joi.number().min(0).max(2),
    num_ctx: Joi.number().integer().min(512).max(262144),
    top_p: Joi.number().min(0).max(1),
    top_k: Joi.number().integer().min(0).max(500),
    min_p: Joi.number().min(0).max(1),
    // Whether a model that can think does so first; left out, it thinks.
    think: Joi.boolean(),
    repeat_penalty: Joi.number().min(0).max(5),
    seed: Joi.number().integer(),
    num_predict: Joi.number().integer().min(-1).max(100000)
});

const filePath = Joi.string().min(1).max(1000).pattern(/^\/(?!.*\/\/)[^\0]*$/)
    .messages({ 'string.pattern.base': 'A file path starts with / and has no empty parts' });

const instruction = {
    name: Joi.string().trim().min(1).max(120).required(),
    text: Joi.string().min(1).max(100000).required(),
    source: Joi.string().valid(SERVICE, 'fs-one'),
    path: Joi.string().max(1000).allow(null, '')
};

export const promptSchemas = {
    promptId: Joi.object({ id: Joi.objectId().required() }),
    create: Joi.object(instruction),
    update: Joi.object({ name: instruction.name.optional(), text: instruction.text.optional() }).min(1)
};

const chatFields = {
    title: Joi.string().trim().min(1).max(120),
    model: modelName.allow(null),
    device: Joi.objectId().allow(null),
    system: Joi.string().max(100000).allow(''),
    systemSource: Joi.string().max(1000).allow(null, ''),
    instructions: Joi.array().max(10).items(Joi.object(instruction)),
    skills: Joi.array().max(30).items(Joi.string().pattern(/^[a-z0-9-]{1,60}$/)).allow(null),
    tools: Joi.array().max(40).items(Joi.string().pattern(/^[a-z0-9_]{1,40}$/)).allow(null),
    specialistModels: Joi.object().pattern(Joi.string().valid('ask_coder', 'ask_reasoner', 'ask_cad', 'make_picture', 'make_3d'), Joi.alternatives().try(Joi.string().trim().allow('').max(200), Joi.object({ model: Joi.string().trim().max(200).required(), device: Joi.objectId().allow(null) }))).allow(null),
    webSearch: Joi.boolean(),
    skillsOnly: Joi.boolean(),
    bare: Joi.boolean(),
    raw: Joi.boolean(),
    noExamples: Joi.boolean(),
    options: generationOptions
};

export const chatSchemas = {
    chatId: Joi.object({ id: Joi.objectId().required() }),
    saveId: Joi.object({ id: Joi.objectId().required(), saveId: Joi.string().pattern(/^[a-f0-9]{16}$/).required() }),
    attachmentId: Joi.object({ id: Joi.objectId().required(), attachmentId: Joi.objectId().required() }),
    list: Joi.object({ search: Joi.string().trim().max(100).allow('') }),
    create: Joi.object(chatFields),
    update: Joi.object(chatFields).min(1),
    saveAnswer: Joi.object({ answer: Joi.string().valid('save', 'always', 'no').required() }),
    saveFile: Joi.object({ id: Joi.objectId().required(), saveId: Joi.string().pattern(/^[a-f0-9]{16}$/).required(), index: Joi.number().integer().min(0).max(39).required() }),
    permission: Joi.object({ id: Joi.string().pattern(/^[a-z0-9]{6,40}$/).required(), answer: Joi.string().valid('once', 'always', 'no').required() }),
    send: Joi.object({
        content: Joi.string().min(1).max(100000),
        regenerate: Joi.boolean(),
        live: Joi.boolean(),
        anyway: Joi.boolean(),
        editIndex: Joi.number().integer().min(0).max(199),
    }).or('content', 'regenerate').without('regenerate', ['content', 'editIndex']).with('editIndex', 'content'),
    attachUpload: Joi.object({ name: Joi.string().trim().min(1).max(255).required(), index: Joi.boolean() }),
    attachFile: Joi.object({ path: filePath.required(), index: Joi.boolean() }),
    exportQuery: Joi.object({ format: Joi.string().valid('markdown', 'jsonl').default('markdown') }),
    assetId: Joi.object({ id: Joi.objectId().required(), assetId: Joi.objectId().required() }),
    browse: Joi.object({ path: filePath.default('/') }),
    remote: Joi.object({ url: Joi.string().uri({ scheme: ['http', 'https'] }).max(2000).required() }),
    fileText: Joi.object({ path: filePath.required(), model: modelName }),
    fileSaveAddress: Joi.object({
        folder: filePath.required(),
        name: Joi.string().trim().min(1).max(200).pattern(/^[^\\/\0]+$/).required(),
        url: Joi.string().uri({ scheme: ['https'] }).max(2000).required()
    }),
    fileSave: Joi.object({
        folder: filePath.required(),
        name: Joi.string().trim().min(1).max(200).pattern(/^[^\\/\0]+$/).required(),
        content: Joi.string().min(1).max(2000000).required()
    })
};

// One rented graphics card: a machine at Hyperstack that is one of its person's computers for as long as it runs.
// price is what the person pays an hour and cost what the provider charges Mollama, both in cents; limit is the credit
// set aside for it. provider says who runs the machine (never shown to the person). It counts as ended only once the
// provider confirms the machine is gone.
const rentalSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', default: null },
    provider: { type: String, enum: ['runpod', 'hyperstack'], default: 'hyperstack' },
    card: {
        key: { type: String, default: '' },
        flavor: { type: String, required: true },
        gpu: { type: String, required: true },
        count: { type: Number, default: 1 },
        memoryMb: { type: Number, default: 0 },
        region: { type: String, default: '' }
    },
    price: { type: Number, required: true },
    cost: { type: Number, required: true },
    limit: { type: Number, required: true },
    minutes: { type: Number, required: true },
    idleMinutes: { type: Number, required: true },
    state: { type: String, enum: ['starting', 'running', 'ending', 'ended'], default: 'starting', index: true },
    machine: { id: { type: mongoose.Schema.Types.Mixed, default: null }, name: { type: String, required: true } },
    readyAt: { type: Date, default: null },
    linkedAt: { type: Date, default: null },
    activeAt: { type: Date, default: null },
    warned: { type: [String], default: [] },
    endingAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    reason: { type: String, enum: ['asked', 'limit', 'time', 'idle', 'failed', 'gone', null], default: null },
    detail: { type: String, default: null },
    spent: { type: Number, default: 0 },
    deleteTries: { type: Number, default: 0 },
    // Which of its person's places an open rental takes; taken away when it ends.
    slot: { type: Number },
    // Models chosen when renting, downloaded onto it as soon as it links.
    models: { type: [String], default: [] },
    // More time bought while it ran: each extension that needed more credit set it aside as a hold of its own.
    extended: { type: [{ _id: false, hours: Number, hold: String, amount: Number, at: Date }], default: [] }
}, { timestamps: true });
rentalSchema.index({ service: 1, user: 1, slot: 1 }, { unique: true, partialFilterExpression: { slot: { $type: 'number' } } });
export const Rental = mongoose.models.Rental || mongoose.model('Rental', rentalSchema);
export const rentalSchemas = {
    rentalId: Joi.object({ id: Joi.objectId().required() }),
    start: Joi.object({
        flavor: Joi.string().trim().max(80).required(),
        hours: Joi.number().integer().min(1).max(24),
        limit: Joi.number().integer().min(1).max(100000),
        // The price an hour the person saw, in cents: never charged more without being shown it first.
        price: Joi.number().integer().min(0).max(1000000),
        // Models to download onto it as soon as it is ready, by their Ollama names (name or name:tag).
        models: Joi.array().items(Joi.string().trim().max(120).pattern(/^[a-z0-9][a-z0-9._\/-]*(:[a-z0-9][a-z0-9._-]*)?$/i)).max(8).unique()
    }),
    compare: Joi.object({ day: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/) }),
    extend: Joi.object({ hours: Joi.number().integer().min(1).max(12).required() })
};

// The Arena: a project holds a plan (flow text) and its conversation with the master model; every run of it is kept,
// with each step's state, drafts, reviews and result. Mollama's own collections.
const arenaNoteSchema = new mongoose.Schema({ text: { type: String, maxlength: 2000 }, who: String, at: { type: Date, default: Date.now } }, { _id: false });
const arenaProjectSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, default: 'New project', trim: true, maxlength: 120 },
    plan: { type: String, default: '', maxlength: 400000 },
    phase: { type: String, enum: ['planning', 'ran', 'finished'], default: 'planning' },
    messages: { type: [new mongoose.Schema({ from: String, text: String, drew: Boolean, at: { type: Date, default: Date.now } }, { _id: false })], default: [] },
    master: { type: new mongoose.Schema({ chatId: String, model: String, device: String, skills: String, seen: String, guided: Boolean }, { _id: false }), default: () => ({}) },
    notes: { type: [arenaNoteSchema], default: [] },
    template: { type: Boolean, default: false }
}, { timestamps: true, minimize: false });
arenaProjectSchema.index({ service: 1, owner: 1, updatedAt: -1 });
export const ArenaProject = mongoose.models.ArenaProject || mongoose.model('ArenaProject', arenaProjectSchema);

const arenaRunSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    number: { type: Number, default: 1 },
    status: { type: String, enum: ['running', 'stopping', 'answering', 'done', 'partial', 'stopped', 'failed'], default: 'running', index: true },
    plan: { type: String, default: '' },
    task: { type: String, default: '' },
    master: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    steps: { type: [mongoose.Schema.Types.Mixed], default: [] },
    links: { type: [mongoose.Schema.Types.Mixed], default: [] },
    notes: { type: [arenaNoteSchema], default: [] },
    trace: { type: [mongoose.Schema.Types.Mixed], default: [] },
    changes: { type: [mongoose.Schema.Types.Mixed], default: [] },
    minutes: { type: Number, default: null },
    // Budgets for the whole run: tokens read and written, and Cloud credit in cents; what it has spent so far.
    tokens: { type: Number, default: null },
    credit: { type: Number, default: null },
    spent: { type: mongoose.Schema.Types.Mixed, default: () => ({ tokens: 0, cents: 0, groups: {} }) },
    mode: { type: String, enum: ['gentle', 'fast'], default: 'gentle' },
    from: { type: mongoose.Schema.Types.Mixed, default: null },
    final: { type: String, default: '' },
    message: { type: String, default: '' },
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null }
}, { timestamps: true, minimize: false });
arenaRunSchema.index({ service: 1, owner: 1, project: 1, number: -1 });
export const ArenaRun = mongoose.models.ArenaRun || mongoose.model('ArenaRun', arenaRunSchema);

const arenaFields = {
    name: Joi.string().trim().max(120),
    plan: Joi.string().allow('').max(400000),
    phase: Joi.string().valid('planning', 'ran', 'finished'),
    template: Joi.boolean(),
    messages: Joi.array().items(Joi.object({ from: Joi.string().valid('person', 'master', 'edit', 'error', 'note').required(), text: Joi.string().allow('').max(60000).required(), drew: Joi.boolean() }).unknown(true)).max(400),
    notes: Joi.array().items(Joi.object({ text: Joi.string().trim().min(1).max(2000).required(), who: Joi.string().max(60) }).unknown(true)).max(60),
    master: Joi.object({ chatId: Joi.string().allow('', null).max(40), model: Joi.string().allow('', null).max(200), device: Joi.string().allow('', null).max(40), skills: Joi.string().allow('').max(2000), seen: Joi.string().allow('').max(400000), guided: Joi.boolean() })
};
export const arenaSchemas = {
    id: Joi.object({ id: Joi.objectId().required() }),
    create: Joi.object({ ...arenaFields, from: Joi.string().trim().max(60).pattern(/^[a-z0-9-]+$/i) }),
    update: Joi.object(arenaFields).min(1),
    start: Joi.object({ task: Joi.string().allow('').max(4000), minutes: Joi.number().integer().min(1).max(1440), tokens: Joi.number().integer().min(100).max(1e9), credit: Joi.number().integer().min(1).max(1e6), mode: Joi.string().valid('gentle', 'fast'), from: Joi.objectId(), at: Joi.string().max(200) }),
    step: Joi.object({ id: Joi.objectId().required(), step: Joi.string().max(200).required() }),
    change: Joi.object({ id: Joi.objectId().required(), n: Joi.number().integer().min(1).required() }),
    answer: Joi.object({ approve: Joi.boolean().required(), text: Joi.string().allow('').max(4000) }),
    replay: Joi.object({ model: Joi.string().trim().min(1).max(200).required(), device: Joi.objectId().required() }),
    file: Joi.object({ name: Joi.string().trim().min(1).max(300).required() }),
    fileSave: Joi.object({ name: Joi.string().trim().min(1).max(300).required() }),
    stop: Joi.object({ now: Joi.boolean() }),
    note: Joi.object({ text: Joi.string().trim().min(1).max(2000).required() })
};

// The Training Lab: one project from materials to a trained model. The helper model writes the lessons here, where the
// person reads and changes them, so unlike a plain training this record holds them. Mollama's own collection.
const labLessonSchema = new mongoose.Schema({
    question: { type: String, required: true, maxlength: 4000 },
    answer: { type: String, required: true, maxlength: 8000 },
    from: { type: String, default: 'book', maxlength: 40 },
    // Kept out of the training and asked in the exam instead.
    held: { type: Boolean, default: false },
    edited: { type: Boolean, default: false },
    // Read and passed by the person: every card of an exercise whose lessons must be checked (Safety first) needs it.
    checked: { type: Boolean, default: false }
});
const labSchema = new mongoose.Schema({
    service: { type: String, default: SERVICE, immutable: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device', required: true },
    model: { type: String, required: true },
    base: { type: String, required: true },
    kind: { type: String, enum: ['habits', 'facts'], default: 'facts' },
    helper: { type: new mongoose.Schema({ device: String, model: String }, { _id: false }), default: () => ({}) },
    book: { type: new mongoose.Schema({ name: { type: String, maxlength: 200 }, bytes: Number, text: { type: String, maxlength: 400000 } }, { _id: false }), default: () => ({}) },
    lessons: { type: [labLessonSchema], default: [] },
    writing: { type: new mongoose.Schema({ status: { type: String, enum: ['idle', 'writing', 'done', 'failed', 'stopped'], default: 'idle' }, from: String, done: Number, of: Number, detail: String }, { _id: false }), default: () => ({}) },
    training: { type: mongoose.Schema.Types.ObjectId, ref: 'Training', default: null },
    exam: { type: new mongoose.Schema({ status: { type: String, enum: ['idle', 'running', 'done', 'failed'], default: 'idle' }, stage: String, percent: Number, detail: String, tests: { type: [mongoose.Schema.Types.Mixed], default: [] }, blind: { type: [mongoose.Schema.Types.Mixed], default: [] } }, { _id: false }), default: () => ({}) },
    result: { type: String, enum: ['none', 'kept', 'thrown'], default: 'none' }
}, { timestamps: true, minimize: false });
labSchema.index({ service: 1, owner: 1, updatedAt: -1 });
export const Lab = mongoose.models.Lab || mongoose.model('Lab', labSchema);
export const labSchemas = {
    id: Joi.object({ id: Joi.objectId().required() }),
    lesson: Joi.object({ id: Joi.objectId().required(), lesson: Joi.objectId().required() }),
    helper: Joi.object({ device: Joi.objectId().required(), model: Joi.string().trim().min(1).max(200).required() }),
    create: Joi.object({
        device: Joi.objectId().required(),
        model: Joi.string().trim().max(200).required(),
        name: Joi.string().trim().lowercase().pattern(/^[a-z0-9][a-z0-9-]{1,38}$/).required().messages({ 'string.pattern.base': 'Name the model with 2 to 39 small letters, digits and hyphens.' }),
        kind: Joi.string().valid('habits', 'facts').default('facts'),
        helper: Joi.object({ device: Joi.objectId().required(), model: Joi.string().trim().min(1).max(200).required() }).required()
    }),
    update: Joi.object({
        name: Joi.string().trim().lowercase().pattern(/^[a-z0-9][a-z0-9-]{1,38}$/).messages({ 'string.pattern.base': 'Name the model with 2 to 39 small letters, digits and hyphens.' }),
        kind: Joi.string().valid('habits', 'facts'),
        helper: Joi.object({ device: Joi.objectId().required(), model: Joi.string().trim().min(1).max(200).required() }),
        book: Joi.object({ name: Joi.string().trim().allow('').max(200).default(''), bytes: Joi.number().integer().min(0).default(0), text: Joi.string().allow('').max(400000).required() })
    }).min(1),
    book: Joi.object({ name: Joi.string().trim().min(1).max(200).required() }),
    write: Joi.object({ from: Joi.string().trim().max(40).pattern(/^[a-z]+$/).required() }),
    editLesson: Joi.object({ question: Joi.string().trim().min(1).max(4000), answer: Joi.string().trim().min(1).max(8000), checked: Joi.boolean() }).and('question', 'answer').or('question', 'checked'),
    pick: Joi.object({ at: Joi.number().integer().min(0).max(40).required(), pick: Joi.string().valid('first', 'second').required() }),
    result: Joi.object({ keep: Joi.boolean().required() })
};
