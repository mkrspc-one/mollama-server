import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import express from 'express';
import mongoose from 'mongoose';
import logger from '../utils/app.logger.js';
import { asyncHandler, getNotificationService } from '../middleware/app.middleware.js';
import { hasRight, RIGHTS, ROLES, RIGHT_ASSIGNMENT } from '../config/rights.js';
import User from '../models/user.model.js';
import { SERVICE, Device, Setting, PersonalModel, Download, Chat, Prompt, Guide, GUIDE_STEPS, MANAGER_GUIDE_STEPS, chatSchemas, labSchemas, ToolServer, Provider, Skill, Training, Rental, FileSearch, IndexedFile, ArenaProject, ArenaRun, Lab } from '../models/ai.model.js';
import {
    OllamaError, mapOllamaError, UNREADABLE_CALL, memoryNeededMb, createOllamaClient, libraryModels, libraryEntries, loadLibrarySizes, librarySizes, friendlyName, cloudTitle, computerName, detectHardware, appleGpus, readDisk, rankCatalogue, fitModel, fitNotes, fitPool, freeHardware, poolShareMb, poolSplit, GPU_HEADROOM_MB, RAM_RESERVE_MB,
    GenerationQueue, estimateTokens, extractText, createFilesClient, createFileGrants, createGrantedFiles, imageTypeOf, MAX_IMAGE_BYTES, MAX_CHAT_IMAGE_BYTES, runInSandbox, takeFromSandbox, letSandboxGo, sandboxReady, poolGroups, connectionProblems, privateKind, subnetOf, MAX_PROGRAM_SECONDS, MAX_ATTACHMENT_BYTES, fetchRemote, MAX_REMOTE_BYTES,
    searchReady, searchWeb, readPage, deviceGateway,
    CLOUD_PROVIDERS, CLOUD_SERVICE, PROVIDER_HEALTH, createCloudClient, ollamaOnlineNames, runsOnline,
    TOOL_HEALTH, TOOL_CATALOGUE, TOOL_LOCAL_CATALOGUE, toolKeyNeeded, listedTool, seal, unseal, accountKeeper, withToolServer, finishToolSignIn, readTools, toolFault, ToolSignInError,
    hyperstack, hyperstackReady, machinePrefix, machineScript, HyperstackError, skippedCards, otherCards,
    ProviderError, rentalProviders, providerOf, containerScript
} from '../middleware/ai.middleware.js';
import { billingOn, balanceOf, setAside, settle, charge, money, BillingError, moneyIsReal } from './billing.controller.js';

const MB = 1024 * 1024;
// Models seen in the live list from ollama.com, remembered so installed models can show their description and size.
const knownModels = new Map();
const hostName = (address) => {
    try {
        return new URL(address).hostname.replace(/^www\./, '');
    } catch {
        return 'Source';
    }
};
const CATALOGUE_PAGE = 48;
const SAMPLE = { full: 6, mixed: 3, large: 3 };
const POPULAR_MODELS = 40;
const PICK_ORDER = { fast: 0, balanced: 1, best: 2, code: 3, reasoning: 3 };
const CLOUD_FIT = { verdict: 'cloud', label: 'Cloud only', fits: false, memoryNeededMb: 0, tokensPerSecond: null };
// A size: 7b, 135m, or Gemma's effective sizes (e4b).
const SIZE_WORD = /^e?\d+(\.\d+)?[bm]$/;
const squash = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '');
const closeTo = (a, b, most) => {
    if (Math.abs(a.length - b.length) > most) return false;
    let row = Array.from({ length: b.length + 1 }, (unused, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        row = next;
    }
    return row[b.length] <= most;
};
// How well a model answers the words searched for; 0 means it does not. Spaces, dots and hyphens in a name are
// ignored, a name counts for more than a description, and a loose search forgives a letter or two in a name.
const searchScore = (model, words, loose = false) => {
    const name = squash(model.name);
    const text = `${model.description} ${model.capabilities.join(' ')}`.toLowerCase();
    const parts = model.name.toLowerCase().split(/[^a-z0-9]+|(?<=[a-z])(?=\d)/).filter(Boolean);
    let score = words.length > 1 && squash(words.join('')) === name ? 100 : 0;
    for (const word of words) {
        const plain = squash(word);
        let gained = 0;
        if (plain && name === plain) gained = 100;
        else if (plain && name.startsWith(plain)) gained = 40;
        else if (plain && name.includes(plain)) gained = 20;
        else if (text.includes(word)) gained = 5;
        else if (loose && plain.length >= 4 && parts.some((part) => closeTo(part, plain, plain.length >= 8 ? 2 : 1))) gained = 2;
        if (gained === 0) return 0;
        score += gained;
    }
    return score;
};

// The whole library, searched and ordered on the server and handed out a page at a time.
// Recommendations come only from the most downloaded models, so an obscure model is never the suggestion.
// Hugging Face's GGUF models in the shape of the library's entries, for a computer's list: its most downloaded, or what
// the words searched find there, read a hundred at a time (`cursor` paging) until enough are held. Its search gives each
// model's parameter count, so the size of its usual download (Q4_K_M, about 0.6 bytes a parameter) is estimated and the
// same fit check is made; the exact sizes come when a model is opened (`listHubFiles`).
const CATALOGUE_LIMIT = 200;
const FIT_RANK = { gpu: 0, cpu: 1, mixed: 2, too_large: 3 };
const HUB_PAGE = 100;
const hubPages = new Map();
const hubPage = async (address) => {
    const held = hubPages.get(address);
    if (held && Date.now() - held.at < 10 * 60 * 1000) return held.page;
    // The suite never reaches the real Hugging Face: a test that wants its models stands in for it.
    if (!trainFetch && process.env.NODE_ENV === 'test') return { models: [], next: null };
    const reply = await (trainFetch || fetch)(address, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!reply.ok) throw Object.assign(new Error(`Hugging Face answered ${reply.status}`), { status: reply.status });
    const models = await reply.json();
    const next = String(reply.headers?.get?.('link') || '').match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    const page = { models: Array.isArray(models) ? models : [], next };
    hubPages.set(address, { page, at: Date.now() });
    if (hubPages.size > 100) hubPages.delete(hubPages.keys().next().value);
    return page;
};
// A speculative-decoding helper (Gemma's `-assistant`, MTP or draft heads) or a model split into layers cannot chat on
// its own, so it is left out. Hugging Face counts the parameters of one file, which for some copies is an adapter or a
// helper: when the name says a size (E4B, 8B) and the count is under a third of it, the name's size is taken.
const HUB_HELPER = /(^|[-_.])(mtp|draft|eagle\d*|layers)([-_.]|$)/i;
export const hubEntry = (model) => {
    let total = Number(model?.gguf?.total);
    if (!model?.id || model.gated || model.private || !(total > 0)) return null;
    if (/-assistant$/.test(String(model.gguf.architecture || '')) || HUB_HELPER.test(String(model.id).split('/').pop())) return null;
    const named = Number(String(model.id).split('/').pop().match(/(?:^|[-_.])e?(\d+(?:\.\d+)?)b(?=$|[-_.])/i)?.[1]) * 1e9;
    if (named > 0 && total < named / 3) total = named;
    const parameters = Math.round(total / 1e8) / 10;
    const name = String(model.id).split('/').pop().replace(/[-_.]?gguf$/i, '');
    const words = String(model.id).toLowerCase();
    return {
        tag: `hf.co/${model.id}`,
        name,
        source: 'huggingface',
        description: `${name} from ${String(model.id).split('/')[0]}, in several download sizes.`,
        goodFor: ['chat', ...(/coder|code/.test(words) ? ['code'] : []), ...(/r1|reason|think/.test(words) ? ['reasoning'] : [])],
        capabilities: [...(model.pipeline_tag === 'image-text-to-text' ? ['vision'] : []), ...(/think|r1/.test(words) ? ['thinking'] : [])],
        parameters,
        sizeMb: Math.round((total * 0.6) / MB),
        sizeEstimated: true,
        contextLength: Number(model.gguf.context_length) || null,
        moe: /a\d+(\.\d+)?b|moe|mixtral/.test(words),
        pulls: Number(model.downloads) || 0,
        likes: Number(model.likes) || 0,
        updated: model.lastModified ? new Date(model.lastModified).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : null,
        sizes: [],
        cloudOnly: false
    };
};
// One model's family across both places: its name without its size, maker, format or tuning words (qwen3.8:27b and
// unsloth/Qwen3.8-27B-GGUF are both qwen38). Two entries are the same model when their families match and their sizes
// are within an eighth of each other, since the library rounds a size (14b) that Hugging Face counts (14.7B).
export const modelFamily = (name) => String(name).toLowerCase().split('/').pop().split(':')[0]
    .replace(/[-_.](gguf|instruct|chat|it|hf|imatrix|ud)\b/g, '')
    .replace(/[-_.]a\d+(\.\d+)?b\b/g, '')
    .replace(/[-_.]?\d+(\.\d+)?x?\d*(\.\d+)?b\b/g, '')
    .replace(/[^a-z0-9]/g, '');
const sameSize = (a, b) => a > 0 && b > 0 && Math.abs(a - b) <= Math.max(a, b) / 8;
// Merges Hugging Face's entries into the library's: a model in both keeps the library's entry and gains its most
// downloaded Hugging Face copy (`hub`); one only on Hugging Face stays once, by its most downloaded copy.
const mergeSources = (library, hub) => {
    const byFamily = new Map();
    const keep = (entry) => {
        const family = modelFamily(entry.tag);
        if (!family || !(entry.parameters > 0)) return;
        if (!byFamily.has(family)) byFamily.set(family, []);
        byFamily.get(family).push(entry);
    };
    library.filter((entry) => !entry.cloudOnly).forEach(keep);
    const alone = [];
    for (const entry of hub) {
        const same = (byFamily.get(modelFamily(entry.tag)) || []).find((one) => sameSize(one.parameters, entry.parameters));
        if (same?.source === 'huggingface') continue;
        if (same) {
            if (!same.hub) same.hub = entry.tag.replace(/^hf\.co\//, '');
            continue;
        }
        const own = { ...entry, hub: entry.tag.replace(/^hf\.co\//, '') };
        keep(own);
        alone.push(own);
    }
    return [...library, ...alone];
};
const hubCatalogue = async (words, want) => {
    const search = new URLSearchParams({ ...(words ? { search: words } : {}), filter: 'gguf', sort: 'downloads', direction: '-1', limit: String(HUB_PAGE) });
    let address = `https://huggingface.co/api/models?${search}&expand[]=gguf&expand[]=downloads&expand[]=likes&expand[]=lastModified&expand[]=pipeline_tag`;
    const entries = [];
    for (let read = 0; address && entries.length < want && read < 10; read += 1) {
        const { models, next } = await hubPage(address);
        entries.push(...models.map(hubEntry).filter(Boolean));
        address = next;
    }
    return { entries, more: Boolean(address) };
};

// With picks off the list is only the list: nothing in it is marked or moved to the front. A computer's list
// (`downloadable`) holds only what can be downloaded, from Ollama's library and Hugging Face alike, at most `limit`.
const liveCatalogue = async (query, hardware, { picks = true, downloadable = false } = {}) => {
    const models = await libraryModels();
    const limit = downloadable ? Number(query?.limit) || CATALOGUE_LIMIT : Infinity;
    const words = String(query?.q || '').toLowerCase().split(/[\s:]+/).filter(Boolean);
    // A word such as 7b asks for that size of a model, unless it is part of a model's name.
    const sizes = words.filter((word) => SIZE_WORD.test(word) && !models.some((model) => squash(model.name).includes(squash(word))));
    const terms = words.filter((word) => !sizes.includes(word));
    const purpose = query?.purpose || null;
    const can = String(query?.can || '').split(',').filter(Boolean);
    const fitting = Boolean(hardware) && (query?.fits === true || query?.fits === 'true');
    // Ranges: the size of the download, the memory the model needs to run, and its size in billions of parameters.
    const span = (low, high) => (query?.[low] === undefined && query?.[high] === undefined ? null : [Number(query?.[low]) || 0, query?.[high] === undefined ? Infinity : Number(query[high])]);
    const ranges = { size: span('minSizeMb', 'maxSizeMb'), memory: span('minMemoryMb', 'maxMemoryMb'), params: span('minParams', 'maxParams') };
    const ranged = Object.values(ranges).some(Boolean);
    const between = ([low, high], value) => value >= low && value <= high;
    // A model that runs only on Ollama's servers has no size here, so a range leaves it out.
    const inRange = (entry) => !ranged || (!entry.cloudOnly
        && (!ranges.size || between(ranges.size, entry.sizeMb))
        && (!ranges.memory || between(ranges.memory, entry.fit?.memoryNeededMb || memoryNeededMb(entry)))
        && (!ranges.params || between(ranges.params, entry.parameters)));
    const page = Number(query?.page) || 1;
    const size = Number(query?.size) || CATALOGUE_PAGE;
    // How the list under the recommendations is ordered; the recommendations themselves always come first.
    const ORDERS = {
        // Best fit: fully on the graphics card, then the processor alone, then with help from system memory, then too
        // large; the most downloaded first within each.
        fit: (a, b) => (FIT_RANK[a.fit?.verdict] ?? 9) - (FIT_RANK[b.fit?.verdict] ?? 9) || (b.pulls || 0) - (a.pulls || 0),
        largest: (a, b) => (b.sizeMb || 0) - (a.sizeMb || 0),
        smallest: (a, b) => (a.sizeMb || 0) - (b.sizeMb || 0),
        popular: (a, b) => (b.pulls || 0) - (a.pulls || 0),
        name: (a, b) => String(a.tag).localeCompare(String(b.tag))
    };
    // A computer's list is in best-fit order unless another is chosen; the public list leads with its picks instead.
    const chosenOrder = ORDERS[query?.sort || (downloadable ? 'fit' : '')] || null;
    const popular = new Set([...models].sort((a, b) => b.pulls - a.pulls).slice(0, POPULAR_MODELS).map((model) => model.name));
    const sized = models.filter((model) => sizes.every((size) => model.sizes.some((own) => own.toLowerCase() === size)));
    const scores = new Map();
    const score = (loose) => sized.filter((model) => {
        const gained = terms.length > 0 ? searchScore(model, terms, loose) : 1;
        if (gained > 0) scores.set(model.name, gained);
        return gained > 0;
    });
    let matching = score(false);
    // Nothing by that spelling: the closest names are shown instead, and the page says so.
    const near = matching.length === 0 && terms.length > 0;
    if (near) matching = score(true);
    const scoreOf = (entry) => scores.get(entry.tag.split(':')[0]) || 0;
    await loadLibrarySizes(matching.filter((model) => popular.has(model.name)).map((model) => model.name));
    const hub = downloadable
        ? await hubCatalogue(words.join(' '), limit).catch((error) => {
            logger.warn('[Hugging Face] The list could not be read', { reason: error.message });
            return { entries: [], more: false, down: true };
        })
        : { entries: [], more: false };
    const hubShown = hub.entries
        .filter((entry) => sizes.length === 0 || sizes.some((size) => size === `${Math.round(entry.parameters)}b` || new RegExp(`(^|[-_.])${size.replace('.', '\\.')}($|[-_.])`, 'i').test(entry.name)))
        .filter((entry) => !purpose || entry.goodFor.includes(purpose))
        .filter((entry) => can.every((ability) => entry.capabilities.includes(ability)));

    const order = () => {
        const entries = mergeSources(libraryEntries(matching)
            .filter((entry) => !downloadable || !entry.cloudOnly)
            .filter((entry) => sizes.length === 0 || entry.cloudOnly || sizes.includes(entry.tag.split(':')[1]?.toLowerCase()))
            .filter((entry) => !purpose || entry.goodFor.includes(purpose))
            .filter((entry) => can.every((ability) => entry.capabilities.includes(ability))), hubShown);
        const isPopular = (entry) => !entry.cloudOnly && popular.has(entry.tag.split(':')[0]);
        const all = hardware
            ? [...rankCatalogue(entries.filter(isPopular), hardware), ...entries.filter((entry) => !isPopular(entry)).map((entry) => ({ ...entry, fit: entry.cloudOnly ? CLOUD_FIT : fitModel(entry, hardware), pick: null }))]
            : entries.map((entry) => ({ ...entry, fit: null, pick: null }));
        if (!picks) all.forEach((entry) => { entry.pick = null; delete entry.pickLabel; delete entry.pickWhy; });
        return all.filter((entry) => (!fitting || entry.fit.fits) && inRange(entry)).sort((a, b) => (PICK_ORDER[a.pick] ?? 9) - (PICK_ORDER[b.pick] ?? 9)
            || (chosenOrder ? chosenOrder(a, b) || a.parameters - b.parameters : 0)
            || (terms.length > 0 ? scoreOf(b) - scoreOf(a) : 0)
            || Number(a.cloudOnly) - Number(b.cloudOnly)
            || Number(b.fit?.fits ?? true) - Number(a.fit?.fits ?? true)
            || b.pulls - a.pulls
            || a.parameters - b.parameters);
    };
    const everything = query?.all === true || query?.all === 'true';
    // The public home page shows a taste of the list: models that run fully here, some that need help from system memory, and a few that are too large.
    const sampled = Boolean(hardware) && (query?.sample === true || query?.sample === 'true');
    const dice = Math.random();
    const sample = (all) => {
        const local = all.filter((entry) => !entry.cloudOnly);
        const large = local.filter((entry) => entry.fit.verdict === 'too_large');
        const start = Math.floor(dice * large.length);
        const step = Math.max(1, Math.floor(large.length / SAMPLE.large));
        const picked = [...new Set(Array.from({ length: Math.min(SAMPLE.large, large.length) }, (_, index) => large[(start + index * step) % large.length]))];
        return [
            ...local.filter((entry) => entry.fit.verdict === 'gpu' || entry.fit.verdict === 'cpu').slice(0, SAMPLE.full),
            ...local.filter((entry) => entry.fit.verdict === 'mixed').slice(0, SAMPLE.mixed),
            ...picked
        ];
    };
    // The recommended models lead the first page and are not counted in the number shown per page.
    const unpicked = (all) => all.filter((entry) => !entry.pick).slice(0, limit);
    const shown = (all) => (sampled ? sample(all) : everything ? all
        : [...(page === 1 ? all.filter((entry) => entry.pick) : []), ...unpicked(all).slice((page - 1) * size, page * size)]);

    // The page about to be shown gets its exact sizes, then the order is worked out again with them.
    await loadLibrarySizes(shown(order()).filter((entry) => entry.source !== 'huggingface').map((entry) => entry.tag.split(':')[0]));
    const all = order();
    const entries = shown(all);
    const online = await ollamaOnlineNames();
    entries.forEach((entry) => { entry.online = runsOnline(entry, online); });
    entries.forEach((entry) => knownModels.set(entry.tag, entry));
    loadLibrarySizes(models.map((model) => model.name)).catch(() => {});

    return {
        all,
        entries,
        query: words.join(' '),
        near: near && matching.length > 0,
        page,
        size,
        paged: unpicked(all).length,
        more: !everything && !sampled && page * size < unpicked(all).length,
        ...(downloadable ? { limit, further: all.filter((entry) => !entry.pick).length > limit || hub.more, hubDown: Boolean(hub.down) } : {}),
        local: all.filter((entry) => !entry.cloudOnly),
        total: all.length,
        library: models.length,
        fitting: hardware ? all.filter((entry) => entry.fit.fits).length : null
    };
};

const canManage = (req) => hasRight(req.user.roles, RIGHTS.MANAGE_MODELS);

// Once a change has been answered successfully, the person's other open apps are told, so their pages bring themselves
// up to date. The first part of the path, when it is an id, says which chat or computer changed.
export const announceChanges = (type, quiet = []) => (req, res, next) => {
    // The path is read now: by the time the answer has gone out it no longer starts where this part of the router does.
    const path = req.path;
    res.on('finish', () => {
        if (req.method === 'GET' || res.statusCode >= 300 || !req.user?.id || quiet.includes(path)) return;
        const id = path.match(/^\/([0-9a-f]{24})(?:\/|$)/)?.[1] || null;
        const removed = req.method === 'DELETE' && /^\/[0-9a-f]{24}\/?$/.test(path);
        getNotificationService().sendToUser(String(req.user.id), { type, data: { id, removed } });
    });
    next();
};

const RESUME_WINDOW_MS = 30 * 60 * 1000;

const sendOllamaError = (res, error) => {
    if (!(error instanceof OllamaError)) throw error;
    if (error.code === 'FILES_DOWN') logger.warn('[Files] FilesystemOne could not be reached', { detail: String(error.detail || '').slice(0, 200), host: (() => { try { return new URL(process.env.FILESYSTEM_ONE_URL).host; } catch { return 'not set'; } })() });
    const body = { success: false, ...error.toJSON() };
    if (error.neededMb) {
        body.neededMb = error.neededMb;
        body.freeMb = error.freeMb;
        body.message = `This model needs about ${Math.ceil(error.neededMb / 1024)} GB and this device has ${Math.floor(error.freeMb / 1024)} GB free.`;
    }
    if (error.loaded) Object.assign(body, { loaded: error.loaded, fitsEmpty: error.fitsEmpty !== false });
    return res.status(error.status).json(body);
};

const getSettings = async () => {
    const existing = await Setting.findOne({ service: SERVICE });
    if (existing) return existing;
    try {
        return await Setting.create({});
    } catch (error) {
        if (error?.code === 11000) return Setting.findOne({ service: SERVICE });
        throw error;
    }
};

const resolveOllamaHost = async () => {
    const settings = await getSettings();
    return settings.ollamaBaseUrl || process.env.OLLAMA_BASE_URL;
};

// Which device a request works on: the server's own computer, one of the person's linked computers, or none.
const deviceScope = new AsyncLocalStorage();
const LOCAL_TARGET = { kind: 'local', id: null };
const NO_TARGET = { kind: 'none', id: null };
const DEVICE_HOST = 'http://device.mollama';
// A Mollama server is never one of a person's computers, in development, staging or production: models run only on
// computers linked through the desktop app. Only the test suite can switch this on, to stand in for a computer with
// Ollama; no setting turns it on for a running server.
const localEnabled = () => process.env.NODE_ENV === 'test' && process.env.LOCAL_DEVICE === 'true';
const currentTarget = () => deviceScope.getStore() || (localEnabled() ? LOCAL_TARGET : NO_TARGET);
// Paused computers stay connected but are given no work. The set follows the saved flag each time a computer is looked up.
const pausedDevices = new Set();
const targetOf = (device) => {
    if (device.kind === 'pool') return { kind: 'pool', id: String(device.id) };
    if (device.kind !== 'companion') return LOCAL_TARGET;
    if (device.paused) pausedDevices.add(String(device.id));
    else pausedDevices.delete(String(device.id));
    return { kind: 'companion', id: String(device.id) };
};
const targetPaused = () => {
    const target = currentTarget();
    return target.kind === 'companion' && pausedDevices.has(target.id);
};

// Why the computer a request works on cannot take it: a pool that is not ready, a paused computer, or Ollama not answering.
const downCode = () => (currentTarget().kind === 'pool' ? 'POOL_NOT_READY' : targetPaused() ? 'DEVICE_PAUSED' : 'OLLAMA_DOWN');

const currentLane = () => {
    const target = currentTarget();
    return target.kind === 'companion' ? target.id : ['cloud', 'pool'].includes(target.kind) ? `${target.kind}:${target.id}` : target.kind;
};

// Cloud: open models Mollama runs online with its own key (Hyperstack AI Studio, never named to people) and charges
// from the person's credit at its price plus CLOUD_RULES.markup. Owners and admins only for now (USE_CLOUD_MODELS),
// on under the same money rules as rentals. Every request is metered by the client itself, so a reply, its tool steps
// and the chat's memory are all charged, and a request is refused once the credit left is below `least`.
export const CLOUD_RULES = { markup: 0.30, least: 25, listMs: 10 * 60 * 1000 };
export const cloudOn = () => billingOn() && Boolean(process.env.HYPERSTACK_API_KEY)
    && (moneyIsReal() || !hasRight([ROLES.USER], RIGHTS.USE_CLOUD_MODELS) || process.env.ADMIN_ONLY === 'true' || process.env.NODE_ENV === 'test');
let cloudList = { at: 0, models: [] };
export const forgetCloudList = () => { cloudList = { at: 0, models: [] }; };
const cloudModels = async () => {
    if (Date.now() - cloudList.at < CLOUD_RULES.listMs && cloudList.models.length) return cloudList.models;
    const { models } = await createCloudClient(CLOUD_SERVICE, process.env.HYPERSTACK_API_KEY).list();
    cloudList = { at: Date.now(), models: models.slice(0, 500).map((model) => ({ name: model.name, title: model.cloud?.title || null, contextLength: model.cloud?.contextLength || null, vision: Boolean(model.cloud?.vision), tools: model.cloud?.tools !== false, costIn: model.cloud?.costIn ?? null, costOut: model.cloud?.costOut ?? null })) };
    return cloudList.models;
};
// The price a person pays per million tokens, in dollars.
const cloudPrice = (cost) => (Number.isFinite(cost) ? Math.ceil(cost * (1 + CLOUD_RULES.markup) * 1000) / 1000 : null);
// The person's Cloud entry among their online services, made or refreshed when they may use it and taken away when not.
const syncCloud = async (req) => {
    const owner = req.user.id;
    if (!cloudOn() || !hasRight(req.user.roles, RIGHTS.USE_CLOUD_MODELS)) {
        await Provider.deleteOne({ service: SERVICE, owner, kind: CLOUD_SERVICE.id });
        return null;
    }
    let models = null;
    let health = 'healthy';
    try {
        models = await cloudModels();
        if (!models.length) health = 'empty';
    } catch (error) {
        health = PROVIDER_FAULTS[mapOllamaError(error).code] || 'unreachable';
        logger.warn('[Cloud] The model list could not be read', { reason: error.message });
    }
    return Provider.findOneAndUpdate(
        { service: SERVICE, owner, kind: CLOUD_SERVICE.id },
        { $set: { name: CLOUD_SERVICE.name, health, checkedAt: new Date(), ...(models ? { models } : {}) }, $setOnInsert: { owner, kind: CLOUD_SERVICE.id } },
        { upsert: true, new: true }
    );
};
// Charges what was used. The ledger takes whole cents, so what is under a cent waits in the record's `owed` (a person's
// Cloud entry, or their file search) until it adds up to one; a file search also counts what it charged in `spent`.
const spendOwed = async (Model, query, owner, cents, about) => {
    if (!(cents > 0)) return;
    const updated = await Model.findOneAndUpdate(query, { $inc: { owed: cents } }, { new: true });
    const whole = Math.floor(updated?.owed || 0);
    if (whole < 1) return;
    let taken = whole;
    try {
        await charge(owner, whole, { about });
    } catch (error) {
        if (!(error instanceof BillingError) || error.code !== 'NOT_ENOUGH_CREDIT') throw error;
        taken = Math.max(0, Math.floor(error.extra?.balance ?? (await balanceOf(owner)).balance));
        if (taken > 0) await charge(owner, taken, { about });
    }
    if (taken > 0) await Model.updateOne(query, { $inc: { owed: -taken, ...(Model === FileSearch ? { spent: taken } : {}) } });
};
const cloudSpend = async (provider, model, sent, wrote) => {
    const facts = provider.models.find((one) => one.name === model) || {};
    const cents = ((sent * (cloudPrice(facts.costIn) || 0)) + (wrote * (cloudPrice(facts.costOut) || 0))) / 1e6 * 100;
    await spendOwed(Provider, { _id: provider._id }, provider.owner, cents, `Cloud: ${facts.title || model}`);
};
// A Cloud client that refuses a request while the credit left is too low and charges each one when it ends. A reply
// stopped before the service counted it is charged from what was sent and written.
const meteredCloud = (client, provider) => ({
    ...client,
    chat: async (request, signal) => {
        const { balance } = await balanceOf(provider.owner);
        if (balance - Math.ceil(provider.owed || 0) < CLOUD_RULES.least) throw new OllamaError('CLOUD_NO_CREDIT');
        const guessSent = () => Math.ceil(JSON.stringify(request.messages || []).length / 4);
        const answer = await client.chat(request, signal);
        if (!request.stream) {
            await cloudSpend(provider, request.model, answer.prompt_eval_count || guessSent(), answer.eval_count || 0).catch((error) => logger.error('[Cloud] A request could not be charged', { reason: error.message }));
            return answer;
        }
        async function* counted() {
            let sent = 0;
            let wrote = 0;
            let written = 0;
            try {
                for await (const part of answer) {
                    written += (part.message?.content?.length || 0) + (part.message?.thinking?.length || 0) + (part.message?.tool_draft?.length || 0);
                    if (part.done) {
                        sent = part.prompt_eval_count || 0;
                        wrote = part.eval_count || 0;
                    }
                    yield part;
                }
            } finally {
                await cloudSpend(provider, request.model, sent || guessSent(), wrote || Math.ceil(written / 4)).catch((error) => logger.error('[Cloud] A request could not be charged', { reason: error.message }));
            }
        }
        const parts = counted();
        parts.abort = answer.abort;
        return parts;
    }
});
// The Cloud model closest to one of Ollama's cloud models, by the family name both carry (kimi-k2.5 and
// moonshotai/Kimi-K2.5), for the chats that used Ollama's cloud models before Cloud took their place.
export const cloudMatch = (name, models) => {
    const squash = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
    const family = squash(String(name).split(':')[0].replace(/-cloud$/i, ''));
    if (family.length < 3) return null;
    let best = null;
    let score = 0;
    for (const model of models) {
        const own = squash(String(model.name).split('/').pop());
        let same = 0;
        while (same < Math.min(own.length, family.length) && own[same] === family[same]) same += 1;
        if (same >= Math.min(4, family.length) && same > score) {
            best = model;
            score = same;
        }
    }
    return best;
};

const getOllama = async () => {
    const target = currentTarget();
    if (target.kind === 'cloud') {
        const provider = await Provider.findOne({ _id: target.id, service: SERVICE }).select('+sealed');
        if (provider?.kind === CLOUD_SERVICE.id) {
            const allowed = cloudOn() && !provider.off && await User.exists({ _id: provider.owner, roles: { $in: Object.keys(RIGHT_ASSIGNMENT).filter((role) => hasRight([role], RIGHTS.USE_CLOUD_MODELS)) } });
            const client = createCloudClient(CLOUD_SERVICE, process.env.HYPERSTACK_API_KEY || 'none', provider.models);
            // Off or not allowed: the models can still be named, but nothing is asked of the service.
            if (!allowed) return { ...client, chat: async () => { throw new OllamaError('CLOUD_OFF'); } };
            return meteredCloud(client, provider);
        }
        const entry = CLOUD_PROVIDERS.find((one) => one.id === provider?.kind);
        const key = provider ? unseal(provider.sealed)?.key : null;
        if (!entry || !key) return createOllamaClient(DEVICE_HOST, () => Promise.reject(new OllamaError('KEY_REFUSED')));
        return createCloudClient(entry, key, provider.models);
    }
    if (target.kind === 'pool') return poolClient(target.id);
    if (target.kind === 'companion' && pausedDevices.has(target.id)) return createOllamaClient(DEVICE_HOST, () => Promise.reject(new OllamaError('DEVICE_PAUSED')));
    if (target.kind === 'companion') return createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(target.id));
    if (target.kind === 'none') return createOllamaClient(DEVICE_HOST, () => Promise.reject(new OllamaError('NO_DEVICE')));
    return createOllamaClient(await resolveOllamaHost());
};

// What a computer has free right now, less what it keeps back. The models listed are ones Ollama would unload.
const freeOf = async (deviceId, hardware, unloading = []) => {
    const said = await deviceGateway.ask(deviceId, 'memory').catch(() => null);
    const inGpu = unloading.reduce((sum, entry) => sum + (entry.size_vram || 0), 0) / MB;
    const whole = unloading.reduce((sum, entry) => sum + (entry.size || 0), 0) / MB;
    return freeHardware(hardware, {
        freeMb: Number(said?.freeMb) > 0 ? Number(said.freeMb) + (hardware.gpuShared ? whole : Math.max(0, whole - inGpu)) : null,
        gpuFreeMb: Number.isFinite(said?.gpuFreeMb) ? said.gpuFreeMb + inGpu : null
    });
};
// The pooled model a computer runs or lends memory to, if any, and whether a reply is using it.
const pooledOn = async (device) => {
    if (device?.kind !== 'companion' || !['main', 'lend'].includes(device.poolRole)) return null;
    const main = device.poolRole === 'main' ? device : (await ownDevices(device.registeredBy)).find((one) => one.poolRole === 'main' && deviceGateway.isOnline(one.id));
    const state = main && poolStateOf(main.id);
    const model = state?.running || state?.starting;
    if (!model) return null;
    const pool = await poolRecord(device.registeredBy);
    return { model, main: String(main.id), idle: !poolStarts.has(main.id) && !queue.busyIn(`pool:${pool.id}`) };
};
// A computer holds a pooled model or Ollama's, not both: each makes room for the other while no reply uses it.
const waitUntil = async (check, ms = 5000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
        if (await check()) return true;
    }
    return false;
};
const endPooled = async (pooled) => {
    deviceGateway.order(pooled.main, { type: 'pool', action: 'stop' });
    await waitUntil(() => !poolStateOf(pooled.main)?.running);
    await new Promise((resolve) => setTimeout(resolve, 1500));
};
const endLoaded = async (lane, ollama = createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(lane))) => {
    if (queue.busyIn(lane)) return false;
    const loaded = (await ollama.running().catch(() => ({ models: [] }))).models;
    if (loaded.length === 0) return true;
    await Promise.all(loaded.map((entry) => ollama.unload(entry.name).catch(() => {})));
    return waitUntil(() => ollama.running().then(({ models }) => models.length === 0, () => true));
};

// What loading a model would take from the computer it runs on. A model past the computer's memory makes the whole
// computer swap to disk and freeze, so it is never loaded ahead, and a message to it is only sent on the person's word.
// Null when the model is not loaded on a computer of theirs, or the computer's memory is not known. For a message
// ('sending'), an idle pooled model on the computer makes way first.
const loadCost = async (ollama, model, { sending = false, anyway = false } = {}) => {
    const target = currentTarget();
    if (!['companion', 'local', 'pool'].includes(target.kind)) return null;
    const [{ models: running }, { models: installed }] = await Promise.all([ollama.running(), ollama.list()]);
    if (running.some((entry) => entry.name === model)) return { loaded: true };
    const sizeMb = (installed.find((entry) => entry.name === model)?.size || 0) / MB;
    if (!sizeMb) return null;
    const entry = { sizeMb, parameters: 0 };

    if (target.kind === 'pool') {
        const parts = await poolTarget(target.id);
        // Replacing another pooled model, or one too large for the pool altogether, is for startPool to judge.
        if (!parts || running.length > 0) return null;
        const computers = parts.computers.map((one, at) => ({ ...one.hardware, runs: at === 0 }));
        if (!fitPool(entry, computers)?.fits) return null;
        const fit = fitPool(entry, (await poolNow(parts)).computers);
        return { loaded: false, ahead: false, tight: !fit.fits, neededMb: fit.memoryNeededMb, hasMb: fit.memoryMb, measured: true, fitsEmpty: true, name: parts.name };
    }

    const device = await getCurrentDevice();
    const whole = effectiveHardware(device);
    if (!whole.memoryMb) return null;
    let pooled = await pooledOn(device);
    if (sending && pooled?.idle && (anyway || fitModel(entry, whole).fits)) {
        await endPooled(pooled);
        pooled = null;
    }
    let hardware = target.kind === 'companion' ? await freeOf(target.id, whole, sending ? running : []) : whole;
    const measured = hardware !== whole;
    // Without a measure, a pooled model in use has the graphics memory.
    if (!measured && pooled) hardware = { ...whole, memoryMb: whole.memoryMb - (whole.gpuShared ? whole.gpuMemoryMb : 0), gpuMemoryMb: 0, gpuShared: false };
    const fit = fitModel(entry, hardware);
    const usableGpu = (mb) => Math.max(0, mb - GPU_HEADROOM_MB);
    const inGpu = running.reduce((sum, one) => sum + (one.size_vram || 0), 0) / MB;
    const light = (one) => one.verdict === 'gpu' || (one.verdict === 'cpu' && one.memoryNeededMb * 2 <= whole.memoryMb);
    const ahead = !pooled && light(fit) && (running.length === 0 || (fit.verdict === 'gpu' && inGpu + fit.memoryNeededMb <= usableGpu(whole.gpuMemoryMb)));
    // It would fit in place of what is loaded, which no reply may be using (endLoaded leaves one that is).
    const inPlace = !ahead && !pooled && running.length > 0 && light(fitModel(entry, target.kind === 'companion' ? await freeOf(target.id, whole, running) : whole));
    const hasMb = usableGpu(hardware.gpuMemoryMb) + Math.max(0, hardware.memoryMb - (hardware.gpuShared ? hardware.gpuMemoryMb : 0) - RAM_RESERVE_MB);
    return { loaded: false, ahead, inPlace, tight: !fit.fits, neededMb: fit.memoryNeededMb, hasMb, measured, fitsEmpty: fitModel(entry, whole).fits, pooled: pooled?.model || null, name: device ? shownName(device) : 'This computer' };
};
const memoryRefusal = (model, cost) => {
    const gb = (mb) => Math.round(mb / 1024);
    return new OllamaError('NOT_ENOUGH_MEMORY', `${model} needs about ${gb(cost.neededMb)} GB and ${cost.name} has about ${gb(cost.hasMb)} GB ${cost.measured ? 'free' : 'for models'}${cost.pooled ? `, with ${cost.pooled} running in your pool` : ''}. ${cost.fitsEmpty ? '' : 'It is larger than this computer can hold, even with nothing else in memory. '}Loading it could freeze the whole computer.`);
};

// When a model last did something for Mollama, so an idle one can say for how long.
const modelUse = new Map();
const useKey = (target, model) => `${target} ${model}`;
// Models being loaded ahead of a message, by the same key.
const loadingAhead = new Map();

// What one computer holds in memory right now: each model, what it takes, what it is doing and for how long it has not.
// What one model is doing: the reply it is writing, or when it was last used, and how its context is used.
const doing = async (where, model, fallback = null) => {
    const [chatId] = repliesOn(where, model);
    const live = chatId ? liveReplies.get(chatId) : null;
    const chat = chatId ? await Chat.findOne({ _id: chatId, service: SERVICE }).select('title') : null;
    const used = modelUse.get(useKey(where, model)) || fallback;
    const progress = live ? replyProgress(live) : null;
    return {
        state: live ? (progress.phase === 'waiting' ? 'waiting' : 'answering') : 'idle',
        chat: chat ? { id: chat.id, title: chat.title } : null,
        progress,
        use: live?.context ? { now: true, chat: null, ...presentContext(live.context) } : lastContext.has(useKey(where, model)) ? { now: false, chat: lastContext.get(useKey(where, model)).chat, ...lastContext.get(useKey(where, model)).context } : null,
        replies: repliesOn(where, model).length,
        usedAt: live ? null : used,
        idleMs: live || !used ? null : Math.max(0, Date.now() - used)
    };
};
// The online models answering now or used lately. They take no memory on a computer, and no service says what they
// take on its own.
const ONLINE_LATELY_MS = 15 * 60 * 1000;
const onlineInUse = async (userId) => {
    const providers = await Provider.find({ service: SERVICE, owner: userId }).sort({ name: 1 });
    const services = await Promise.all(providers.map(async (provider) => {
        const target = String(provider.id);
        const lately = [...modelUse].filter(([key, at]) => key.startsWith(`${target} `) && Date.now() - at < ONLINE_LATELY_MS).map(([key]) => key.slice(target.length + 1));
        const names = new Set([...[...liveReplies.values()].filter((live) => String(live.target) === target && live.model).map((live) => live.model), ...lately]);
        const models = await Promise.all([...names].map(async (name) => {
            const known = provider.models.find((one) => one.name === name);
            return { name, displayName: known?.title || name, source: 'online', sizeMb: null, gpuMb: null, ramMb: null, context: known?.contextLength || null, endsAt: null, helpers: [], ...await doing(target, name) };
        }));
        return { id: target, name: provider.name, models };
    }));
    return services.filter((one) => one.models.length > 0);
};
const memoryOf = async (device, names = new Map()) => {
    const local = device.kind === 'local';
    const id = String(device.id);
    const target = local ? null : id;
    const online = isOnline(device);
    const hardware = effectiveHardware(device);
    const role = local ? 'off' : device.poolRole || 'off';
    const about = {
        id, name: shownName(device), kind: device.kind, online, paused: Boolean(device.paused), role, gpuName: hardware.gpuName, gpuShared: hardware.gpuShared,
        memory: { totalMb: hardware.memoryMb, freeMb: null, gpuTotalMb: hardware.gpuMemoryMb || 0, gpuFreeMb: null }, models: [], answered: false, lending: null
    };
    if (!online || about.paused) return about;

    const client = local ? createOllamaClient(await resolveOllamaHost()) : createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(id));
    const quick = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, 8000, null).unref?.())]).catch(() => null);
    const [running, said, settings] = await Promise.all([quick(client.running()), local ? null : quick(deviceGateway.ask(id, 'memory')), getSettings()]);
    about.answered = Boolean(running);
    about.memory.freeMb = Number(said?.freeMb) > 0 ? said.freeMb : null;
    about.memory.gpuFreeMb = Number.isFinite(said?.gpuFreeMb) ? said.gpuFreeMb : null;

    const now = Date.now();
    const keepMs = settings.keepAliveMinutes * 60 * 1000;
    const label = (name) => names.get(name) || knownModels.get(name)?.name || friendlyName(name);
    for (const entry of running?.models || []) {
        const ends = entry.expires_at ? new Date(entry.expires_at).getTime() : null;
        // Ollama keeps a model for the set time after its last use, so its end says when that was.
        const last = ends && ends - keepMs <= now && ends > now ? ends - keepMs : null;
        const busy = await doing(target, entry.name, last);
        const gpuMb = Math.round((entry.size_vram || 0) / MB);
        const sizeMb = Math.round((entry.size || 0) / MB);
        about.models.push({ name: entry.name, displayName: label(entry.name), source: 'ollama', sizeMb, gpuMb, ramMb: Math.max(0, sizeMb - gpuMb), context: entry.context_length || null, endsAt: busy.state === 'idle' ? ends : null, helpers: [], ...busy });
    }
    // A model on its way in: a reply is waiting for it, or it is being loaded ahead of one.
    const coming = new Set([...liveReplies.values()].filter((live) => String(live.target) === String(target) && live.model && !about.models.some((one) => one.name === live.model)).map((live) => live.model));
    for (const key of loadingAhead.keys()) if (key.startsWith(`${target} `)) coming.add(key.slice(`${target} `.length));
    for (const name of coming) {
        if (about.models.some((one) => one.name === name)) continue;
        about.models.push({ name, displayName: label(name), source: 'ollama', sizeMb: null, gpuMb: null, ramMb: null, context: null, endsAt: null, helpers: [], ...await doing(target, name), state: 'loading', usedAt: null, idleMs: null });
    }

    if (role !== 'off') {
        const main = role === 'main' ? device : (await ownDevices(device.registeredBy)).find((one) => one.poolRole === 'main' && isOnline(one));
        const state = main ? poolStateOf(main.id) : null;
        const model = state?.running || state?.starting || null;
        if (model && role === 'lend') about.lending = { model, displayName: label(model), main: shownName(main) };
        if (model && role === 'main') {
            const pool = await poolRecord(device.registeredBy);
            const busy = await doing(pool.id, model);
            const helpers = (await ownDevices(device.registeredBy)).filter((one) => one.poolRole === 'lend' && isOnline(one)).map(shownName);
            const starting = !state.running || poolStarts.has(main.id);
            const size = ((await quick(client.list()))?.models || []).find((one) => one.name === model)?.size || 0;
            about.models.push({
                name: model, displayName: label(model), source: 'pool', sizeMb: size ? Math.round(size / MB) : null, gpuMb: null, ramMb: null, context: poolRoomOf(device.id, model), helpers,
                ...busy, state: starting ? 'loading' : busy.state, endsAt: !starting && busy.usedAt ? busy.usedAt + POOL_IDLE_MS : null
            });
        }
    }
    return about;
};
// The models on the computers a refused message would have used, so the person can make room for it.
const inTheWay = async (asked) => {
    const target = currentTarget();
    const device = target.kind === 'pool' ? null : await getCurrentDevice();
    const parts = target.kind === 'pool' ? await poolTarget(target.id) : null;
    const devices = parts ? await Device.find({ _id: { $in: [parts.main, ...parts.lenders].map((one) => one.id) } }) : [device].filter(Boolean);
    const pooled = device ? await pooledOn(device) : null;
    if (pooled && pooled.main !== String(device.id)) devices.push(await Device.findById(pooled.main));
    const held = await Promise.all(devices.map((one) => memoryOf(one)));
    return held.flatMap((one) => one.models.filter((model) => !(model.name === asked && model.state === 'loading')).map((model) => ({ ...model, device: one.id, deviceName: one.name })));
};

export const listMemory = asyncHandler(async (req, res) => {
    const local = localEnabled() ? await getLocalDevice() : null;
    const devices = [...(local ? [local] : []), ...await ownDevices(req.user.id)];
    const { keepAliveMinutes } = await getSettings();
    const [computers, online] = await Promise.all([Promise.all(devices.map((device) => memoryOf(device))), onlineInUse(req.user.id)]);
    res.status(200).json({ success: true, at: Date.now(), keepAliveMinutes, poolIdleMinutes: POOL_IDLE_MS / 60000, computers, online });
});

// Takes one model out of a computer's memory. One that is answering is left alone unless its reply is to be stopped.
export const freeMemory = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    const { model, pooled = false, stop = false } = req.body;
    const local = device.kind === 'local';
    const id = String(device.id);
    if (!isOnline(device)) return sendOllamaError(res, new OllamaError('DEVICE_OFFLINE'));
    try {
        const where = pooled ? (await poolRecord(device.registeredBy)).id : local ? null : id;
        const replies = repliesOn(where, model);
        const working = replies.length > 0 || (pooled ? queue.busyIn(`pool:${where}`) : false);
        if (working && !stop) throw new OllamaError('MODEL_IN_USE');
        if (replies.length > 0) await endReplies(replies, { wait: 5000 });
        let removed;
        if (pooled) {
            deviceGateway.order(id, { type: 'pool', action: 'stop' });
            removed = await waitUntil(() => !poolStateOf(id)?.running, 8000);
        } else {
            const client = local ? createOllamaClient(await resolveOllamaHost()) : createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(id));
            await client.unload(model);
            removed = await waitUntil(async () => !(await client.running()).models.some((one) => one.name === model), 8000);
        }
        if (removed) modelUse.delete(useKey(where, model));
        if (removed) lastContext.delete(useKey(where, model));
        logger.info('[Memory] Model removed', { deviceId: id, model, pooled, removed, userId: req.user.id });
        getNotificationService().sendToUser(String(req.user.id), { type: 'models:changed', data: { id: null, removed: false } });
        res.status(200).json({ success: true, removed, computer: await memoryOf(device) });
    } catch (error) {
        sendOllamaError(res, mapOllamaError(error));
    }
});

const diskNow = async () => {
    const target = currentTarget();
    if (target.kind === 'local') return readDisk();
    const unknown = { diskFreeMb: null, diskTotalMb: null };
    if (target.kind === 'none') return unknown;
    return deviceGateway.ask(target.id, 'disk').then((disk) => ({ ...unknown, ...disk }), () => unknown);
};

const SAVE_EVERY_MS = 2000;
const EMIT_EVERY_MS = 400;
const OPEN_STATES = ['queued', 'downloading', 'paused'];
const FINAL_STATES = ['completed', 'failed', 'cancelled'];

const within = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('database did not answer in time')), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

export const health = {
    databaseReady: () => mongoose.connection.readyState === 1
};

export const requireDatabase = (req, res, next) => {
    if (health.databaseReady()) return next();
    res.status(503).json({
        success: false,
        code: 'DATABASE_DOWN',
        message: 'Mollama cannot reach its database.',
        action: 'Check the internet connection. A download that is running carries on by itself.'
    });
};

class DownloadManager extends EventEmitter {
    constructor() {
        super();
        this.setMaxListeners(100);
        this.diskProbe = diskNow;
        this.active = null;
        this.live = new Map();
        this.stallWarnMs = 20000;
        this.stallFailMs = 180000;
        this.retryMs = 5000;
        this.saveWaitMs = 3000;
    }

    setDiskProbe(probe) {
        this.diskProbe = probe || diskNow;
    }

    async freeMb() {
        try {
            return (await this.diskProbe()).diskFreeMb;
        } catch {
            return null;
        }
    }

    present(doc) {
        const live = this.live.get(doc.id) || {};
        const status = live.status ?? doc.status;
        const errorCode = live.errorCode !== undefined ? live.errorCode : doc.errorCode;
        const completedBytes = live.completedBytes ?? doc.completedBytes;
        const totalBytes = live.totalBytes ?? doc.totalBytes;
        const speedBps = status === 'downloading' ? live.speedBps || 0 : 0;

        return {
            id: doc.id,
            model: doc.model,
            status,
            stalled: status === 'downloading' && Boolean(live.stalled),
            completedBytes,
            totalBytes,
            percent: totalBytes > 0 ? Math.min(100, Math.floor((completedBytes / totalBytes) * 100)) : 0,
            speedBps,
            etaSeconds: speedBps > 0 && totalBytes > completedBytes ? Math.ceil((totalBytes - completedBytes) / speedBps) : null,
            error: errorCode ? new OllamaError(errorCode).toJSON() : null,
            requestedBy: doc.requestedBy,
            device: doc.device ? String(doc.device) : null,
            createdAt: doc.createdAt,
            finishedAt: live.finishedAt !== undefined ? live.finishedAt : doc.finishedAt
        };
    }

    announce(doc) {
        this.emit('progress', this.present(doc));
    }

    async list() {
        const docs = await Download.find({ service: SERVICE, device: currentTarget().id }).sort({ createdAt: -1 }).limit(30);
        return docs.map((doc) => this.present(doc));
    }

    // A progress save is not waited for, so it can arrive after the save that ends the download. It must not undo that one.
    save(doc, fields, { final = false, attempt = 0 } = {}) {
        return within(Download.updateOne(final ? { _id: doc._id } : { _id: doc._id, status: { $nin: FINAL_STATES } }, fields), this.saveWaitMs)
            .then(() => {
                if (final) this.live.delete(doc.id);
            })
            .catch(() => {
                if (!final || attempt >= 240) return;
                setTimeout(() => this.save(doc, fields, { final, attempt: attempt + 1 }), this.retryMs).unref?.();
            });
    }

    async clearFailed(model, keepId) {
        try {
            const stale = await Download.find({ service: SERVICE, model, device: currentTarget().id, status: 'failed', _id: { $ne: keepId } });
            for (const doc of stale) {
                this.live.delete(doc.id);
                Object.assign(doc, { status: 'cancelled', finishedAt: new Date() });
                await doc.save();
                this.announce(doc);
            }
        } catch (error) {
            logger.warn('[Downloads] Old failed downloads could not be cleared', { model, message: error.message });
        }
    }

    async enqueue({ model, userId, sizeHintMb = null }) {
        if (sizeHintMb) {
            let freeMb = await this.freeMb();
            // Downloads still to come on the same computer will take their share of the disk too.
            if (freeMb !== null) {
                const waiting = await Download.find({ service: SERVICE, device: currentTarget().id, status: { $in: OPEN_STATES }, model: { $ne: model } });
                for (const job of waiting) {
                    const [family, tag = 'latest'] = job.model.split(':');
                    const totalMb = job.totalBytes ? job.totalBytes / MB : (await librarySizes(family).catch(() => new Map())).get(tag) || 0;
                    freeMb -= Math.max(0, totalMb - (job.completedBytes || 0) / MB);
                }
            }
            if (freeMb !== null && sizeHintMb > freeMb) {
                const error = new OllamaError('DISK_FULL');
                error.neededMb = sizeHintMb;
                error.freeMb = freeMb;
                throw error;
            }
        }

        const device = currentTarget().id;
        const open = await Download.find({ service: SERVICE, model, device, status: { $in: OPEN_STATES } });
        let doc = open.find((candidate) => !FINAL_STATES.includes(this.live.get(candidate.id)?.status)) || null;

        if (doc && this.active?.id !== doc.id && (this.live.get(doc.id)?.status ?? doc.status) === 'paused') {
            this.live.delete(doc.id);
            doc.status = 'queued';
            doc.errorCode = null;
            await doc.save();
        }
        if (!doc) {
            doc = await Download.findOne({ service: SERVICE, model, device, status: 'failed' }).sort({ createdAt: -1 });
            if (doc) {
                this.live.delete(doc.id);
                Object.assign(doc, { status: 'queued', errorCode: null, finishedAt: null, requestedBy: userId });
                await doc.save();
            }
        }
        if (!doc) doc = await Download.create({ model, requestedBy: userId, device });
        await this.clearFailed(model, doc.id);

        this.announce(doc);
        getNotificationService().broadcast('activity:changed');
        this.next();
        return this.present(doc);
    }

    async next() {
        if (this.active) return;
        let doc;
        try {
            doc = await Download.findOne({ service: SERVICE, status: 'queued' }).sort({ createdAt: 1 });
        } catch {
            setTimeout(() => this.next(), this.retryMs).unref?.();
            return;
        }
        if (!doc || this.active) return;
        this.active = { id: doc.id, stream: null, stopAs: null, stalledOut: false };
        const target = doc.device ? { kind: 'companion', id: String(doc.device) } : localEnabled() ? LOCAL_TARGET : NO_TARGET;
        deviceScope.run(target, () => this.run(doc)).catch((error) => {
            logger.error('[Downloads] Unexpected failure', { error: error.message });
            if (this.active?.id === doc.id) this.active = null;
            this.next();
        });
    }

    async run(doc) {
        const job = this.active;
        const layers = new Map();
        const state = {
            doc,
            status: 'downloading',
            errorCode: null,
            finishedAt: null,
            completedBytes: doc.completedBytes,
            totalBytes: doc.totalBytes,
            speedBps: 0,
            stalled: false
        };
        this.live.set(doc.id, state);

        let lastSave = 0;
        let lastEmit = 0;
        let lastBytes = state.completedBytes;
        let lastTick = Date.now();
        let lastAdvance = Date.now();
        let advanceMark = state.completedBytes;

        doc.status = 'downloading';
        doc.startedAt = doc.startedAt || new Date();
        doc.errorCode = null;
        await this.save(doc, { status: 'downloading', startedAt: doc.startedAt, errorCode: null });
        this.announce(doc);
        getNotificationService().broadcast('activity:changed');

        const watchdog = setInterval(() => {
            const waitingForBytes = state.totalBytes === 0 || state.completedBytes < state.totalBytes;
            const quietFor = Date.now() - lastAdvance;
            if (!waitingForBytes) return;
            if (quietFor >= this.stallFailMs) {
                job.stalledOut = true;
                job.stream?.abort?.();
            } else if (quietFor >= this.stallWarnMs && !state.stalled) {
                state.stalled = true;
                state.speedBps = 0;
                this.announce(doc);
            }
        }, Math.max(50, Math.min(2000, Math.floor(this.stallWarnMs / 4))));
        watchdog.unref?.();

        const freeAtStartMb = await this.freeMb();
        let hardware = null;
        // On the main computer of a pool, a model that fits the pool may be downloaded though it is too large alone.
        let poolHardware = null;
        try {
            const current = await getCurrentDevice();
            hardware = effectiveHardware(current);
            const pooled = current && doc.requestedBy ? await poolFor(doc.requestedBy, current.id) : null;
            if (pooled?.here) poolHardware = pooled.hardware;
        } catch {
            hardware = null;
        }
        let outcome = 'completed';
        let errorCode = null;

        try {
            const ollama = await getOllama();
            const stream = await ollama.pull(doc.model);
            job.stream = stream;
            if (job.stopAs || job.stalledOut) stream.abort?.();

            for await (const part of stream) {
                if (job.stopAs || job.stalledOut) break;
                if (part.error) throw mapOllamaError({ error: part.error });

                if (part.digest && part.total) {
                    layers.set(part.digest, { total: part.total, completed: part.completed || 0 });
                    let total = 0;
                    let completed = 0;
                    for (const layer of layers.values()) {
                        total += layer.total;
                        completed += layer.completed;
                    }
                    state.totalBytes = Math.max(state.totalBytes, total);
                    state.completedBytes = completed;

                    const sized = { sizeMb: state.totalBytes / MB, parameters: 0, moe: false };
                    if (hardware && !fitModel(sized, hardware).fits && !(poolHardware && fitPool(sized, poolHardware)?.fits)) {
                        throw new OllamaError('MODEL_TOO_LARGE');
                    }
                    if (freeAtStartMb !== null && (state.totalBytes - completed) / MB > freeAtStartMb) {
                        throw new OllamaError('DISK_FULL');
                    }
                }

                const now = Date.now();
                if (state.completedBytes !== advanceMark) {
                    advanceMark = state.completedBytes;
                    lastAdvance = now;
                    if (state.stalled) {
                        state.stalled = false;
                        this.announce(doc);
                    }
                }
                if (now - lastTick >= 1000) {
                    state.speedBps = Math.max(0, ((state.completedBytes - lastBytes) * 1000) / (now - lastTick));
                    lastBytes = state.completedBytes;
                    lastTick = now;
                }
                if (now - lastEmit >= EMIT_EVERY_MS) {
                    lastEmit = now;
                    this.announce(doc);
                }
                if (now - lastSave >= SAVE_EVERY_MS) {
                    lastSave = now;
                    this.save(doc, { completedBytes: state.completedBytes, totalBytes: state.totalBytes });
                }
            }
            if (job.stalledOut && !job.stopAs) throw new OllamaError('DOWNLOAD_INTERRUPTED');
            if (job.stopAs) outcome = job.stopAs;
        } catch (error) {
            if (job.stopAs) {
                outcome = job.stopAs;
            } else {
                outcome = 'failed';
                errorCode = job.stalledOut ? 'DOWNLOAD_INTERRUPTED' : mapOllamaError(error).code;
                if (errorCode === 'UNKNOWN') errorCode = 'DOWNLOAD_INTERRUPTED';
                if (errorCode === 'MODEL_MISSING') errorCode = 'MODEL_NOT_FOUND';
                logger.warn('[Downloads] Download failed', { model: doc.model, code: errorCode, stalled: job.stalledOut });
            }
        } finally {
            clearInterval(watchdog);
        }

        if (outcome === 'completed' && state.totalBytes > 0) state.completedBytes = state.totalBytes;

        const result = {
            status: outcome,
            completedBytes: state.completedBytes,
            totalBytes: state.totalBytes,
            errorCode,
            finishedAt: FINAL_STATES.includes(outcome) ? new Date() : null
        };
        Object.assign(doc, result);
        // The record is saved before the live state says finished, so no page reads "completed" ahead of the record.
        await this.save(doc, result, { final: true });
        Object.assign(state, { status: outcome, errorCode, finishedAt: result.finishedAt, stalled: false, speedBps: 0 });

        this.announce(doc);
        if (outcome === 'completed') await this.clearFailed(doc.model, doc.id);
        this.active = null;
        if (outcome === 'completed') {
            getNotificationService().broadcast('download:finished', { level: 'success', message: `${doc.model} has finished downloading.`, model: doc.model, id: doc.id }, [doc.requestedBy]);
        } else if (outcome === 'failed') {
            getNotificationService().notify(doc.requestedBy, 'download:failed', { level: 'error', message: `${doc.model} could not be downloaded. ${new OllamaError(errorCode).message}`, model: doc.model, id: doc.id });
        }
        getNotificationService().broadcast('activity:changed');
        this.emit('settled', this.present(doc));
        this.next();
    }

    async stop(id, action) {
        const outcome = action === 'pause' ? 'paused' : 'cancelled';

        if (this.active?.id === String(id)) {
            const state = this.live.get(String(id));
            const running = !state || state.status === 'downloading';
            if (running) {
                this.active.stopAs = outcome;
                this.active.stream?.abort?.();
            }
            await this.settled(String(id));
            if (running && state) return this.present(state.doc);
        }

        const doc = await Download.findOne({ _id: id, service: SERVICE });
        if (!doc) return null;
        const status = this.live.get(doc.id)?.status ?? doc.status;
        const dismissing = status === 'failed' && outcome === 'cancelled';
        if (!OPEN_STATES.includes(status) && !dismissing) return this.present(doc);
        this.live.delete(doc.id);

        doc.status = outcome;
        doc.finishedAt = outcome === 'cancelled' ? new Date() : null;
        await doc.save();
        this.announce(doc);
        getNotificationService().broadcast('activity:changed');
        return this.present(doc);
    }

    settled(id, timeoutMs = 10000) {
        return new Promise((resolve) => {
            if (this.active?.id !== id) return resolve();
            const done = () => {
                clearTimeout(timer);
                this.off('settled', onSettled);
                resolve();
            };
            const onSettled = (job) => {
                if (job.id === id) done();
            };
            const timer = setTimeout(done, timeoutMs);
            this.on('settled', onSettled);
        });
    }

    // A download that failed because its computer dropped off the connection is taken up again when that computer
    // returns. Ollama keeps what was already fetched, so it carries on from there.
    async resumeFor(deviceId) {
        const waiting = await Download.find({
            service: SERVICE,
            device: deviceId,
            status: 'failed',
            errorCode: { $in: ['DEVICE_OFFLINE', 'DOWNLOAD_INTERRUPTED'] },
            finishedAt: { $gte: new Date(Date.now() - RESUME_WINDOW_MS) }
        });
        if (waiting.length === 0) return 0;
        for (const doc of waiting) {
            this.live.delete(doc.id);
            doc.status = 'queued';
            doc.errorCode = null;
            doc.finishedAt = null;
            await doc.save();
            this.announce(doc);
        }
        logger.info(`[Downloads] Resuming ${waiting.length} download(s) on a computer that came back`, { deviceId: String(deviceId) });
        getNotificationService().broadcast('activity:changed');
        this.next();
        return waiting.length;
    }

    async recover() {
        const interrupted = await Download.updateMany(
            { service: SERVICE, status: 'downloading' },
            { status: 'queued' }
        );
        if (interrupted.modifiedCount > 0) {
            logger.info(`[Downloads] Resuming ${interrupted.modifiedCount} interrupted download(s)`);
        }
        this.next();
    }

    async idle(timeoutMs = 15000) {
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
            const open = await Download.countDocuments({ service: SERVICE, status: { $in: ['queued', 'downloading'] } });
            if (!this.active && open === 0) return true;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
    }
}

export const downloads = new DownloadManager();


const presentSettings = (settings) => ({
    ollamaBaseUrl: settings.ollamaBaseUrl || process.env.OLLAMA_BASE_URL,
    ollamaBaseUrlIsDefault: !settings.ollamaBaseUrl,
    defaultModel: settings.defaultModel,
    maxConcurrentGenerations: settings.maxConcurrentGenerations,
    keepAliveMinutes: settings.keepAliveMinutes,
    updatedAt: settings.updatedAt
});

const getLocalDevice = async ({ redetect = false } = {}) => {
    const hostname = os.hostname();
    let device = await Device.findOne({ service: SERVICE, kind: 'local', hostname });
    const detected = !device || !device.hardware || redetect ? await detectHardware() : null;
    if (!device) {
        try {
            device = await Device.create({ name: hostname, kind: 'local', hostname, hardware: detected });
        } catch (error) {
            if (error?.code !== 11000) throw error;
            device = await Device.findOne({ service: SERVICE, kind: 'local', hostname });
        }
    } else if (detected) {
        device.hardware = detected;
    }
    device.lastSeenAt = new Date();
    await device.save();
    return device;
};

const getCurrentDevice = async () => {
    const target = currentTarget();
    if (target.kind === 'companion') return Device.findOne({ _id: target.id, service: SERVICE });
    if (target.kind === 'pool') {
        const parts = await poolTarget(target.id);
        return parts ? { id: target.id, kind: 'pool', paused: false, online: true, hardware: parts.hardware, overrides: {} } : null;
    }
    if (target.kind === 'none' || target.kind === 'cloud') return null;
    return getLocalDevice();
};

const effectiveHardware = (device) => {
    const detected = device?.hardware?.toObject?.() || device?.hardware || {};
    const overrides = device?.overrides || {};
    // A Mac read by an older desktop app has no graphics recorded. An Apple chip always has them, so they are worked out here.
    const appleChip = /^Apple /.test(detected.cpu || '') ? 'arm64' : '';
    const [apple] = detected.gpus?.length ? [] : appleGpus({ platform: detected.platform, arch: appleChip, cpu: detected.cpu, memoryMb: detected.memoryMb || 0 });
    const gpuName = overrides.gpuName || detected.gpus?.[0]?.name || apple?.name || null;
    const gpuMemoryMb = overrides.gpuMemoryMb ?? (detected.gpuMemoryMb || apple?.memoryMb || 0);

    return {
        memoryMb: overrides.memoryMb ?? detected.memoryMb ?? null,
        gpuName,
        gpuMemoryMb,
        hasGpu: gpuMemoryMb > 0,
        gpuShared: !overrides.gpuName && /built-in graphics$/.test(gpuName || ''),
        // Every card, those Ollama cannot use too, so the page can name them; an older app gives only the usable ones.
        cards: detected.cards?.length ? detected.cards.map(({ name, memoryMb, shared, usable, why }) => ({ name, memoryMb: memoryMb || 0, shared: Boolean(shared), usable: Boolean(usable), why: why || null }))
            : (detected.gpus || []).map(({ name, memoryMb }) => ({ name, memoryMb, shared: /built-in graphics$/.test(name || ''), usable: true, why: null })),
        cpu: detected.cpu || null,
        cpuThreads: detected.cpuThreads || null,
        diskFreeMb: detected.diskFreeMb ?? null,
        diskTotalMb: detected.diskTotalMb ?? null,
        platform: detected.platform || null,
        form: formOf(detected, gpuMemoryMb)
    };
};

const homesOf = (computer) => {
    const seen = new Map();
    for (const entry of computer.hardware?.network?.addresses || []) {
        if (privateKind(entry.address) !== 'home' || !computer.publicAddress) continue;
        const subnet = subnetOf(entry.address, entry.prefix);
        if (!subnet) continue;
        const id = crypto.createHash('sha256').update(`${computer.publicAddress}|${subnet}`).digest('hex').slice(0, 12);
        const had = seen.get(id);
        const open = entry.category !== 'public';
        // A Public one also says its name on that computer, which the steps to make it Private need.
        seen.set(id, { id, wired: Boolean(had?.wired || entry.wired), public: Boolean(had?.public || !open), ...(!open && entry.interface ? { name: String(entry.interface).slice(0, 60) } : had?.name ? { name: had.name } : {}) });
    }
    return [...seen.values()];
};
// What kind of computer it is, for the Pooling drawing: what its desktop app read (1.0.24 on), else a guess from its
// system and graphics: a Mac is most often a laptop, and a PC with a graphics card of its own most often a tower.
const FORMS = ['laptop', 'desktop', 'mini', 'allinone', 'tablet'];
const formOf = (hardware, gpuMemoryMb) => {
    if (FORMS.includes(hardware?.form)) return hardware.form;
    if (hardware?.platform === 'darwin') return 'laptop';
    const ownCard = (hardware?.gpus || []).some((gpu) => !/built-in graphics$/.test(gpu.name || '') && (gpu.memoryMb || 0) >= 4096);
    return ownCard && gpuMemoryMb >= 4096 ? 'desktop' : 'laptop';
};

// Models that only make embeddings cannot hold a chat, so they are counted apart: a computer with only those is not ready to chat.
const embedsOnly = (model) => /bert/i.test(model.details?.family || '') || /embed/i.test(model.name || '');
const readOllama = async (client) => {
    const status = await client.status();
    if (!status.available) return { ...status, modelCount: 0, chatCount: 0 };
    try {
        const { models } = await client.list();
        return { ...status, modelCount: models.length, chatCount: models.filter((model) => !embedsOnly(model)).length };
    } catch {
        return { ...status, modelCount: 0, chatCount: 0 };
    }
};

const UNREACHED = { available: false, version: null, modelCount: 0, chatCount: 0 };
const isOnline = (device) => device.kind === 'local' || (device.kind === 'pool' ? device.online === true : deviceGateway.isOnline(device.id));
const ollamaOf = (device) => (device.paused
    ? { ...UNREACHED, paused: true }
    : isOnline(device) ? deviceScope.run(targetOf(device), async () => readOllama(await getOllama())) : UNREACHED);
const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

const ownDevices = (userId) => Device.find({ service: SERVICE, kind: 'companion', registeredBy: userId }).sort({ lastSeenAt: -1 });

const allowedDevice = async (req, id) => {
    const device = await Device.findOne({ _id: id, service: SERVICE });
    if (!device) return null;
    if (device.kind === 'local') return localEnabled() && device.hostname === os.hostname() ? device : null;
    return String(device.registeredBy) === String(req.user.id) ? device : null;
};

// The computer or online service a request names, if it is one of the person's; null when it names none of theirs.
const namedTarget = async (userId, wanted) => {
    if (!wanted || !mongoose.isValidObjectId(wanted)) return null;
    const device = await Device.findOne({ _id: wanted, service: SERVICE });
    if (['companion', 'pool'].includes(device?.kind) && String(device.registeredBy) === String(userId)) return targetOf(device);
    if (device?.kind === 'local' && localEnabled()) return LOCAL_TARGET;
    if (!device && await Provider.exists({ _id: wanted, service: SERVICE, owner: userId })) return { kind: 'cloud', id: String(wanted) };
    return null;
};
const pickTarget = async (userId, wanted) => {
    const named = await namedTarget(userId, wanted);
    if (named) return named;
    if (localEnabled()) return LOCAL_TARGET;
    const own = await ownDevices(userId);
    const best = own.find((device) => deviceGateway.isOnline(device.id) && !device.paused) || own.find((device) => deviceGateway.isOnline(device.id)) || own[0];
    return best ? targetOf(best) : NO_TARGET;
};

export const useDevice = (req, res, next) => {
    pickTarget(req.user.id, req.get('X-Mollama-Device') || req.query?.device).then((target) => deviceScope.run(target, next), next);
};
// Removing or downloading a model happens only on the computer the person confirmed: a request that does not name one
// of theirs is refused, never sent to one picked here.
export const useNamedDevice = (req, res, next) => {
    namedTarget(req.user.id, req.get('X-Mollama-Device') || req.query?.device).then((target) => {
        if (!target) return res.status(400).json({ success: false, code: 'DEVICE_NOT_NAMED', message: 'Choose the computer first. Nothing was removed or downloaded.' });
        return deviceScope.run(target, next);
    }, next);
};

// A computer still called by its network name is shown with a readable one; a name the person gave is kept as it is.
const shownName = (device) => (device.kind === 'companion' && device.name === String(device.hostname || '').split(':').slice(1).join(':') ? computerName(device.name) : device.name);

const presentDevice = (device, ollama) => ({
    id: device.id,
    name: shownName(device),
    kind: device.kind,
    service: device.service,
    online: isOnline(device),
    lastSeenAt: device.lastSeenAt,
    hardware: effectiveHardware(device),
    detected: device.hardware,
    overrides: device.overrides,
    paused: Boolean(device.paused),
    rental: device.rental ? String(device.rental) : null,
    edited: Object.values(device.overrides?.toObject?.() || device.overrides || {}).some((value) => value !== null && value !== ''),
    ollama
});


export const listDevices = asyncHandler(async (req, res) => {
    const local = localEnabled() ? await getLocalDevice() : null;
    const devices = [...(local ? [local] : []), ...await ownDevices(req.user.id)];
    const target = currentTarget();

    res.status(200).json({
        success: true,
        devices: [
            ...await Promise.all(devices.map(async (device) => presentDevice(device, await ollamaOf(device)))),
            ...(req.query?.with === 'online' ? [await presentPool(req.user.id)].filter(Boolean) : []),
            ...(req.query?.with === 'online' ? (await shownProviders(req, { usable: true })).map(presentOnlineDevice) : [])
        ],
        current: ['companion', 'cloud', 'pool'].includes(target.kind) ? target.id : local?.id ?? null,
        permissions: { manage: canManage(req) }
    });
});

export const getDevice = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device) {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    res.status(200).json({ success: true, device: presentDevice(device, await ollamaOf(device)), permissions: { manage: canManage(req) } });
});

export const updateDevice = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device) {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }

    const { name, overrides } = req.body;
    if (name) device.name = name;
    if (overrides) {
        for (const key of ['memoryMb', 'gpuName', 'gpuMemoryMb']) {
            if (key in overrides) device.overrides[key] = overrides[key] === '' ? null : overrides[key];
        }
    }
    await device.save();
    logger.info('[Device] Device updated', { deviceId: device.id, userId: req.user.id });

    res.status(200).json({ success: true, device: presentDevice(device, await ollamaOf(device)) });
});

export const detectDevice = asyncHandler(async (req, res) => {
    const found = await allowedDevice(req, req.params.id);
    if (!found) {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    let device = found;
    if (found.kind === 'local') {
        device = await getLocalDevice({ redetect: true });
    } else {
        try {
            found.hardware = await deviceGateway.ask(found.id, 'hardware');
            await found.save();
        } catch (error) {
            return sendOllamaError(res, error);
        }
    }
    res.status(200).json({ success: true, device: presentDevice(device, await ollamaOf(device)) });
});

export const linkDevice = asyncHandler(async (req, res) => {
    const { hostname, name, hardware } = req.body;
    const key = crypto.randomBytes(32).toString('hex');
    const device = await Device.findOneAndUpdate(
        { service: SERVICE, kind: 'companion', hostname: `${req.user.id}:${hostname}` },
        {
            $set: { keyHash: hashKey(key), registeredBy: req.user.id, lastSeenAt: new Date(), ...(hardware ? { hardware } : {}) },
            $setOnInsert: { name: name || hostname }
        },
        { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    // The computer's own name, when the desktop app sends one, replaces a name that is still only its network name.
    if (name && device.name === hostname && name !== hostname) {
        device.name = name;
        await device.save();
    }
    deviceGateway.disconnect(device.id);
    logger.info('[Device] Device linked', { deviceId: device.id, userId: req.user.id });

    res.status(201).json({ success: true, device: { id: device.id, name: shownName(device) }, key });
});

export const unlinkDevice = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device || device.kind !== 'companion') {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    if (device.rental) {
        const rental = await Rental.findOne({ _id: device.rental, service: SERVICE });
        if (rental) {
            await beginRentalEnd(rental, 'asked');
            return res.status(200).json({ success: true });
        }
    }
    await endReplies(repliesOn(device.id));
    await Device.deleteOne({ _id: device._id });
    deviceGateway.disconnect(device.id);
    await syncPools(req.user.id);
    getNotificationService().sendToUser(String(req.user.id), { type: 'device:changed', data: { deviceId: device.id, online: false } });
    logger.info('[Device] Device removed', { deviceId: device.id, userId: req.user.id });

    res.status(200).json({ success: true });
});

// Pausing keeps the computer connected but gives it no work, and takes its loaded models out of memory first.
const setPaused = (paused) => asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device || device.kind !== 'companion') {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    if (paused && !device.paused && deviceGateway.isOnline(device.id)) {
        await deviceScope.run(targetOf(device), async () => {
            const ollama = await getOllama();
            const { models } = await ollama.running();
            await Promise.all(models.map((model) => ollama.unload(model.name)));
        }).catch((error) => logger.warn('[Device] Models could not be unloaded before pausing', { deviceId: device.id, message: String(error?.message || '').slice(0, 200) }));
    }
    device.paused = paused;
    await device.save();
    targetOf(device);
    await syncPools(req.user.id);
    getNotificationService().sendToUser(String(req.user.id), { type: 'device:changed', data: { deviceId: device.id, online: deviceGateway.isOnline(device.id), paused } });
    logger.info(paused ? '[Device] Device paused' : '[Device] Device resumed', { deviceId: device.id, userId: req.user.id });

    res.status(200).json({ success: true, device: presentDevice(device, await ollamaOf(device)) });
});
// Which of a person's computers can pool, and why the others cannot. Each computer has a part: 'lend' lends its memory
// to the main computer, 'main' runs the pooled model, and a person has one main computer at a time. The server only
// says who pools with whom: a lending computer's gate is told the main computer's address and admits nothing else.
const POOL_SETUP = ['none', 'asking', 'downloading', 'ready', 'declined', 'failed', 'unsupported'];
const reaches = new Map();
// What an address is reached over: a cable (169.254, 10.254 or a port's own IPv6 address), or by what the computer says
// of that address on its home network, by cable or Wi-Fi.
const reachedOver = (address, network) => {
    if (!address) return null;
    if (address.includes(':') || privateKind(address) === 'cable') return 'cable';
    return (network?.addresses || []).find((entry) => entry.address === address)?.wired ? 'wired' : 'wifi';
};
// An address a lending computer's gate may listen on: a home or cable IPv4 address, or a cable port's own IPv6 one.
export const gateAddress = (address) => (/^\d{1,3}(\.\d{1,3}){3}$/.test(address) && privateKind(address) !== null) || /^fe80:[0-9a-f:]+$/.test(address);
// How a lender's address is written for llama.cpp and the probe: an IPv6 one in brackets.
const hostPort = (address, port) => (address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`);
const poolStateOf = (deviceId) => {
    const state = deviceGateway.poolState(deviceId);
    if (!state || typeof state !== 'object') return null;
    return {
        build: typeof state.build === 'string' ? state.build.slice(0, 20) : null,
        role: ['off', 'lend', 'main'].includes(state.role) ? state.role : 'off',
        setup: POOL_SETUP.includes(state.setup) ? state.setup : 'none',
        progress: Number.isFinite(state.progress) ? Math.max(0, Math.min(1, state.progress)) : null,
        lending: state.lending === true,
        address: typeof state.address === 'string' ? state.address.slice(0, 45) : null,
        addresses: (Array.isArray(state.addresses) ? state.addresses : typeof state.address === 'string' ? [state.address] : []).map((one) => String(one).toLowerCase().slice(0, 45)).filter(gateAddress).slice(0, 8),
        many: Array.isArray(state.addresses),
        passes: Array.isArray(state.passes) ? state.passes.filter((pass) => pass && Number.isInteger(pass.port) && typeof pass.to === 'string').slice(0, 8).map((pass) => ({ port: pass.port, to: pass.to.slice(0, 60).toLowerCase() })) : null,
        port: Number.isInteger(state.port) ? state.port : null,
        allow: Array.isArray(state.allow) ? state.allow.map((one) => String(one).toLowerCase()).slice(0, 16) : [],
        running: typeof state.running === 'string' ? state.running.slice(0, 200) : null,
        starting: typeof state.starting === 'string' ? state.starting.slice(0, 200) : null,
        detail: typeof state.detail === 'string' ? state.detail.slice(0, 300) : null
    };
};
const poolComputers = async (userId) => (await ownDevices(userId)).filter((device) => !device.rental).map((device) => ({
    id: device.id,
    name: shownName(device),
    online: isOnline(device),
    paused: Boolean(device.paused),
    publicAddress: deviceGateway.publicAddress(device.id),
    hardware: effectiveHardware(device) ? { ...effectiveHardware(device), network: device.hardware?.network } : device.hardware,
    role: device.poolRole || 'off',
    state: poolStateOf(device.id)
}));
const groupOf = (groups, one, other) => groups.find((group) => group.computers.some((entry) => entry.id === one) && group.computers.some((entry) => entry.id === other)) || null;
const addressIn = (group, id) => group?.computers.find((entry) => entry.id === id)?.address || null;

// Routes: a secondary computer the primary one does not reach directly is reached through the computers between them,
// each passing the traffic on to the next (desktop app 1.0.25 on). The route is the shortest the last checks found, by
// who reached whom, at most POOL_HOPS computers in between, since each adds a little delay. Every computer on a route
// opens a pass-through on the lender's own port (POOL_PASS_PORT and up, one per routed lender), admitting only the
// computer before it and forwarding to the one after; the last one forwards to the lender's gate, which admits it.
const POOL_HOPS = 3;
const POOL_PASS_PORT = 50053;
const POOL_LEND_PORT = 50052;
// Who reached whom in the last checks, by which address, the fastest when there were several.
const reachedBy = (userId) => {
    const best = new Map();
    for (const result of linkChecks.get(String(userId))?.results || []) {
        if (!result.ok || !result.address) continue;
        const key = `${result.from}|${result.to}`;
        const had = best.get(key);
        const cable = result.via === 'cable';
        // A cable is always taken over Wi-Fi or the home network; among the same kind, the fastest.
        if (!had || (cable && !had.cable) || (cable === had.cable && (result.ms ?? Infinity) < (had.ms ?? Infinity))) best.set(key, { address: String(result.address).toLowerCase(), ms: result.ms ?? null, cable });
    }
    return best;
};
export const poolRoutes = (reached, computers, mainId) => {
    const routes = new Map();
    if (!mainId) return routes;
    const online = computers.filter((one) => one.online && !one.paused).map((one) => one.id);
    const before = new Map([[mainId, null]]);
    const queue = [mainId];
    while (queue.length > 0) {
        const at = queue.shift();
        for (const id of online) {
            if (before.has(id) || !reached.has(`${at}|${id}`)) continue;
            before.set(id, at);
            queue.push(id);
        }
    }
    const lenders = computers.filter((one) => one.role === 'lend' && one.online && !one.paused && one.id !== mainId).map((one) => one.id).sort();
    let next = 0;
    for (const lender of lenders) {
        if (!before.has(lender) || before.get(lender) === mainId) continue;
        const path = [lender];
        while (before.get(path[0])) path.unshift(before.get(path[0]));
        if (path.length - 2 > POOL_HOPS) continue;
        // addresses[k] is the address of path[k + 1] as path[k] reached it.
        routes.set(lender, { path, port: POOL_PASS_PORT + next, addresses: path.slice(1).map((id, at) => reached.get(`${path[at]}|${id}`).address) });
        next += 1;
    }
    return routes;
};
// What each computer should be doing now. A computer already doing it, or still setting up or waiting for its person
// to agree, is not told again.
const orderFor = (computer, main, groups, routes = new Map()) => {
    const sharedWith = (other) => groups.filter((group) => group.computers.some((entry) => entry.id === computer.id) && group.computers.some((entry) => entry.id === other));
    const addressesOf = (id, shared) => [...new Set(shared.flatMap((group) => group.computers.filter((entry) => entry.id === id).flatMap((entry) => entry.addresses || [entry.address])))].filter(Boolean);
    // The pass-throughs this computer opens on the routes it stands on.
    const passes = [];
    for (const route of routes.values()) {
        const at = route.path.indexOf(computer.id);
        if (at <= 0 || at >= route.path.length - 1) continue;
        const behind = route.path[at - 1];
        const ahead = route.path[at + 1];
        passes.push({ port: route.port, listen: [route.addresses[at - 1]], allow: addressesOf(behind, sharedWith(behind)), to: { address: route.addresses[at], port: ahead === route.path.at(-1) ? POOL_LEND_PORT : route.port } });
    }
    if (computer.role !== 'lend') return { role: computer.role, passes };
    const shared = main ? sharedWith(main.id) : [];
    let binds = addressesOf(computer.id, shared);
    // Every address the main computer has there is let in: with two cables it has one on each, and only one of them is
    // the cable to this computer.
    let allow = main ? addressesOf(main.id, shared) : [];
    const route = routes.get(computer.id);
    if (route) {
        const last = route.path.at(-2);
        binds = [...new Set([...binds, route.addresses.at(-1)])];
        allow = [...new Set([...allow, ...addressesOf(last, sharedWith(last))])];
    }
    return { role: 'lend', bind: binds.find((address) => !address.includes(':')) || null, binds, allow, passes };
};
const settledOn = (state, order) => {
    if (!state) return order.role === 'off';
    if (state.role !== order.role) return false;
    if (['asking', 'downloading', 'declined', 'failed', 'unsupported'].includes(state.setup)) return true;
    if (!passesSettled(state, order)) return false;
    if (order.role !== 'lend') return true;
    if (order.allow.length === 0) return !state.lending;
    const same = (a, b) => [...a].sort().join() === [...b].sort().join();
    // An app before 1.0.24 opens only the one gate it was told of, by `bind`.
    return state.lending && same(state.addresses, state.many ? order.binds : [order.bind]) && same(state.allow, order.allow);
};
// Whether a computer runs the pass-throughs it was told of: an app before 1.0.25 runs none and is told of none again.
const passesSettled = (state, order) => {
    const wanted = (order.passes || []).map((pass) => `${pass.port}>${pass.to.address}:${pass.to.port}`).sort().join();
    if (!state?.passes) return wanted === '' || state?.many === false;
    return state.passes.map((pass) => `${pass.port}>${pass.to}`).sort().join() === wanted;
};
export const syncPools = async (userId) => {
    const computers = await poolComputers(userId);
    const { groups } = poolGroups(computers);
    const main = computers.find((one) => one.role === 'main' && one.online && !one.paused) || null;
    const routes = poolRoutes(reachedBy(userId), computers, main?.id);
    for (const computer of computers) {
        if (!computer.online) continue;
        const order = orderFor(computer, main, groups, routes);
        if (!settledOn(computer.state, order)) deviceGateway.order(computer.id, { type: 'pool', action: 'apply', ...order });
    }
};
const syncPoolsOf = async (deviceId) => {
    try {
        const device = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion' });
        if (device?.registeredBy) await syncPools(device.registeredBy);
    } catch (error) {
        logger.warn('[Pool] Could not update the pool', { deviceId: String(deviceId), error: error.message });
    }
};

// Once a computer lends, its main computer checks that the gate lets it in; the answer is kept in memory only.
const checkReach = async (deviceId) => {
    const lender = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion' });
    const state = poolStateOf(deviceId);
    if (!lender?.registeredBy || !state?.lending || state.addresses.length === 0) return reaches.delete(String(deviceId));
    const main = (await ownDevices(lender.registeredBy)).find((one) => one.poolRole === 'main' && deviceGateway.isOnline(one.id));
    if (!main) return reaches.delete(String(deviceId));
    // A lender on a route is probed through it: the primary computer connects to the first pass-through on the route.
    const route = poolRoutes(reachedBy(lender.registeredBy), await poolComputers(lender.registeredBy), main.id).get(String(deviceId));
    if (route) {
        let answer = null;
        try {
            answer = await deviceGateway.probe(main.id, route.addresses[0], route.port);
        } catch {
            answer = null;
        }
        reaches.set(String(deviceId), {
            main: main.id,
            address: route.addresses[0],
            port: route.port,
            via: route.path.slice(1, -1),
            reachable: answer ? answer.reachable === true : null,
            detail: answer ? String(answer.detail || '').slice(0, 600) || null : 'The primary computer could not check it: update its desktop app.'
        });
        return undefined;
    }
    // The addresses the last check reached it by, a cable's first, then the fastest.
    const checked = (linkChecks.get(String(lender.registeredBy))?.results || []).filter((result) => result.from === main.id && result.to === String(deviceId) && result.ok)
        .sort((a, b) => Number(b.via === 'cable') - Number(a.via === 'cable') || (a.ms ?? Infinity) - (b.ms ?? Infinity)).map((result) => String(result.address || '').toLowerCase());
    const order = [...new Set([...checked.filter((address) => state.addresses.includes(address)), ...state.addresses])];
    let answer = null;
    let probedAt = order[0];
    // Every address tried and what came back, so a failure says where it stopped instead of only the last answer.
    const attempts = [];
    for (const address of order) {
        try {
            answer = await deviceGateway.probe(main.id, address, state.port);
        } catch {
            answer = null;
            break;
        }
        probedAt = address;
        attempts.push({ address, reachable: answer?.reachable === true, detail: String(answer?.detail || '').slice(0, 300) || null });
        if (answer?.reachable === true) break;
    }
    reaches.set(String(deviceId), {
        main: main.id,
        address: probedAt,
        attempts,
        reachable: answer ? answer.reachable === true : null,
        detail: answer ? String(answer.detail || '').slice(0, 600) || null : 'The primary computer could not check it: update its desktop app.'
    });
    return undefined;
};

// Checks between a person's computers, run by Check again and kept in memory: on every network two computers share, each
// opens a check port for half a minute that answers only this run's code, and each of the others connects to it.
const linkChecks = new Map();
const CHECK_OPEN_MS = 5000;
const CHECK_RUN_MS = 6000;
const checkLinks = async (userId) => {
    const computers = (await poolComputers(userId)).filter((one) => one.online && !one.paused);
    const { groups } = poolGroups(computers);
    if (groups.length === 0) return linkChecks.delete(String(userId));
    const token = crypto.randomBytes(16).toString('hex');
    const ports = new Map();
    const older = new Set();
    const ids = [...new Set(groups.flatMap((group) => group.computers.map((one) => one.id)))];
    await Promise.all(ids.map(async (id) => {
        const addresses = [...new Set(groups.flatMap((group) => group.computers.filter((one) => one.id === id).flatMap((one) => one.addresses || [one.address])))];
        try {
            const answer = await deviceGateway.query(id, { type: 'pool', action: 'listen', token, addresses }, CHECK_OPEN_MS);
            ports.set(id, new Map((answer?.ports || []).map((one) => [one.address, one.port])));
        } catch {
            // A desktop app before 1.0.23 does not know the question and stays silent.
            older.add(id);
        }
    }));
    const results = [];
    await Promise.all(groups.flatMap((group) => group.computers.flatMap((from) => group.computers.filter((to) => to.id !== from.id).map(async (to) => {
        const via = group.via === 'cable' ? 'cable' : from.wired && to.wired ? 'wired' : 'wifi';
        if (older.has(from.id) || older.has(to.id)) return results.push({ from: from.id, to: to.id, via, ok: null, why: 'update' });
        for (const address of to.addresses || [to.address]) {
            const port = ports.get(to.id)?.get(address);
            if (!port) {
                results.push({ from: from.id, to: to.id, via, address, ok: false, why: 'noport' });
                continue;
            }
            try {
                const answer = await deviceGateway.query(from.id, { type: 'pool', action: 'check', address, port, token }, CHECK_RUN_MS);
                results.push({ from: from.id, to: to.id, via, address, ok: Boolean(answer?.ok), ms: answer?.ok ? Number(answer.ms) || null : null, why: answer?.ok ? null : String(answer?.why || 'silent').slice(0, 40) });
            } catch {
                results.push({ from: from.id, to: to.id, via, address, ok: null, why: 'update' });
            }
        }
        return undefined;
    }))));
    linkChecks.set(String(userId), { at: new Date(), results });
    return true;
};
// One line per pair of computers and way they are joined: whether each can reach the other (over any of its addresses
// there; with two bare cables only one address of a computer is on the cable to the other), and in what time.
const CHECK_WHY = {
    update: 'Update the Mollama desktop app on both computers to check this connection.',
    noport: 'It could not open a check port on that network.',
    silent: 'Nothing answered within 3 seconds. A firewall on that computer is the usual cause (on Windows, allow Mollama in Windows Security, Firewall, Allow an app; on a Mac, System Settings, Network, Firewall, Options); a loose cable is the other.',
    ECONNREFUSED: 'Its check port had already closed. It is checked again when anything changes.',
    EHOSTUNREACH: 'It could not be found on this network. Check the cable, or that both are on the same Wi-Fi. On a Mac, turn on Mollama in System Settings, Privacy & Security, Local Network, then quit and reopen Mollama; if it is on already, turn it off and on again.',
    ENETUNREACH: 'There is no way onto that network from here. Check the cable.',
    EADDRNOTAVAIL: 'This computer has no address on that network any more. Check the cable.'
};
// One entry per pair of computers and way they are joined, from the last checks. A way works if any of the computer's
// addresses there answered. Only the primary computer connects out, so one way from it is all a pool needs. Two
// computers with bare cables that never reach each other have no cable between them (every bare cable is the same
// 169.254 network), so they are left out, as is a computer no longer on the account.
export const linkSummary = (record, known, mainId = null) => {
    if (!record) return null;
    const ways = new Map();
    for (const result of record.results) {
        if (!known.has(result.from) || !known.has(result.to)) continue;
        const key = `${result.from}|${result.to}|${result.via}`;
        const had = ways.get(key) || { ok: false, ms: null, why: null, unknown: false };
        if (result.ok) ways.set(key, { ...had, ok: true, ms: Math.min(had.ms ?? Infinity, result.ms ?? Infinity) });
        else if (result.ok === null) ways.set(key, { ...had, unknown: true, why: had.why || CHECK_WHY.update });
        else ways.set(key, { ...had, why: had.why || CHECK_WHY[result.why] || 'Nothing answered.' });
    }
    const tidy = (one) => ({ ok: one.ok, ms: one.ok && Number.isFinite(one.ms) ? one.ms : null, why: one.ok ? null : one.why });
    const pairs = [];
    for (const [key, there] of ways) {
        const [a, b, via] = key.split('|');
        const back = ways.get(`${b}|${a}|${via}`);
        if (back && a > b) continue;
        const other = back || { ok: false, ms: null, why: CHECK_WHY.update, unknown: true };
        let verdict = 'blocked';
        let from = null;
        if (there.ok && other.ok) verdict = 'works';
        else if (there.ok || other.ok) {
            from = there.ok ? a : b;
            verdict = from === mainId ? 'enough' : [a, b].includes(mainId) ? 'blocked' : 'oneway';
        } else if (there.unknown || other.unknown) verdict = 'unknown';
        else if (via === 'cable') continue;
        pairs.push({ a, b, via, verdict, from, there: tidy(there), back: tidy(other) });
    }
    return { at: record.at, pairs };
};
// What the Pooling drawing shows, worked out here so it is tested: the direct cables the checks found, each home
// network as a router with the computers on it, every warning with where it sits, and the links memory is lent over.
// A warning is a note: a short title, one plain sentence, and the steps that fix it, shown only when it is clicked.
// Every link and note has a level the page colours by: works (success), warning (something to fix, the pool can still
// run) and error (the pool cannot run as set until it is fixed). The page only draws it.
const WAYS_NAMED = { cable: 'the cable', wifi: 'Wi-Fi', wired: 'your home network' };
const CHECK_NOTES = {
    update: ['Needs an update', 'Update the Mollama desktop app on both computers to check this connection.'],
    noport: ['Could not check', 'The computer could not open a check port on that network. It is checked again when anything changes.'],
    silent: ['No answer', 'Nothing answered within 3 seconds.', ['Check that the cable is plugged in at both ends, or that both computers are on the same Wi-Fi.', 'If a firewall is on, allow Mollama: on Windows in Windows Security, Firewall, Allow an app; on a Mac in System Settings, Network, Firewall, Options.']],
    ECONNREFUSED: ['Check port closed', 'Its check port had already closed. It is checked again when anything changes.'],
    EHOSTUNREACH: ['Not found', 'It could not be found on this network.', ['Check the cable, or that both computers are on the same Wi-Fi.', 'On a Mac, turn on Mollama in System Settings, Privacy & Security, Local Network, then quit and reopen Mollama.']],
    ENETUNREACH: ['No way there', 'There is no way onto that network from here.', ['Check the cable.']],
    EADDRNOTAVAIL: ['Address gone', 'This computer has no address on that network any more.', ['Check the cable.']]
};
const REASON_NOTES = {
    update: 'Needs an update',
    public: 'Public network',
    nonetwork: 'No network',
    alone: 'Not joined'
};
export const poolScene = ({ computers = [], networks = [], checks = null, main = null }) => {
    const byId = new Map(computers.map((one) => [one.id, one]));
    const name = (id) => byId.get(id)?.name || 'that computer';
    const pairs = (checks?.pairs || []).filter((pair) => byId.has(pair.a) && byId.has(pair.b));
    const twoCables = new Set(computers.filter((one) => (one.problems || []).some((problem) => problem.kind === 'twocables')).map((one) => one.id));
    const works = (pair) => pair.there.ok || pair.back.ok;
    const cables = pairs.filter((pair) => pair.via === 'cable' && works(pair)).map((pair) => ({
        a: pair.a,
        b: pair.b,
        // Blocked here means only the way away from the primary computer works.
        state: pair.verdict === 'blocked' ? 'error' : 'works',
        plug: [pair.a, pair.b].every((id) => (byId.get(id).cables || []).includes('thunderbolt')) ? 'thunderbolt' : 'ethernet'
    }));
    const homes = new Map();
    for (const one of computers) {
        for (const home of one.homes || []) {
            const id = `home:${home.id}`;
            if (!homes.has(id)) homes.set(id, { id, members: [] });
            homes.get(id).members.push({ id: one.id, way: home.wired ? 'wired' : 'wifi', open: !home.public });
        }
    }
    const issues = new Map();
    const add = (on, note, fix = null) => {
        const key = JSON.stringify(on);
        const had = issues.get(key) || { on, level: 'warning', notes: [], fix: null };
        if (!had.notes.some((one) => one.title === note.title && one.text === note.text)) had.notes.push({ steps: [], level: 'warning', ...note });
        if (note.level === 'error') had.level = 'error';
        had.fix = had.fix || fix;
        issues.set(key, had);
    };
    const cabledTo = (id) => [...new Set(networks.filter((network) => network.via === 'cable' && network.computers.some((entry) => entry.id === id)).flatMap((network) => network.computers.map((entry) => entry.id)))].filter((other) => other !== id);
    const blame = (ids) => ids.find((id) => twoCables.has(id));
    // When one computer reaches another but not the other way round, the cause is nearly always on one side: a Mac that
    // cannot reach out is macOS holding back Mollama's local connections (its Local Network permission, often lost when
    // Mollama updates, since the app is not yet signed), and a Windows computer that cannot be reached is its firewall.
    const oneWayCause = (from, to) => {
        const sender = byId.get(from);
        const receiver = byId.get(to);
        if (sender?.platform === 'darwin') {
            return {
                title: `${sender.name} is not allowed to reach your computers`,
                text: `${receiver?.name || 'The other computer'} can reach ${sender.name}, but ${sender.name} cannot reach it: macOS is holding back Mollama's connections to your local network. This usually happens right after Mollama updates.`,
                steps: [
                    `On ${sender.name}, open System Settings, Privacy & Security, Local Network, and turn Mollama (or Mollama Staging) off and on again.`,
                    'Quit Mollama fully (from the menu bar or with Cmd+Q) and open it again.',
                    `If it still cannot reach it, restart ${sender.name}.`
                ]
            };
        }
        if (receiver?.platform === 'win32') {
            return {
                title: `${receiver.name}'s firewall is blocking Mollama`,
                text: `${receiver.name} can reach ${sender?.name || 'the other computer'}, but nothing gets in to ${receiver.name}: Windows' firewall is most likely turning it away.`,
                steps: [
                    `On ${receiver.name}, open Windows Security, Firewall & network protection, Allow an app through firewall.`,
                    'Choose Change settings, find Mollama (or Mollama Staging) and tick both Private and Public. If it is not listed, quit and reopen Mollama and allow it when Windows asks.',
                    'The drawing checks again by itself.'
                ]
            };
        }
        return null;
    };
    // A cable with no answer either way, with a Mac on it: most often macOS holding back Mollama's local connections there
    // (lost when Mollama updates), and only then the cable itself.
    const macOnCable = (id, across) => {
        const mac = [id, ...across].map((one) => byId.get(one)).find((one) => one?.platform === 'darwin' && one.online);
        if (!mac) return null;
        return {
            title: mac.id === id ? `${mac.name} may be held back by macOS` : `No answer over its cable, perhaps from ${mac.name}`,
            text: `Nothing got through ${mac.id === id ? 'its cable' : `the cable, and ${mac.name} is on it`}, either way. On a Mac that is most often macOS holding back Mollama's connections to your local network, which happens right after Mollama updates.`,
            steps: [
                `On ${mac.name}, open System Settings, Privacy & Security, Local Network, and turn Mollama (or Mollama Staging) off and on again.`,
                'Quit Mollama fully (from the menu bar or with Cmd+Q) and open it again.',
                'Unplug the cable at both ends and plug it back in: the computers then give themselves fresh addresses on it.',
                `If nothing changes, restart ${mac.name}.`
            ]
        };
    };
    // Whether the primary computer reached this one on any way the last check tried.
    const mainReaches = (id) => pairs.some((pair) => [pair.a, pair.b].includes(id) && [pair.a, pair.b].includes(main) && (pair.a === main ? pair.there.ok : pair.back.ok));
    const fromCheck = (why) => {
        const [title, text, steps = []] = CHECK_NOTES[why] || ['No answer', 'Nothing answered.'];
        return { title, text, steps };
    };
    for (const one of computers) {
        // A Public network is drawn all the same, with its warning on its own line and the steps to make it Private.
        for (const home of (one.homes || []).filter((entry) => entry.public)) {
            add({ line: [`home:${home.id}`, one.id] }, { level: 'error', title: `Public ${home.wired ? 'network' : 'Wi-Fi'}`, text: `Windows treats this ${home.wired ? 'network' : 'Wi-Fi'} as public on ${one.name}, so Mollama does not pool over it.` }, { kind: 'private', name: one.name, networks: home.name ? [home.name] : one.publicNetworks || [] });
        }
        const publicLine = one.reason === 'public' && (one.homes || []).some((home) => home.public);
        if (one.reason && REASON_NOTES[one.reason] && one.reason !== 'alone' && !publicLine) add({ computer: one.id }, { title: REASON_NOTES[one.reason], text: one.message }, one.reason === 'public' ? { kind: 'private', name: one.name, networks: one.publicNetworks || [] } : null);
        for (const problem of one.problems || []) if (problem.level === 'problem') add({ computer: one.id }, { title: problem.title, text: problem.text, steps: problem.steps || [] });
        if (one.role !== 'off' && one.online && !one.reason) {
            if (!one.known) add({ computer: one.id }, { title: 'Needs an update', text: 'Its desktop app cannot pool yet. Update the Mollama desktop app on it.' });
            else if (one.setup === 'asking') add({ computer: one.id }, { title: `Waiting on ${one.name}`, text: `${one.name} is asking whether to set up pooling. Answer on its screen.` });
            else if (['declined', 'failed', 'unsupported'].includes(one.setup)) add({ computer: one.id }, { level: 'error', title: 'Pooling not set up', text: one.detail || 'Pooling could not be set up on it.' });
            else if (one.role === 'lend' && main && one.reachable === true && (one.through || []).length > 0) {
                // Reached through other computers: it works, a little slower than a cable of its own.
                add({ computer: one.id }, {
                    title: 'Through another computer',
                    text: `${name(main)} reaches ${one.name} through ${one.through.map(name).join(' and ')}, a little slower than a cable of its own.`,
                    steps: [`For the fastest pool, join ${one.name} and ${name(main)} with a cable. Mollama uses it by itself once it is there.`]
                });
            } else if (one.role === 'lend' && main && one.reachable === true && one.over === 'wifi') {
                add({ computer: one.id }, {
                    title: 'Pooled over Wi-Fi',
                    text: `${name(main)} reaches ${one.name} over Wi-Fi, which is slower and less steady than a cable, so replies come more slowly.`,
                    steps: [`For a faster pool, join ${one.name} and ${name(main)} with a cable. Mollama uses it by itself once it is there.`]
                });
            } else if (one.role === 'lend' && main && one.reachable === false && pairs.some((pair) => [pair.a, pair.b].includes(one.id) && [pair.a, pair.b].includes(main) && (pair.a === one.id ? pair.there.ok : pair.back.ok)) && oneWayCause(main, one.id)) {
                // It reached the primary computer in the checks, which cannot reach it back: the cause is on one side, named.
                const kind = (address) => (address.includes(':') ? 'cable port address' : privateKind(address) === 'cable' ? 'cable' : 'home network');
                const tried = (one.tried || []).map((attempt) => `${attempt.address} (${kind(attempt.address)}): ${attempt.reachable ? 'answered' : attempt.detail || 'no answer'}`);
                const cause = oneWayCause(main, one.id);
                add({ computer: one.id }, { level: 'error', ...cause, steps: [...cause.steps, ...(tried.length ? [`What ${name(main)} tried: ${tried.join('; ')}`] : [])] });
            } else if (one.role === 'lend' && main && one.reachable === false) {
                // The primary computer must reach a secondary one directly. When the check found no way between them, that
                // is said plainly, with what they share through another computer, instead of guessing at a firewall.
                const through = [...byId.keys()].find((id) => id !== one.id && id !== main && cables.some((c) => [c.a, c.b].includes(id) && [c.a, c.b].includes(one.id)) && cables.some((c) => [c.a, c.b].includes(id) && [c.a, c.b].includes(main)));
                if (checks && !mainReaches(one.id)) {
                    add({ computer: one.id }, {
                        level: 'error',
                        title: through ? 'Route not working yet' : 'No connection of its own',
                        text: through ? `${one.name} reaches ${name(main)} only through ${name(through)}, which is not passing its memory along yet.` : `${name(main)}, the primary computer, has no way to reach ${one.name}.`,
                        steps: through
                            ? [`Update the Mollama desktop app to 1.0.25 or later on ${one.name}, ${name(through)} and ${name(main)}, so ${name(through)} passes its memory along.`, `Or join ${one.name} and ${name(main)} with a cable of their own.`]
                            : [`Join ${one.name} and ${name(main)} with a cable, or put both on the same Wi-Fi (a Private one on Windows).`]
                    });
                } else {
                    // Each address the primary computer tried, by what it is, and what came back; a Mac not allowed onto the
                    // local network is the cause whichever address said so.
                    const kind = (address) => (address.includes(':') ? 'cable port address' : privateKind(address) === 'cable' ? 'cable' : 'home network');
                    const tried = (one.tried || []).map((attempt) => `${attempt.address} (${kind(attempt.address)}): ${attempt.reachable ? 'answered' : attempt.detail || 'no answer'}`);
                    const blocked = (one.tried || []).find((attempt) => /not allowed to reach computers on your network/i.test(attempt.detail || ''));
                    add({ computer: one.id }, { level: 'error', title: 'Primary cannot reach it', text: blocked ? `${name(main)} is not allowed onto your local network yet, so it cannot reach ${one.name}.` : `${name(main)}, the primary computer, tried ${tried.length || 'its'} way${tried.length === 1 ? '' : 's'} to ${one.name} and none answered.`, steps: tried.length ? tried : [one.detail || 'Nothing answered.'] });
                }
            }
        }
        // A cable whose checks found no computer at the other end: the likeliest cause is named, not guessed at.
        const across = cabledTo(one.id);
        if (checks && one.online && across.length > 0 && !cables.some((cable) => cable.a === one.id || cable.b === one.id)) {
            const culprit = blame([one.id, ...across]);
            add({ computer: one.id }, culprit
                ? { title: 'No answer over its cable', text: `${name(culprit)} has two bare cables and uses only one of them, so nothing answers over this one.` }
                : macOnCable(one.id, across) || { title: 'No answer over its cable', text: 'None of your computers answered over its cable.', steps: ['Unplug the cable at both ends and plug it back in: the computers then give themselves fresh addresses on it.', 'Check that the computer at the other end is on, with Mollama open.'] });
        }
    }
    for (const pair of pairs) {
        if (pair.verdict !== 'blocked' || (pair.via === 'cable' && !works(pair))) continue;
        const culprit = blame([pair.a, pair.b]);
        const why = fromCheck(pair.there.ok ? pair.back.why : pair.there.why);
        // Only one way works: the computer that could not reach out, and the one it could not reach.
        const cause = pair.from ? oneWayCause(pair.from === pair.a ? pair.b : pair.a, pair.from) : null;
        const text = pair.from
            ? `${name(main)}, the primary computer, cannot reach ${name(pair.from)} over ${WAYS_NAMED[pair.via]}; only the other way works.`
            : `${name(pair.a)} and ${name(pair.b)} cannot reach each other over ${WAYS_NAMED[pair.via]}.`;
        // The primary computer not reaching a computer it pools with stops the pool; two others not reaching each other does not.
        const level = [pair.a, pair.b].includes(main) ? 'error' : 'warning';
        const note = culprit
            ? { level, title: 'Two cables on one computer', text: `${text} ${name(culprit)} has two bare cables and sends over only one of them.` }
            : cause ? { level, ...cause } : { level, title: why.title, text: `${text} ${why.text}`, steps: why.steps };
        if (pair.via === 'cable') add({ cable: [pair.a, pair.b] }, note);
        else {
            const home = [...homes.values()].find((entry) => entry.members.some((m) => m.id === pair.a) && entry.members.some((m) => m.id === pair.b));
            const target = pair.a === main ? pair.b : pair.a;
            add(home ? { line: [home.id, target] } : { computer: target }, note);
        }
    }
    // Memory runs to the primary computer from each secondary one that lends and that the last check found it reaches:
    // over their cable when it works, else through the home network they share.
    const flows = [];
    for (const one of computers) {
        if (!main || one.id === main || one.role !== 'lend' || !one.lending || one.reachable === false) continue;
        // Through other computers: along each step of the route, from the lender to the primary computer.
        if ((one.through || []).length > 0) {
            if (one.reachable === true) flows.push({ from: one.id, to: main, hops: [one.id, ...[...one.through].reverse(), main] });
            continue;
        }
        const reached = (via) => pairs.find((pair) => pair.via === via && [pair.a, pair.b].includes(one.id) && [pair.a, pair.b].includes(main) && (pair.a === main ? pair.there.ok : pair.back.ok));
        if (reached('cable')) {
            flows.push({ from: one.id, to: main, cable: [reached('cable').a, reached('cable').b] });
            continue;
        }
        const home = [...homes.values()].find((entry) => entry.members.some((m) => m.id === one.id && m.open) && entry.members.some((m) => m.id === main && m.open));
        if (home && (reached('wifi') || reached('wired') || one.reachable === true)) flows.push({ from: one.id, to: main, home: home.id });
    }
    // A line to a router: one that cannot be used (Public, or a failed check toward the primary computer) is an error, one
    // that connects with something to fix a warning, one the checks found working a success, and one alone stays plain.
    for (const home of homes.values()) {
        for (const member of home.members) {
            const line = issues.get(JSON.stringify({ line: [home.id, member.id] }));
            const answered = pairs.some((pair) => pair.via !== 'cable' && [pair.a, pair.b].includes(member.id) && works(pair) && home.members.some((m) => m.id !== member.id && [pair.a, pair.b].includes(m.id)));
            member.state = !member.open || line?.level === 'error' ? 'error' : line ? 'warning' : answered ? 'works' : 'plain';
        }
    }
    return { cables, homes: [...homes.values()], issues: [...issues.values()], flows };
};

const presentPools = async (userId) => {
    const computers = await poolComputers(userId);
    const { groups, left } = poolGroups(computers);
    const byId = new Map(computers.map((one) => [one.id, one]));
    const main = computers.find((one) => one.role === 'main') || null;
    const part = (id) => {
        const computer = byId.get(id);
        const state = computer?.state || null;
        const reach = reaches.get(id);
        const fresh = reach && state?.lending && (reach.via?.length > 0 || state.addresses.includes(reach.address)) && reach.main === main?.id ? reach : null;
        const otherBuild = computer?.role === 'lend' && state?.build && main?.state?.build && state.build !== main.state.build;
        return {
            role: computer?.role || 'off',
            setup: state?.setup || null,
            progress: state?.progress ?? null,
            lending: Boolean(state?.lending),
            reachable: fresh ? fresh.reachable : null,
            // The computers its traffic passes through on the way to the primary one, nearest the primary first.
            through: fresh?.via?.length ? fresh.via : [],
            // When the primary computer could not reach it: each address it tried and what came back.
            tried: fresh?.reachable === false ? fresh.attempts || [] : [],
            // What the primary computer reaches it over: a cable, the home network by cable, or Wi-Fi.
            over: fresh?.reachable ? reachedOver(fresh.address, byId.get(fresh.via?.[0] || id)?.hardware?.network) : null,
            detail: otherBuild ? 'Its desktop app pools a different way from the primary computer. Update the Mollama desktop app on both.' : fresh?.reachable === false ? fresh.detail : state?.detail || null,
            known: Boolean(state),
            problems: connectionProblems(computer?.hardware?.network, computer?.hardware?.platform)
        };
    };
    const leftOut = new Map(left.map((one) => [one.id, one]));
    const view = {
        main: main?.id || null,
        computers: computers.map((one) => {
            const hardware = one.hardware || {};
            const out = leftOut.get(one.id);
            return {
                id: one.id,
                name: one.name,
                online: one.online,
                form: hardware.form || formOf(hardware, hardware.gpuMemoryMb || 0),
                platform: hardware.platform || null,
                gpuMemoryMb: hardware.gpuMemoryMb || 0,
                memoryMb: hardware.memoryMb || 0,
                cards: hardware.cards || [],
                // What its bare cables are (thunderbolt, ethernet), so the drawing shows the right plugs.
                cables: [...new Set((hardware.network?.adapters || []).filter((adapter) => adapter.link && (adapter.addresses || []).some((address) => privateKind(address) === 'cable')).map((adapter) => adapter.kind))],
                // Every home network it is on, even one it cannot pool on (a Public one), so the drawing shows its Wi-Fi. A
                // network is named by a short code of its house and subnet: two houses with the same subnet stay apart.
                homes: one.online ? homesOf(one) : [],
                reason: out?.reason || null,
                message: out?.message || null,
                publicNetworks: out?.publicNetworks || [],
                ...part(one.id)
            };
        }),
        networks: groups.map((group) => ({
            network: group.network,
            via: group.via,
            wired: group.wired,
            combined: group.combined,
            computers: group.computers.map(({ id, address, addresses, wired }) => ({ id, address, addresses, wired }))
        })),
        checks: linkSummary(linkChecks.get(String(userId)), new Set(computers.map((one) => one.id)), main?.id || null)
    };
    // A rented computer stands in the drawing too, apart and dimmed, so nobody wonders where it went. It is never in a
    // group, a check or an order: it is in a data centre, reachable only over the internet, and opens no door.
    const rented = (await ownDevices(userId)).filter((device) => device.rental).map((device) => {
        const hardware = effectiveHardware(device) || {};
        return {
            id: device.id, name: shownName(device), online: isOnline(device), form: 'server', platform: hardware.platform || null,
            gpuMemoryMb: hardware.gpuMemoryMb || 0, memoryMb: hardware.memoryMb || 0, cards: hardware.cards || [], cables: [], homes: [],
            reason: 'rented', message: RENTED_NOTE, publicNetworks: [], role: 'off', setup: null, progress: null, lending: false,
            reachable: null, through: [], over: null, detail: null, known: true, problems: []
        };
    });
    view.computers = [...view.computers, ...rented];
    return { ...view, scene: poolScene(view) };
};
const RENTED_NOTE = 'A rented computer runs models on its own and cannot pool with your computers: it is in a data centre, reachable only over the internet, which would make a pooled model very slow.';

// A pooled model: the person's main computer runs it with the lending computers' memory. The pool is a record of its
// own, so a chat can choose it like a computer; who is in it is worked out each time from the computers' parts.
// How much a pooled model may read. It is started with this much room, and the chat is told it, so it folds older
// messages and puts away old tool results before it would overflow (llama.cpp refuses a prompt past its context). It
// gets the larger one when every computer says what is free and the pool has the memory the extra room takes.
const POOL_CONTEXT = 16384;
const POOL_CONTEXT_MORE = 32768;
const POOL_PLAN_MS = 60 * 1000;
// What each main computer's pooled model was, or is about to be, started with; and the starts that failed with more.
const poolRooms = new Map();
const poolNarrow = new Set();
const poolRoomOf = (main, model) => (poolRooms.get(String(main))?.model === model ? poolRooms.get(String(main)).ctx : POOL_CONTEXT);
// The memory a model's conversation takes for that many tokens, kept at 8 bits, or null when its facts do not say.
export const conversationMb = (info, tokens) => {
    const of = (name) => Number(info?.[`${info?.['general.architecture']}.${name}`]);
    const heads = of('attention.head_count');
    const each = of('embedding_length') / heads;
    const bytes = of('block_count') * (of('attention.head_count_kv') || heads) * ((of('attention.key_length') || each) + (of('attention.value_length') || each)) * 1.0625;
    return bytes > 0 ? Math.ceil((bytes * tokens) / MB) : null;
};
const planPoolRoom = async (parts, model, shown, client) => {
    const main = String(parts.main.id);
    const held = poolRooms.get(main);
    const own = contextLength(shown) || POOL_CONTEXT;
    if (poolStateOf(main)?.running === model || poolStarts.has(main)) return Math.min(own, poolRoomOf(main, model));
    if (held?.model === model && !held.started && Date.now() - held.at < POOL_PLAN_MS) return Math.min(own, held.ctx);
    const extra = own > POOL_CONTEXT && !poolNarrow.has(`${main} ${model}`) ? conversationMb(shown?.model_info, Math.min(own, POOL_CONTEXT_MORE) - POOL_CONTEXT) : null;
    let ctx = POOL_CONTEXT;
    if (extra) {
        const sizeMb = ((await client.list().catch(() => ({ models: [] }))).models.find((one) => one.name === model)?.size || 0) / MB;
        const now = sizeMb ? await poolNow(parts) : null;
        if (now?.measured && fitPool({ sizeMb: sizeMb + extra / 1.1, parameters: 0 }, now.computers)?.fits) ctx = Math.min(own, POOL_CONTEXT_MORE);
    }
    poolRooms.set(main, { model, ctx, extra: ctx > POOL_CONTEXT ? extra : 0, at: Date.now() });
    return Math.min(own, ctx);
};
// The pool's computers as they are right now, the models a pooled one would replace counted as gone.
const poolNow = async (parts) => {
    const whole = parts.computers.map((one, at) => ({ ...one.hardware, runs: at === 0 }));
    const computers = await Promise.all([parts.main, ...parts.lenders].map(async (one, at) => {
        const loaded = queue.busyIn(one.id) ? [] : (await createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(one.id)).running().catch(() => ({ models: [] }))).models;
        return freeOf(one.id, whole[at], loaded);
    }));
    return { computers, measured: computers.every((one, at) => one !== whole[at]) };
};
// The desktop app ends a pooled model idle this long (its own POOL_IDLE_MS).
const POOL_IDLE_MS = 15 * 60 * 1000;
const poolRecord = (userId) => Device.findOneAndUpdate(
    { service: SERVICE, kind: 'pool', hostname: `${userId}:pool` },
    { $setOnInsert: { name: 'Pool', registeredBy: userId } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
);
// What a computer can give a pooled model, in MB: its graphics memory, or with none, its system memory, less its reserve.
// The main computer and the lending computers it reached, or null when no pool is ready.
const poolParts = async (userId) => {
    const computers = await poolComputers(userId);
    const { groups } = poolGroups(computers);
    const main = computers.find((one) => one.role === 'main' && one.online && !one.paused);
    if (!main) return null;
    const lenders = computers.filter((one) => one.role === 'lend' && one.state?.lending && reaches.get(one.id)?.reachable === true && reaches.get(one.id)?.main === main.id)
        .map((one) => ({ ...one, group: groupOf(groups, one.id, main.id) }))
        .filter((one) => (one.group || reaches.get(one.id).via?.length) && one.state.build === main.state?.build && (reaches.get(one.id).via?.length > 0 || one.state.addresses.includes(reaches.get(one.id).address)));
    if (lenders.length === 0) return null;
    const mainHardware = effectiveHardware(await Device.findById(main.id));
    const lenderHardware = await Promise.all(lenders.map(async (one) => effectiveHardware(await Device.findById(one.id))));
    // llama.cpp lists the lending computers before the main computer's own graphics, so the split follows that order.
    const split = [...lenderHardware.map((hardware) => Math.max(1, Math.round(poolShareMb(hardware) / 1024))), ...(mainHardware.gpuMemoryMb > 0 ? [Math.max(1, Math.round(poolShareMb(mainHardware) / 1024))] : [])];
    return {
        main,
        lenders,
        devices: [...lenderHardware, ...(mainHardware.gpuMemoryMb > 0 ? [mainHardware] : [])],
        computers: [{ name: main.name, hardware: mainHardware }, ...lenders.map((one, at) => ({ name: one.name, hardware: lenderHardware[at] }))],
        helpers: lenders.map((one) => hostPort(reaches.get(one.id).address, reaches.get(one.id).port || one.state.port)),
        split,
        name: [main, ...lenders].map((one) => one.name).join(' + '),
        hardware: {
            memoryMb: [mainHardware, ...lenderHardware].reduce((sum, hardware) => sum + (hardware.memoryMb || 0), 0),
            gpuMemoryMb: [mainHardware, ...lenderHardware].reduce((sum, hardware) => sum + (hardware.gpuMemoryMb || 0), 0)
        }
    };
};
// Starts the model on the main computer unless it already runs there the same way. One start per pool at a time.
const poolStarts = new Map();
const startPool = async (parts, model) => {
    const state = poolStateOf(parts.main.id);
    if (state?.running === model) return;
    if (!poolStarts.has(parts.main.id)) {
        // The model's real size, from the main computer's Ollama, decides the split. Lean settings shrink the conversation's
        // working memory so a share near a computer's limit does not crash its helper. Drafting with a small model is not
        // sent: measured on 2026-11-21 between zero-pc and zero m3 it gained nothing (the desktop app still accepts one).
        let installed = [];
        try {
            installed = (await createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(parts.main.id)).list()).models || [];
        } catch {
            installed = [];
        }
        const size = installed.find((one) => one.name === model)?.size || 0;
        // A model the pool cannot hold with this main computer is not started: it would only fail after minutes of loading.
        const sized = { sizeMb: size / (1024 * 1024), parameters: 0 };
        const fitWith = (runs) => fitPool(sized, parts.computers.map((one, at) => ({ ...one.hardware, runs: at === runs })));
        const fit = size ? fitWith(0) : null;
        if (fit && !fit.fits) {
            const better = parts.computers.findIndex((one, at) => at > 0 && fitWith(at).fits);
            const gb = (mb) => Math.round(mb / 1024);
            throw new OllamaError('POOL_FAILED', `${model} needs about ${gb(fit.memoryNeededMb)} GB, and with ${parts.computers[0].name} as the primary computer the pool gives ${gb(fit.memoryMb)} GB. ${better > 0 ? `Make ${parts.computers[better].name} the primary computer, which has system memory to spare, and download the model there.` : 'Pick a smaller model.'}`);
        }
        const plan = poolRooms.get(String(parts.main.id));
        const ctx = poolRoomOf(parts.main.id, model);
        poolRooms.set(String(parts.main.id), { model, ctx, extra: ctx > POOL_CONTEXT ? plan.extra : 0, started: true, at: Date.now() });
        const split = size ? poolSplit(parts.devices, memoryNeededMb({ sizeMb: size / (1024 * 1024) }) + (ctx > POOL_CONTEXT ? plan.extra : 0)) : [];
        const order = { type: 'pool', action: 'run', model, helpers: parts.helpers, split, ctx, lean: true };
        const start = Promise.all([parts.main, ...parts.lenders].map((one) => endLoaded(one.id)))
            .then(() => deviceGateway.query(parts.main.id, order, 35 * 60 * 1000))
            .then((answer) => {
                if (answer?.ready) return;
                // It may be the extra room that did not fit: the next start asks for less.
                if (ctx > POOL_CONTEXT) {
                    poolNarrow.add(`${parts.main.id} ${model}`);
                    poolRooms.delete(String(parts.main.id));
                }
                throw new OllamaError('POOL_FAILED', `${String(answer?.error || '').slice(0, 300)}${ctx > POOL_CONTEXT ? ' Send your message again: it will start with less room.' : ''}`);
            }, (error) => {
                throw error instanceof OllamaError && error.code === 'DEVICE_OFFLINE' ? error : new OllamaError('POOL_FAILED', 'The primary computer did not answer: update its desktop app.');
            })
            .finally(() => poolStarts.delete(parts.main.id));
        poolStarts.set(parts.main.id, start);
    }
    await poolStarts.get(parts.main.id);
};
const poolTarget = async (poolId) => {
    const pool = await Device.findOne({ _id: poolId, service: SERVICE, kind: 'pool' });
    return pool ? poolParts(pool.registeredBy) : null;
};
// Stands where the Ollama client stands: the models and their facts come from the main computer's Ollama, and a chat
// goes to the pooled model, started first when it is not running yet.
const poolClient = async (poolId) => {
    const parts = await poolTarget(poolId);
    if (!parts) return createOllamaClient(DEVICE_HOST, () => Promise.reject(new OllamaError('POOL_NOT_READY')));
    const main = createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(parts.main.id));
    const runner = createCloudClient({ id: 'pool', type: 'openai', base: `${DEVICE_HOST}/v1`, fetch: deviceGateway.fetcher(parts.main.id, 'pool') }, 'pool');
    return {
        ...main,
        show: async (name) => {
            const shown = await main.show(name);
            const own = Object.fromEntries(Object.entries(shown?.model_info || {}).filter(([key]) => !key.endsWith('.context_length')));
            return { ...shown, model_info: { ...own, 'pool.context_length': await planPoolRoom(parts, name, shown, main) } };
        },
        running: async () => ({ models: poolStateOf(parts.main.id)?.running ? [{ name: poolStateOf(parts.main.id).running }] : [] }),
        load: async (model) => startPool(parts, model),
        unload: async () => { deviceGateway.order(parts.main.id, { type: 'pool', action: 'stop' }); },
        chat: async (request, signal) => {
            // Stop ends the wait at once while the model is still starting; the start itself carries on for the next message.
            const stopped = new Promise((resolve, reject) => {
                const quit = () => reject(Object.assign(new Error('Stopped'), { name: 'AbortError' }));
                if (signal?.aborted) quit();
                signal?.addEventListener('abort', quit, { once: true });
            });
            stopped.catch(() => {});
            await Promise.race([startPool(parts, request.model), stopped]);
            return runner.chat(request, signal);
        }
    };
};
// The pool as the chat's computer picker shows it, when one is ready.
const presentPool = async (userId) => {
    const parts = await poolParts(userId);
    if (!parts) return null;
    const pool = await poolRecord(userId);
    const ollama = await readOllama(createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(parts.main.id)));
    return {
        id: pool.id, name: `Pool: ${parts.name}`, kind: 'pool', service: SERVICE, online: true, lastSeenAt: new Date(), hardware: parts.hardware, detected: null,
        overrides: {}, paused: false, edited: false, ollama
    };
};

export const listPools = asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, ...await presentPools(req.user.id) });
});

// A network check on demand: every connected computer is read again (a laptop may have changed network or cable),
// each one is told its part again, and every lending computer is checked again by the one that runs the model.
// Pooling checks itself: when one of a person's computers comes online, goes offline, reports another network or
// changes its part, the checks between their computers run again a few seconds later (changes close together make one
// run) and their pages are told, so the drawing follows the cables with no button. Off in the suite unless a test asks.
let poolRecheckMs = process.env.NODE_ENV === 'test' ? 0 : 3000;
export const setPoolRecheck = (ms) => { poolRecheckMs = ms; };
const rechecks = new Map();
const recheckPools = (userId) => {
    if (!userId || !poolRecheckMs) return;
    const key = String(userId);
    clearTimeout(rechecks.get(key));
    const timer = setTimeout(async () => {
        rechecks.delete(key);
        try {
            // The checks first, since the routes follow from them; then each computer is told its part; then the probes.
            await checkLinks(key);
            await syncPools(key);
            const own = (await ownDevices(key)).filter((device) => deviceGateway.isOnline(device.id));
            await Promise.all(own.map((device) => checkReach(device.id).catch(() => undefined)));
            getNotificationService().sendToUser(key, { type: 'pools:changed', data: {} });
        } catch (error) {
            logger.warn('[Pool] The connections could not be checked again', { userId: key, reason: error.message });
        }
    }, poolRecheckMs);
    timer.unref?.();
    rechecks.set(key, timer);
};
const recheckPoolsOf = async (deviceId) => {
    const device = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion' }).select('registeredBy').catch(() => null);
    recheckPools(device?.registeredBy);
};

export const checkPools = asyncHandler(async (req, res) => {
    const own = (await ownDevices(req.user.id)).filter((device) => deviceGateway.isOnline(device.id));
    await Promise.all(own.map(async (device) => {
        try {
            const hardware = await deviceGateway.ask(device.id, 'hardware');
            if (hardware && typeof hardware === 'object') await Device.updateOne({ _id: device.id, service: SERVICE, kind: 'companion' }, { hardware });
        } catch {
            // A computer that does not answer keeps the details it last gave.
        }
    }));
    await checkLinks(req.user.id).catch((error) => logger.warn('[Pool] The connections could not be checked', { reason: error.message }));
    await syncPools(req.user.id);
    await Promise.all(own.map((device) => checkReach(device.id).catch(() => undefined)));
    res.status(200).json({ success: true, checkedAt: new Date(), ...await presentPools(req.user.id) });
});

export const setPoolRole = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device || device.kind !== 'companion') {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    const { role } = req.body;
    if (device.rental && role !== 'off') {
        return res.status(400).json({ success: false, code: 'RENTED_NOT_POOLED', message: 'A rented computer cannot be part of a pool.' });
    }
    // One primary computer at a time: the one it replaces lends its memory instead, so choosing another swaps them.
    if (role === 'main') await Device.updateMany({ service: SERVICE, kind: 'companion', registeredBy: req.user.id, poolRole: 'main', _id: { $ne: device._id } }, { poolRole: 'lend' });
    device.poolRole = role;
    await device.save();
    await syncPools(req.user.id);
    getNotificationService().sendToUser(String(req.user.id), { type: 'device:changed', data: { deviceId: device.id, online: deviceGateway.isOnline(device.id) } });
    logger.info('[Pool] Pooling part changed', { deviceId: device.id, userId: req.user.id, role });
    recheckPools(req.user.id);
    res.status(200).json({ success: true, ...await presentPools(req.user.id) });
});

export const pauseDevice = setPaused(true);
export const resumeDevice = setPaused(false);

export const connectDevice = (ws, req) => deviceGateway.handleConnection(ws, async (hello) => {
    if (!mongoose.isValidObjectId(hello.deviceId) || typeof hello.key !== 'string') return null;
    const device = await Device.findOne({ _id: hello.deviceId, service: SERVICE, kind: 'companion' }).select('+keyHash');
    if (!device?.keyHash) return null;
    const given = Buffer.from(hashKey(hello.key));
    const kept = Buffer.from(device.keyHash);
    if (given.length !== kept.length || !crypto.timingSafeEqual(given, kept)) return null;
    device.lastSeenAt = new Date();
    await device.save();
    return device.id;
}, req);

const announceDevice = (online) => async (deviceId, hello, replaced = false) => {
    // A computer that reconnects while still counted as online has not changed, so nobody is told.
    if (replaced) return;
    try {
        const device = await Device.findOne({ _id: deviceId, service: SERVICE });
        if (!device?.registeredBy) return;
        if (!online) await Device.updateOne({ _id: deviceId }, { lastSeenAt: new Date() });
        getNotificationService().sendToUser(String(device.registeredBy), { type: 'device:changed', data: { deviceId: String(deviceId), online } });
    } catch (error) {
        logger.warn('[Device] Could not announce a device change', { deviceId, error: error.message });
    }
};
deviceGateway.on('online', announceDevice(true));
deviceGateway.on('online', (deviceId) => {
    downloads.resumeFor(deviceId).catch((error) => logger.warn('[Downloads] Could not resume downloads for a returning computer', { deviceId: String(deviceId), error: error.message }));
});
// A computer's details are read again whenever it connects: a laptop may have changed network since.
deviceGateway.on('online', async (deviceId, hello, replaced) => {
    if (replaced) return;
    try {
        const hardware = await deviceGateway.ask(deviceId, 'hardware');
        if (hardware && typeof hardware === 'object') await Device.updateOne({ _id: deviceId, service: SERVICE, kind: 'companion' }, { hardware });
    } catch {
        // An app that does not answer keeps the details it last gave.
    }
    await syncPoolsOf(deviceId);
    // Told again once its details are in, so a page that read it on connecting reads its network too.
    announceDevice(true)(deviceId);
    await recheckPoolsOf(deviceId);
});
deviceGateway.on('offline', announceDevice(false));
deviceGateway.on('offline', (deviceId) => { recheckPoolsOf(deviceId); });
// Why each link closed, so a computer that keeps dropping can be explained.
deviceGateway.on('closed', (deviceId, about) => logger.info('[Device] A link closed', { deviceId: String(deviceId), ...about, keep: true }));
// A computer whose link drops usually returns in seconds and keeps its part in a pool for two minutes (its desktop app
// does the same), so the others are only told it has gone if it is still away then.
const POOL_GRACE_MS = process.env.NODE_ENV === 'test' ? 0 : 2 * 60 * 1000;
deviceGateway.on('offline', (deviceId) => {
    reaches.delete(String(deviceId));
    if (POOL_GRACE_MS === 0) return syncPoolsOf(deviceId);
    setTimeout(() => { if (!deviceGateway.isOnline(deviceId)) syncPoolsOf(deviceId); }, POOL_GRACE_MS).unref();
    return undefined;
});
// A computer whose network changed (a cable in or out, another Wi-Fi) says so, and its pools are worked out again.
deviceGateway.on('network', async (deviceId, network) => {
    const clean = { addresses: network.addresses.filter((entry) => entry && typeof entry.address === 'string').map((entry) => ({
        address: String(entry.address).slice(0, 45), prefix: Number(entry.prefix) || 24, interface: String(entry.interface || '').slice(0, 60),
        wired: Boolean(entry.wired), ...(['public', 'private', 'domain'].includes(entry.category) ? { category: entry.category } : {})
    })) };
    if (Array.isArray(network.adapters)) {
        clean.adapters = network.adapters.filter((entry) => entry && typeof entry.name === 'string').slice(0, 12).map((entry) => ({
            name: entry.name.slice(0, 60), kind: ['wifi', 'ethernet', 'thunderbolt'].includes(entry.kind) ? entry.kind : 'ethernet', link: Boolean(entry.link),
            addresses: (Array.isArray(entry.addresses) ? entry.addresses : []).filter((address) => typeof address === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(address)).slice(0, 4),
            local6: Boolean(entry.local6), internet: Boolean(entry.internet), ...(['public', 'private', 'domain'].includes(entry.category) ? { category: entry.category } : {})
        }));
    }
    if (Array.isArray(network.links)) {
        clean.links = network.links.filter((entry) => entry && /^fe80:[0-9a-f:]+$/i.test(String(entry.address)) && String(entry.address).length <= 45).slice(0, 8)
            .map((entry) => ({ address: String(entry.address).toLowerCase(), interface: String(entry.interface || '').slice(0, 60) }));
    }
    await Device.updateOne({ _id: deviceId, service: SERVICE, kind: 'companion' }, { $set: { 'hardware.network': clean } }).catch(() => {});
    await syncPoolsOf(deviceId);
    announceDevice(true)(deviceId);
    await recheckPoolsOf(deviceId);
});
// Whatever a computer says about its part in a pool, and what its main computer found, is shown to its person at once.
deviceGateway.on('pool', async (deviceId, state) => {
    // An app that says another part than the one chosen has started again, perhaps before its old link was seen to
    // close, and has not been told: it is told now.
    const saved = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion' }).select('poolRole').catch(() => null);
    if (saved && state?.role && state.role !== (saved.poolRole || 'off')) await syncPoolsOf(deviceId);
    await checkReach(deviceId).catch((error) => logger.warn('[Pool] Could not check a lending computer', { deviceId: String(deviceId), error: error.message }));
    announceDevice(true)(deviceId);
});
// Signing out of the desktop app takes that computer off the account.
deviceGateway.on('goodbye', async (deviceId) => {
    try {
        await endReplies(repliesOn(deviceId));
        const device = await Device.findOneAndDelete({ _id: deviceId, service: SERVICE, kind: 'companion' });
        if (device?.registeredBy) getNotificationService().sendToUser(String(device.registeredBy), { type: 'device:changed', data: { deviceId: String(deviceId), online: false } });
    } catch (error) {
        logger.warn('[Device] Could not remove a device that signed out', { deviceId, error: error.message });
    }
});

export const readSettings = asyncHandler(async (req, res) => {
    const settings = await getSettings();
    res.status(200).json({ success: true, settings: presentSettings(settings), permissions: { manage: canManage(req) } });
});

export const updateSettings = asyncHandler(async (req, res) => {
    const settings = await getSettings();
    for (const key of ['ollamaBaseUrl', 'defaultModel']) {
        if (key in req.body) settings[key] = req.body[key] || null;
    }
    for (const key of ['maxConcurrentGenerations', 'keepAliveMinutes']) {
        if (key in req.body) settings[key] = req.body[key];
    }
    settings.updatedBy = req.user.id;
    await settings.save();
    logger.info('[Settings] Settings updated', { userId: req.user.id, fields: Object.keys(req.body) });

    res.status(200).json({ success: true, settings: presentSettings(settings) });
});

export const testConnection = asyncHandler(async (req, res) => {
    const status = await createOllamaClient(req.body.ollamaBaseUrl).status();
    if (!status.available) {
        return sendOllamaError(res, new OllamaError('OLLAMA_DOWN'));
    }
    res.status(200).json({ success: true, ollama: status });
});

export const getSetupStatus = asyncHandler(async (req, res) => {
    const target = currentTarget();
    // An online service is not a computer: it counts as ready, and its own state is shown on the Models page.
    if (target.kind === 'cloud') {
        return res.status(200).json({ success: true, ready: target.id, account: { available: true }, ollama: { available: true, version: null, modelCount: 0 }, device: null, steps: { ollama: true, device: true, model: true } });
    }
    const device = await getCurrentDevice();
    const reachable = Boolean(device) && isOnline(device);
    const ollama = reachable ? await readOllama(await getOllama()) : UNREACHED;
    const problem = !device ? 'NO_DEVICE' : device.paused ? 'DEVICE_PAUSED' : !reachable ? 'DEVICE_OFFLINE' : 'OLLAMA_DOWN';

    // Any of the person's computers will do, so the others are asked before anything is called a problem.
    let ready = ollama.available ? device.id : null;
    let count = device ? 1 : 0;
    if (!ready) {
        const local = localEnabled() ? await getLocalDevice() : null;
        const others = [...(local ? [local] : []), ...await ownDevices(req.user.id)].filter((other) => other.id !== device?.id);
        count += others.length;
        const answers = await Promise.all(others.map((other) => Promise.resolve(ollamaOf(other)).catch(() => UNREACHED)));
        ready = others[answers.findIndex((answer) => answer.available)]?.id || null;
    }

    res.status(200).json({
        success: true,
        ready,
        account: ready ? { available: true } : { available: false, ...new OllamaError(count > 1 ? 'NOTHING_READY' : problem).toJSON() },
        ollama: ollama.available
            ? ollama
            : { ...ollama, ...new OllamaError(problem).toJSON() },
        device: device ? { id: device.id, name: shownName(device), kind: target.kind, detected: Boolean(device.hardware) } : null,
        steps: {
            ollama: ollama.available,
            device: Boolean(device?.hardware),
            model: ollama.modelCount > 0
        }
    });
});

const contextLength = (shown) => {
    const info = shown?.model_info || {};
    const key = Object.keys(info).find((name) => name.endsWith('.context_length'));
    return key ? info[key] : null;
};

// A model's details only change when the model itself does, so they are asked for once per computer and version.
const shownModels = new Map();
const showOnce = async (ollama, model) => {
    const key = `${currentLane()}|${model.name}|${model.digest || model.modified_at || ''}`;
    if (shownModels.has(key)) return shownModels.get(key);
    const shown = await ollama.show(model.name);
    if (shownModels.size >= 500) shownModels.delete(shownModels.keys().next().value);
    shownModels.set(key, shown);
    return shown;
};

const describeInstalled = async (ollama, model, personalByName) => {
    let shown = null;
    try {
        shown = await showOnce(ollama, model);
    } catch {
        shown = null;
    }
    const known = knownModels.get(model.name);
    const friendly = friendlyName(model.name);
    const personal = personalByName.get(model.name) || personalByName.get(model.name.replace(/:latest$/, ''));

    return {
        name: model.name,
        displayName: personal?.displayName || known?.name || friendly,
        description: known?.description || null,
        sizeBytes: model.size || 0,
        family: model.details?.family || null,
        parameterSize: model.details?.parameter_size || null,
        quantization: model.details?.quantization_level || null,
        contextLength: contextLength(shown),
        capabilities: shown?.capabilities || known?.capabilities || [],
        modifiedAt: model.modified_at || null,
        personal: Boolean(personal),
        basedOn: personal?.from || null,
        system: personal ? personal.system || '' : null,
        parameters: personal ? personal.parameters || {} : null
    };
};

// The models of an online provider, in the same shape as the models on a computer so the picker needs no second path.
const listOnlineModels = async (req, res) => {
    const provider = await Provider.findOne({ _id: currentTarget().id, service: SERVICE });
    const models = (provider?.models || []).map((model) => ({
        name: model.name, displayName: model.title || knownModels.get(model.name.replace(/[-:]cloud$/i, ''))?.name || cloudTitle(model.name), description: '', sizeBytes: 0, family: null, parameterSize: null, quantization: null,
        contextLength: model.contextLength || null, capabilities: ['completion', ...(model.tools === false ? [] : ['tools']), ...(model.vision ? ['vision'] : [])], modifiedAt: null, personal: false,
        fit: { verdict: 'cloud', label: 'Online', fits: true }, ready: true, canChat: true, usedBy: [],
        // Cloud's models carry what the person pays, in dollars per million tokens read and written.
        ...(provider.kind === CLOUD_SERVICE.id ? { price: { input: cloudPrice(model.costIn), output: cloudPrice(model.costOut) } } : {})
    }));
    res.status(200).json({ success: true, device: currentTarget().id || null, ollamaAvailable: provider?.health === 'healthy', ollamaVersion: null, webSearch: false, models, disk: { usedByModelsMb: 0, freeMb: 0, totalMb: 0 }, online: true, permissions: { manage: false } });
};

export const listModels = asyncHandler(async (req, res) => {
    if (currentTarget().kind === 'cloud') return listOnlineModels(req, res);
    const ollama = await getOllama();
    const status = await ollama.status();
    const disk = await diskNow();

    if (!status.available) {
        return res.status(200).json({
            success: true,
            device: currentTarget().id || null,
            ollamaAvailable: false,
            ollamaVersion: null,
            webSearch: webSearchReady(),
            models: [],
            disk: { usedByModelsMb: 0, freeMb: disk.diskFreeMb, totalMb: disk.diskTotalMb },
            permissions: { manage: canManage(req) }
        });
    }

    const { models: installed } = await ollama.list();
    const personal = await PersonalModel.find({ service: SERVICE });
    const personalByName = new Map(personal.map((entry) => [entry.name, entry]));

    const models = await Promise.all(installed.map((model) => describeInstalled(ollama, model, personalByName)));
    const hardware = effectiveHardware(await getCurrentDevice());
    let loaded = new Set();
    try {
        loaded = new Set((await ollama.running()).models.map((model) => model.name));
    } catch {
        loaded = new Set();
    }
    const pooledHere = currentTarget().id ? await poolFor(req.user.id, currentTarget().id) : null;
    for (const model of models) {
        const sized = knownModels.get(model.name) || { sizeMb: model.sizeBytes / MB, parameters: parseFloat(model.parameterSize) || 0 };
        const fit = fitModel(sized, hardware);
        model.fit = { verdict: fit.verdict, label: fit.label, fits: fit.fits, memoryNeededMb: fit.memoryNeededMb, place: fit.place };
        const together = pooledHere ? fitPool(sized, pooledHere.hardware) : null;
        if (together?.fits) model.pooled = { names: pooledHere.names, place: together.place };
        model.ready = loaded.has(model.name);
        model.canChat = !model.capabilities.includes('embedding') || model.capabilities.includes('completion');
        model.usedBy = personal.filter((entry) => entry.from === model.name).map((entry) => entry.displayName);
    }
    models.sort((a, b) => a.displayName.localeCompare(b.displayName));

    res.status(200).json({
        success: true,
        device: currentTarget().id || null,
        ollamaAvailable: true,
        ollamaVersion: status.version,
        webSearch: webSearchReady(),
        models,
        disk: {
            usedByModelsMb: Math.round(models.reduce((sum, model) => sum + model.sizeBytes, 0) / MB),
            freeMb: disk.diskFreeMb,
            totalMb: disk.diskTotalMb
        },
        permissions: { manage: canManage(req) }
    });
});

export const listRunning = asyncHandler(async (req, res) => {
    const ollama = await getOllama();
    try {
        const { models } = await ollama.running();
        res.status(200).json({
            success: true,
            models: models.map((model) => {
                const size = model.size || 0;
                const onGpu = model.size_vram || 0;
                const gpuPercent = size > 0 ? Math.min(100, Math.round((onGpu / size) * 100)) : 0;
                return {
                    name: model.name,
                    displayName: knownModels.get(model.name)?.name || friendlyName(model.name),
                    sizeBytes: size,
                    gpuBytes: onGpu,
                    gpuPercent,
                    healthy: gpuPercent >= 100,
                    expiresAt: model.expires_at || null
                };
            }),
            permissions: { manage: canManage(req) }
        });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

export const showModel = asyncHandler(async (req, res) => {
    const ollama = await getOllama();
    try {
        const shown = await ollama.show(req.body.name);
        res.status(200).json({
            success: true,
            model: {
                name: req.body.name,
                definition: shown.modelfile || '',
                parameters: shown.parameters || '',
                template: shown.template || '',
                system: shown.system || '',
                capabilities: shown.capabilities || [],
                contextLength: contextLength(shown),
                details: shown.details || {}
            }
        });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

export const deleteModel = asyncHandler(async (req, res) => {
    const ollama = await getOllama();
    try {
        await endReplies(repliesOn(currentTarget()?.id, req.body.name), { wait: 3000 });
        // A loaded model holds its file open, and its disk space is not freed until it lets go, so it is unloaded first
        // and given a moment to leave. Only when loaded: asking to unload a model that is not loaded loads it.
        const loaded = async () => ((await ollama.running().catch(() => null))?.models || []).some((model) => [model.name, model.model].includes(req.body.name) || model.name === `${req.body.name}:latest`);
        if (await loaded()) {
            await ollama.unload(req.body.name).catch(() => {});
            for (let tries = 0; tries < 20 && await loaded(); tries++) await new Promise((done) => setTimeout(done, 500));
        }
        await ollama.remove(req.body.name);
    } catch (error) {
        return sendOllamaError(res, error);
    }
    await PersonalModel.deleteOne({ service: SERVICE, name: req.body.name.replace(/:latest$/, '') });
    logger.info('[Models] Model deleted', { model: req.body.name, userId: req.user.id });
    res.status(200).json({ success: true, message: 'Model removed from this device.' });
});

export const unloadModel = asyncHandler(async (req, res) => {
    const ollama = await getOllama();
    try {
        await ollama.unload(req.body.name);
    } catch (error) {
        return sendOllamaError(res, error);
    }
    logger.info('[Models] Model unloaded', { model: req.body.name, userId: req.user.id });
    res.status(200).json({ success: true, message: 'Model removed from memory.' });
});

export const createModel = asyncHandler(async (req, res) => {
    const { name, displayName, from, system = '', template = '', parameters = {} } = req.body;
    const ollama = await getOllama();

    try {
        const { models: installed } = await ollama.list();
        const names = new Set(installed.flatMap((model) => [model.name, model.name.replace(/:latest$/, '')]));
        if (names.has(name)) {
            return res.status(409).json({ success: false, message: 'A model with this name already exists. Choose another name.' });
        }
        if (!names.has(from)) {
            return sendOllamaError(res, new OllamaError('MODEL_MISSING'));
        }

        const request = { model: name, from, stream: false };
        if (system) request.system = system;
        if (template) request.template = template;
        if (Object.keys(parameters).length > 0) request.parameters = parameters;
        await ollama.create(request);
    } catch (error) {
        return sendOllamaError(res, error);
    }

    const record = await PersonalModel.findOneAndUpdate(
        { service: SERVICE, name },
        { displayName, from, system, parameters, createdBy: req.user.id },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    logger.info('[Models] Personal model created', { model: name, from, userId: req.user.id });
    res.status(201).json({ success: true, model: { name: record.name, displayName: record.displayName, basedOn: record.from } });
});

export const updateModel = asyncHandler(async (req, res) => {
    const name = req.body.name.replace(/:latest$/, '');
    const record = await PersonalModel.findOne({ service: SERVICE, name });
    if (!record) return res.status(404).json({ success: false, message: 'This is not one of your own models.' });
    const displayName = req.body.displayName ?? record.displayName;
    const from = req.body.from ?? record.from;
    const system = req.body.system ?? record.system;
    const parameters = req.body.parameters ?? record.parameters ?? {};

    try {
        const ollama = await getOllama();
        const { models: installed } = await ollama.list();
        const names = new Set(installed.flatMap((model) => [model.name, model.name.replace(/:latest$/, '')]));
        if (!names.has(from) || from.replace(/:latest$/, '') === name) return sendOllamaError(res, new OllamaError('MODEL_MISSING'));
        const request = { model: name, from, stream: false };
        if (system) request.system = system;
        if (Object.keys(parameters).length > 0) request.parameters = parameters;
        await ollama.create(request);
    } catch (error) {
        return sendOllamaError(res, error);
    }

    Object.assign(record, { displayName, from, system, parameters });
    record.markModified('parameters');
    await record.save();
    logger.info('[Models] Personal model updated', { model: name, from, userId: req.user.id });
    res.status(200).json({ success: true, model: { name: record.name, displayName, basedOn: from, system, parameters } });
});

// One model looked up in the library by its Ollama name, with its exact size, whether or not the list was opened first.
const findModel = async (tag) => {
    if (knownModels.has(tag)) return knownModels.get(tag);
    try {
        const base = String(tag).split(':')[0];
        const model = (await libraryModels()).find((entry) => entry.name === base);
        if (!model) return null;
        await loadLibrarySizes([base]);
        const found = libraryEntries([model]).find((entry) => entry.tag === tag && !entry.cloudOnly) || null;
        if (found) knownModels.set(tag, found);
        return found;
    } catch {
        return null;
    }
};

export const startDownload = asyncHandler(async (req, res) => {
    const known = await findModel(req.body.name);
    try {
        if (known) {
            const current = await getCurrentDevice();
            const hardware = effectiveHardware(current);
            const fit = fitModel(known, hardware);
            // Too large for this computer alone is still fine when it fits the pool this computer runs.
            const pooled = !fit.fits && current ? await poolFor(req.user.id, current.id) : null;
            const fitsPool = Boolean(pooled?.here && fitPool(known, pooled.hardware)?.fits);
            if (!fit.fits && !fitsPool) {
                const error = new OllamaError('MODEL_TOO_LARGE');
                error.detail = `${known.name} needs about ${Math.ceil(fit.memoryNeededMb / 1024)} GB of memory. This device has ${Math.floor((hardware.gpuMemoryMb || 0) / 1024)} GB of graphics memory and ${Math.floor((hardware.memoryMb || 0) / 1024)} GB of system memory.`;
                return res.status(error.status).json({ success: false, ...error.toJSON(), message: error.detail });
            }
        }
        const job = await downloads.enqueue({
            model: req.body.name,
            userId: req.user.id,
            sizeHintMb: known?.sizeMb || (/^hf\.co\//i.test(req.body.name) ? await hubSizeMb(req.body.name) : (await librarySizes(String(req.body.name).split(':')[0])).get(String(req.body.name).split(':')[1] || 'latest')) || null
        });
        res.status(202).json({ success: true, download: job });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

export const listDownloads = asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, downloads: await downloads.list(), permissions: { manage: canManage(req) } });
});

export const changeDownload = asyncHandler(async (req, res) => {
    const job = await downloads.stop(req.body.id, req.body.action);
    if (!job) return res.status(404).json({ success: false, message: 'Download not found' });
    res.status(200).json({ success: true, download: job });
});

export const streamDownloads = asyncHandler(async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    res.status(200).set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();

    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', await downloads.list());

    const watched = currentTarget().id;
    const onProgress = (job) => { if (job.device === watched) send('progress', job); };
    downloads.on('progress', onProgress);
    const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 15000);

    req.on('close', () => {
        clearInterval(keepAlive);
        downloads.off('progress', onProgress);
    });
});

const installedNames = async () => {
    try {
        const ollama = await getOllama();
        const { models } = await ollama.list();
        return new Set(models.map((model) => model.name));
    } catch {
        return new Set();
    }
};

export const getPublicCatalogue = asyncHandler(async (req, res) => {
    const { memoryMb, gpuMemoryMb } = req.query;
    const hasSpecs = memoryMb !== undefined;
    const hardware = { memoryMb: Number(memoryMb) || 0, gpuMemoryMb: Number(gpuMemoryMb) || 0, gpuShared: req.query.shared === true || req.query.shared === 'true' };
    let live;
    try {
        live = await liveCatalogue(req.query, hasSpecs ? hardware : null);
    } catch (error) {
        return sendOllamaError(res, error);
    }

    res.status(200).json({
        success: true,
        source: 'ollama.com',
        query: live.query,
        near: live.near,
        page: live.page,
        size: live.size,
        paged: live.paged,
        more: live.more,
        total: live.total,
        library: live.library,
        fitting: live.fitting,
        hardware: hasSpecs ? hardware : null,
        reserved: { gpuMemoryMb: GPU_HEADROOM_MB, memoryMb: RAM_RESERVE_MB },
        notes: hasSpecs ? fitNotes(live.local, hardware) : [],
        models: live.entries.map((entry) => {
            if (!hasSpecs || entry.fit?.fits !== false || entry.cloudOnly) return entry;
            const copies = [2, 3].find((count) => fitPool(entry, Array(count).fill(hardware))?.fits);
            return copies ? { ...entry, pool: { copies } } : entry;
        })
    });
});

// The computers a person could pool with this one: those sharing its network (or, when it shares none, the first group).
const poolFor = async (userId, deviceId) => {
    try {
        const computers = await poolComputers(userId);
        const { groups } = poolGroups(computers);
        // Only a pool this computer belongs to: one it is grouped in now, or one it has a part in while that pool is off.
        const group = groups.find((one) => one.computers.some((entry) => entry.id === String(deviceId)));
        if (!group) {
            const setUp = computers.filter((entry) => entry.role !== 'off');
            if (setUp.length < 2 || !setUp.some((entry) => entry.id === String(deviceId))) return null;
            const left = poolGroups(computers).left.filter((one) => setUp.some((entry) => entry.id === one.id));
            const hardware = await Promise.all(setUp.map(async (entry) => ({ ...effectiveHardware(await Device.findById(entry.id)), runs: entry.role === 'main' })));
            const main = setUp.find((entry) => entry.role === 'main') || null;
            return {
                names: setUp.map((entry) => entry.name).join(' + '),
                hardware,
                main: main?.name || null,
                here: main ? main.id === String(deviceId) : setUp.some((entry) => entry.id === String(deviceId)),
                off: left.map((one) => `${one.name}: ${one.message}`).join(' ') || 'Your pooling computers cannot reach each other right now.'
            };
        }
        // A pooled model runs from the file on the main computer, so that is where it is downloaded.
        const main = computers.find((entry) => entry.role === 'main' && group.computers.some((one) => one.id === entry.id)) || null;
        const hardware = await Promise.all(group.computers.map(async (entry) => ({ ...effectiveHardware(await Device.findById(entry.id)), runs: entry.id === main?.id })));
        return { names: group.computers.map((entry) => entry.name).join(' + '), hardware, main: main?.name || null, here: main ? main.id === String(deviceId) : group.computers.some((one) => one.id === String(deviceId)) };
    } catch {
        return null;
    }
};

// What a computer adds to each model of the list: whether it is there already, fits its disk and fits its pool.
const onDevice = async (req, device, entries) => {
    const installed = await installedNames();
    const disk = await diskNow();
    const pooled = await poolFor(req.user.id, device.id);
    return {
        freeDiskMb: disk.diskFreeMb,
        models: entries.map((entry) => ({
            ...entry,
            ...(pooled && !entry.cloudOnly && fitPool(entry, pooled.hardware)?.fits ? { pooled: { names: pooled.names, place: fitPool(entry, pooled.hardware).place } } : {}),
            ...(pooled && entry.fit?.fits === false && fitPool(entry, pooled.hardware)?.fits ? { pool: { names: pooled.names, memoryMb: fitPool(entry, pooled.hardware).memoryMb, main: pooled.main, here: pooled.here, ...(pooled.off ? { off: pooled.off } : {}) } } : {}),
            installed: installed.has(entry.tag),
            fitsDisk: disk.diskFreeMb === null ? true : entry.sizeMb <= disk.diskFreeMb
        }))
    };
};

// The few models recommended for a computer, chosen from the whole library: no search or filter changes them.
export const getDeviceRecommended = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device) {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    deviceScope.enterWith(targetOf(device));
    let live;
    try {
        live = await liveCatalogue({ size: 4 }, effectiveHardware(device));
    } catch (error) {
        return sendOllamaError(res, error);
    }
    const { models } = await onDevice(req, device, live.entries.filter((entry) => entry.pick));
    res.status(200).json({ success: true, models });
});

export const getDeviceCatalogue = asyncHandler(async (req, res) => {
    const device = await allowedDevice(req, req.params.id);
    if (!device) {
        return res.status(404).json({ success: false, message: 'Device not found' });
    }
    deviceScope.enterWith(targetOf(device));
    const hardware = effectiveHardware(device);
    let live;
    try {
        live = await liveCatalogue(req.query, hardware, { picks: false, downloadable: true });
    } catch (error) {
        return sendOllamaError(res, error);
    }
    const { freeDiskMb, models } = await onDevice(req, device, live.entries);

    res.status(200).json({
        success: true,
        source: 'ollama.com',
        query: live.query,
        near: live.near,
        page: live.page,
        size: live.size,
        paged: live.paged,
        more: live.more,
        total: live.total,
        limit: live.limit,
        further: live.further,
        hubDown: live.hubDown,
        library: live.library,
        fitting: live.fitting,
        hardware,
        freeDiskMb,
        models,
        permissions: { manage: canManage(req) }
    });
});

// A reply that opens a skill, reads four of its files, builds and then mends what it built needs eight on its own.
// A reply has no limit on how many tools it uses or how long it runs: only Stop ends it early. A model that runs out
// of room is asked to go on from where it stopped.
const CARRY_ON = 'You ran out of room in the middle of your reply. Go on from exactly where you stopped, without repeating anything you already wrote.';
// A weaker model often ends a short reply by saying what it will do ("I will create a figure…", "Let me open both skills")
// and stops there, having done none of it. Such a reply is sent back once.
// A reply with nothing in it, or nothing but a call written as text, is asked for once more (round 1 of Stage 6B: empty
// replies from six models; call text shown to the person from seven).
export const DRAW_ASKED = /\b(?:diagram|flow ?chart|mind ?map|org(?:ani[sz]ation(?:al)?)? chart|tree view|as a tree|(?:folder|directory|file) (?:tree|structure))/i;
const DRAW_IT = 'The user asked for a drawing, and your reply did not draw one. Write your answer again with the drawing in it as a component block (a Flow for steps or a process, a TreeView for a tree, Data for a table), read its page with open_component if you need to, and keep your words short around it. Not text art, Mermaid or a file to save.';
// Nothing a person could read: Mistral Nemo sometimes answers with a lone zero-width space.
export const blankText = (text) => !String(text ?? '').replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '');
const EMPTY_REPLY = 'Your reply was empty: nothing reached the user. Write your answer now, in the reply itself.';
const CALL_AS_TEXT = 'Your reply was a function call written as text, which could not be run, so the user saw nothing. Answer the user now in plain words. To use a function, call it; never write it out.';
const DO_IT_NOW = 'Your reply ended by saying what you will do, without doing it. Do it now: call the function that does it (open_skill opens a skill), and do not describe the plan again.';
// A reply that only promises work: a promise naming real work (draw, build, search, run…) near its end, with no question
// back to the person. A greeting ("I'll be glad to help, what would you like?") is no promise, so it is never sent back.
const PROMISE = /\b(?:I will|I'll|I am going to|I'm going to|let me|I shall)\s+(?:now\s+|first\s+|quickly\s+)?(?:open|create|make|draw|build|write|generate|render|search|look\s+up|find|run|use|call|show|put\s+together|prepare|calculate|compute|check|fetch|read|start|design|sketch|plot|chart|code|draft|compose)\b/i;
export const promisedOnly = (text) => {
    const said = String(text ?? '');
    if (said.length > 3000 || /```component\b/.test(said)) return false;
    const tail = said.replace(/```[\s\S]*?(?:```|$)/g, ' ').trim().slice(-400);
    if (/\?\s*$/.test(tail)) return false;
    return PROMISE.test(tail) && !/let me know|if you(?:'d| would) like|I'll be (?:happy|glad)/i.test(tail);
};
// A model that has lost its way writes the same lines or sentences over and over until it runs out of room (round 1 of
// Stage 6B: llama3.2 3B for minutes at a time). The tail of what it writes is checked as it comes: a stretch of at least
// 30 characters with words in it, written four times in a row, ends the step and keeps the first of them.
const LOOP_CHECK_CHARS = 400;
const LOOP_TAIL = 1800;
export const runawayAt = (text) => {
    const source = String(text ?? '');
    const start = Math.max(0, source.length - LOOP_TAIL);
    // A short line with words in it written twenty times over is a loop too, however few letters it has.
    const line = source.slice(start).match(/(^|\n)([^\n]*[A-Za-z]{3}[^\n]*\n)\2{19,}([^\n]*)$/);
    if (line && line[2].startsWith(line[3])) {
        let at = start + line.index + line[1].length;
        while (at >= line[2].length && source.slice(at - line[2].length, at) === line[2]) at -= line[2].length;
        return at + line[2].length;
    }
    const found = source.slice(start).match(/([\s\S]{30,400}?)\1{3,}([\s\S]*)$/);
    if (!found || !found[1].startsWith(found[2]) || !/[a-z]{3}/i.test(found[1]) || new Set(found[1]).size < 8) return -1;
    // Where one copy ends and the next begins is ambiguous: a sentence's closing marks stay with the first.
    const cut = start + found.index + found[1].length;
    return cut + (source.slice(cut, cut + 3).match(/^[.!?)\]"']*/)?.[0].length || 0);
};
const SEARCH_CONTEXT = 16384;
const SEARCH_TOOLS = [
    {
        type: 'function',
        function: {
            name: 'web_search',
            description: 'Search the web. Returns the title, address and text of the best matching pages. The user turned web search on for this chat: use it for facts, figures, sources and pictures in place of recalling them, and search again when the first results fall short.',
            parameters: { type: 'object', properties: { query: { type: 'string', description: 'What to search for' } }, required: ['query'] }
        }
    },
    {
        type: 'function',
        function: {
            name: 'web_fetch',
            description: 'Read one web page. Returns its text and the addresses of the links on it.',
            parameters: { type: 'object', properties: { url: { type: 'string', description: 'The https address of the page' } }, required: ['url'] }
        }
    }
];

export const webSearchReady = () => searchReady();

const toolInput = (name, raw) => {
    let args = raw;
    if (typeof raw === 'string') {
        try {
            args = JSON.parse(raw);
        } catch {
            args = {};
        }
    }
    return String((name === 'web_fetch' ? args?.url : args?.query) ?? '').trim().slice(0, 500);
};

const clip = (text, limit) => String(text ?? '').slice(0, limit);
// Round 1 of Stage 6B found models summarising pages and papers they never read after a read failed.
const NOTHING_CAME = 'Nothing came back from it: say plainly that it failed, and say nothing about what it would have given; never make it up.';

// Some models write their calls as text instead of making them, or in marks of their own family that the program
// running them did not read. A call is read from the end of a reply in each of the common forms, only for a function
// the model was offered, and only with the input that function needs, so words about a function are never taken for one.
const CALL_MARKS = /<\/?(?:tool_calls?|function_calls?|tools?|function)>|```[\w-]*|\[\/?TOOL_CALLS\]|<\|[\w/]+\|>|<｜[^｜>]{1,40}｜>|[[\],;\s]/gi;
// The JSON value that starts at a place, and where it ends.
const jsonAt = (text, from) => {
    let start = from;
    while (/\s/.test(text[start] || '')) start += 1;
    if (!'{['.includes(text[start] || ' ')) return null;
    let depth = 0;
    let quoted = false;
    for (let at = start; at < text.length; at += 1) {
        const char = text[at];
        if (quoted) {
            if (char === '\\') at += 1;
            else if (char === '"') quoted = false;
        } else if (char === '"') quoted = true;
        else if ('{['.includes(char)) depth += 1;
        else if ('}]'.includes(char) && --depth === 0) {
            try {
                return { value: JSON.parse(text.slice(start, at + 1)), start, end: at + 1 };
            } catch {
                return { value: undefined, start, end: at + 1 };
            }
        }
    }
    return null;
};
const pythonValue = (text) => {
    const raw = text.trim();
    if (/^(?:True|False|None)$/.test(raw)) return { True: true, False: false, None: null }[raw];
    const quoted = raw.match(/^("""|''')([\s\S]*)\1$/) || raw.match(/^(["'])([\s\S]*)\1$/);
    if (quoted) return quoted[1].length === 3 ? quoted[2] : quoted[2].replace(/\\(n|t|r|["'\\])/g, (whole, one) => ({ n: '\n', t: '\t', r: '\r' }[one] ?? one));
    try {
        return JSON.parse(raw.replace(/'/g, '"'));
    } catch {
        return raw;
    }
};
export const readTextCalls = (text, tools) => {
    const source = String(text ?? '');
    const known = new Map((tools || []).map((tool) => [tool.function.name, tool.function]));
    const found = [];
    const add = (start, end, name, given, marked) => {
        const one = known.get(String(name ?? '').trim());
        let args = given;
        if (typeof args === 'string') {
            try {
                args = JSON.parse(args);
            } catch {
                return;
            }
        }
        if (!one || !args || typeof args !== 'object' || Array.isArray(args)) return;
        if ((one.parameters?.required || []).some((need) => args[need] === undefined)) return;
        found.push({ start, end, marked, call: { function: { name: one.name, arguments: args } } });
    };
    const typed = (name, key, raw) => {
        const type = known.get(name)?.parameters?.properties?.[key]?.type;
        if (!type || type === 'string') return raw;
        try {
            return JSON.parse(raw);
        } catch {
            return raw;
        }
    };
    const inner = (raw) => raw.replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
    // Qwen Coder and others: <function=name><parameter=key>value</parameter></function>
    for (const one of source.matchAll(/<function=([\w.-]+)>([\s\S]*?)<\/function>/g)) add(one.index, one.index + one[0].length, one[1], Object.fromEntries([...one[2].matchAll(/<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g)].map(([, key, raw]) => [key, typed(one[1], key, inner(raw))])), true);
    // GLM: <tool_call>name <arg_key>key</arg_key><arg_value>value</arg_value></tool_call>
    for (const one of source.matchAll(/<tool_call>\s*([\w.-]+)\s*((?:<arg_key>[\s\S]*?<\/arg_value>\s*)+)<\/tool_call>/g)) add(one.index, one.index + one[0].length, one[1], Object.fromEntries([...one[2].matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g)].map(([, key, raw]) => [key.trim(), typed(one[1], key.trim(), inner(raw))])), true);
    // DeepSeek: <｜tool▁call▁begin｜>function<｜tool▁sep｜>name ```json {...} ``` and the newer name<｜tool▁sep｜>{...}
    for (const one of source.matchAll(/<｜tool▁call▁begin｜>(?:function)?(?:<｜tool▁sep｜>)?\s*([\w.-]+)\s*(?:<｜tool▁sep｜>)?\s*(?:```json)?\s*/g)) {
        const read = jsonAt(source, one.index + one[0].length);
        if (read) add(one.index, read.end, one[1], read.value, true);
    }
    // Mistral: [TOOL_CALLS]name[ARGS]{...}, and Ministral's name[ARGS]{...} with no mark before it.
    for (const one of source.matchAll(/(?:\[TOOL_CALLS\]\s*)?\b([\w.-]+)(?:\[CALL_ID\]\w+)?\[ARGS\]/g)) {
        const read = jsonAt(source, one.index + one[0].length);
        if (read) add(one.index, read.end, one[1], read.value, true);
    }
    // GPT-OSS in words (round 5): commentary to=functions.name <|constrain|>json<|message|>{...}, with or without its marks.
    for (const one of source.matchAll(/(?:<\|start\|>\s*assistant\s*)?(?:<\|channel\|>\s*)?\bcommentary\s+to=functions\.([\w-]+)(?:\s*<\|constrain\|>\s*\w*|[ \t]+(?:json|code)\b)?\s*(?:<\|message\|>)?\s*/g)) {
        const read = jsonAt(source, one.index + one[0].length);
        if (read) add(one.index, read.end, one[1], read.value, true);
    }
    // Tags, as Gemma 3 writes them: <ask_user question="..." choices=["a", "b"]/>, or the input between the open and close
    // tags. Its name="..." stands for the one input still missing.
    const tagged = [...known.keys()].map((name) => name.replace(/[^\w]/g, '\\$&')).join('|');
    if (tagged) {
        const tagValue = (type, text) => {
            if (type === 'array' || type === 'object') {
                for (const raw of [text, text.replace(/'/g, '"')]) {
                    try {
                        return JSON.parse(raw);
                    } catch { /* tried in turn */ }
                }
                return type === 'array' ? text.replace(/^\[|\]$/g, '').split(',').map((part) => part.trim().replace(/^["']|["']$/g, '')).filter(Boolean) : text;
            }
            if (type === 'integer' || type === 'number') return Number.isFinite(Number(text)) ? Number(text) : text;
            if (type === 'boolean') return /^true$/i.test(text);
            return text;
        };
        const ATTRIBUTE = /([\w-]+)\s*=\s*("[^"]*"|'[^']*'|\[[^\]]*\]|\{[^}]*\}|[^\s/>]+)/g;
        for (const one of source.matchAll(new RegExp(`<(${tagged})\\b((?:\\s+[\\w-]+\\s*=\\s*(?:"[^"]*"|'[^']*'|\\[[^\\]]*\\]|\\{[^}]*\\}|[^\\s/>]+))*)\\s*(/?)>(?:([\\s\\S]*?)</\\1\\s*>)?`, 'g'))) {
            const [whole, name, attributes, closed, body] = one;
            const shape = known.get(name).parameters || {};
            const props = shape.properties || {};
            const args = {};
            let named = null;
            for (const [, key, raw] of attributes.matchAll(ATTRIBUTE)) {
                const text = /^["']/.test(raw) ? raw.slice(1, -1) : raw;
                if (props[key]) args[key] = tagValue(props[key].type, text);
                else if (key === 'name') named = text;
            }
            const missing = () => (shape.required || []).find((key) => args[key] === undefined);
            const inside = closed ? '' : String(body ?? '').trim();
            const json = inside ? jsonAt(inside, 0) : null;
            if (json?.value && typeof json.value === 'object' && !Array.isArray(json.value)) Object.assign(args, json.value);
            else if (inside && missing()) args[missing()] = tagValue(props[missing()]?.type, inside);
            if (named !== null && missing()) args[missing()] = tagValue(props[missing()]?.type, named);
            add(one.index, one.index + whole.length, name, args, true);
        }
    }
    // JSON, alone or between any family's marks: {"name": ..., "arguments": {...}} and its variants.
    for (let at = 0; at < source.length; at += 1) {
        if (source[at] !== '{') continue;
        const read = jsonAt(source, at);
        if (!read) break;
        const value = read.value;
        const one = value && typeof value === 'object' ? (value.function && typeof value.function === 'object' ? value.function : value) : null;
        let name = one && (one.name ?? one.tool ?? one.tool_name ?? one.function_name ?? (typeof one.function === 'string' ? one.function : undefined));
        let args = one && (one.arguments ?? one.parameters ?? one.args ?? one.input ?? one.tool_input ?? one.properties);
        // phi4-mini: {"type": "ask_user", "question": ...}, the function in "type" and its input beside it.
        if (one && typeof name !== 'string' && typeof one.type === 'string' && known.has(one.type)) {
            const { type, ...rest } = one;
            name = type;
            args = rest;
        }
        // A skill's name written as a function ({"name": "Rich Markdown First", ...}) means opening that skill.
        if (typeof name === 'string' && !known.has(name.trim()) && known.has('open_skill')) {
            const skill = SKILLS.find((entry) => entry.id === name.trim() || entry.name.toLowerCase() === name.trim().toLowerCase());
            if (skill) {
                name = 'open_skill';
                args = { skill: skill.name };
            }
        }
        if (one && typeof name === 'string') {
            const before = source.slice(Math.max(0, read.start - 40), read.start);
            add(read.start, read.end, name, args, /<tool_calls?>\s*\[?\s*$|\[TOOL_CALLS\]\s*\[?\s*$|<\|(?:python_tag|tool_call)\|>\s*\[?\s*$/i.test(before));
        }
        at = read.end - 1;
    }
    // Python: name(key="value"), as Llama 4 and Gemma write it, alone on the last lines.
    const tail = source.match(/(?:^|\n)\s*(?:```(?:tool_code|python)?\s*\n)?\s*\[?\s*([A-Za-z_]\w*)\(([\s\S]*)\)\s*\]?\s*(?:```)?\s*$/);
    if (tail && known.has(tail[1]) && !found.length) {
        const args = Object.fromEntries([...tail[2].matchAll(/(\w+)\s*=\s*("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\[[^\]]*\]|\{[^}]*\}|[^,]+)(?:,|$)/g)].map(([, key, raw]) => [key, pythonValue(raw)]));
        add(tail.index, source.length, tail[1], args, false);
    }
    // The last of them decide: calls next to each other at the end, or one in marks with the model's own guess at what
    // came back written after it, which goes.
    const ordered = found.sort((x, y) => x.start - y.start || y.end - x.end).filter((one, at, all) => !all.some((other, place) => place !== at && other.start <= one.start && other.end >= one.end && (other.start < one.start || other.end > one.end || place < at)));
    const bare = (from, to) => source.slice(from, to).replace(CALL_MARKS, '') === '';
    if (ordered.length === 0) return { calls: [], text: source };
    let first;
    let last;
    if (bare(ordered.at(-1).end, source.length)) {
        last = ordered.length - 1;
        first = last;
        while (first > 0 && bare(ordered[first - 1].end, ordered[first].start)) first -= 1;
    } else {
        first = ordered.findIndex((one) => one.marked);
        if (first < 0) return { calls: [], text: source };
        last = first;
        while (last + 1 < ordered.length && bare(ordered[last].end, ordered[last + 1].start)) last += 1;
    }
    const before = source.slice(0, ordered[first].start).replace(/(?:\s|\[|<\/?(?:tool_calls?|function_calls?|tools?)>|```[\w-]*|\[TOOL_CALLS\]|<\|[\w/]+\|>|<｜[^｜>]{1,40}｜>)+$/i, '');
    return { calls: ordered.slice(first, last + 1).map((one) => one.call), text: before };
};
// A build script written out as a code block instead of sent to its build function (Mistral and GPT-OSS in round 5:
// the script shown, then "shall I build it?"). The person never sees a script they cannot run: it is built.
const SCRIPT_BUILDS = [
    { fn: 'cad_build', language: /^(?:python|py)?$/i, code: /\bfrom\s+(?:build123d|cadquery)\s+import\b|\bimport\s+(?:build123d|cadquery)\b/ },
    { fn: 'hairline_build', language: /^(?:js|javascript|mjs)?$/i, code: /\bhairline\s*\(\s*\{/ },
    { fn: 'anatomy_build', language: /^(?:js|javascript|mjs)?$/i, code: /iso-kit\.mjs/ }
];
export const scriptAsBuild = (text, tools) => {
    const source = String(text ?? '');
    const known = new Set((tools || []).map((tool) => tool.function.name));
    const blocks = [...source.matchAll(/```([\w-]*)[^\n]*\n([\s\S]*?)\n[ \t]*```/g)];
    for (const block of blocks.reverse()) {
        const kind = SCRIPT_BUILDS.find((one) => known.has(one.fn) && one.language.test(block[1]) && one.code.test(block[2]));
        if (!kind) continue;
        const code = block[2];
        const args = { code };
        if (kind.fn === 'cad_build') args.name = (code.match(/output\/([\w-]+)\.(?:step|stl)/i)?.[1] || 'model').toLowerCase();
        // A parts list written before the script is its plan.
        const before = source.slice(0, block.index);
        const parts = [...before.matchAll(/^[ \t]*(?:[-*•]|\d+[.)])\s+(.{6,200})$/gm)].map((one) => one[1].replace(/\*\*/g, '').trim()).slice(-12);
        if (parts.length >= 2 && ['cad_build', 'hairline_build'].includes(kind.fn)) args.parts = parts.join('\n');
        return { calls: [{ function: { name: kind.fn, arguments: args } }], text: before.replace(/\s+$/, '') };
    }
    return { calls: [], text: source };
};
// The same, for the two search functions alone.
export const writtenToolCalls = (text) => readTextCalls(text, SEARCH_TOOLS);
// Call-shaped text no offered function could be made of (a function that does not exist, input that does not fit, a
// family's bare marks) is kept out of what the person sees. Code blocks are left as they are.
const CALL_JUNK = /\[\/?TOOL_CALLS\]|\[CALL_ID\]\w*|<\|python_tag\|>|<\/?(?:tool_calls?|function_calls?)>|<([a-z]+_[a-z_]+)\b[^<>]*\/?>(?:[^<]*<\/\1\s*>)?|<\/[a-z]+_[a-z_]+\s*>/g;
// A small model's call written as labelled lines ("SKILL: run_program", "PARAMETERS:", key: value lines, then the bare name).
const WORDED_CALL = /(^|\n)[ \t*]*(?:SKILL|TOOL|FUNCTION|ACTION|CALL)[ \t*]*:[ \t*]*[\w .-]{2,64}[ \t]*\n(?:[ \t]*\n)*[ \t*]*(?:PARAMETERS|ARGUMENTS|ARGS|INPUT)[ \t*]*:[^\n]*(?:\n[ \t]*[\w-]+[ \t]*:[^\n]*)*(?:(?:\n[ \t]*)*\n[ \t]*[a-z]+_[a-z_]+[ \t]*(?=\n|$))?/g;
const OWN_FUNCTION_NAMES = /^(?:ask_user|open_skill|find_skill|open_skill_file|open_component|save_note|calculator|date_time|web_search|read_web_page|run_program|change_program|compress_context|find_earlier|save_to_files|list_my_files|read_my_file|find_in_my_files|index_my_folder)$/;
export const callResidue = (text) => {
    const source = String(text ?? '');
    const parts = source.split(/(```[\s\S]*?(?:```|$))/);
    const cleaned = parts.map((part, at) => {
        if (at % 2 === 1) return part;
        let out = part.replace(CALL_JUNK, '').replace(WORDED_CALL, '');
        for (const one of [...out.matchAll(/\b[\w.-]+\[ARGS\]/g)].reverse()) {
            const read = jsonAt(out, one.index + one[0].length);
            out = out.slice(0, one.index) + out.slice(read ? read.end : one.index + one[0].length);
        }
        for (let at = out.length - 1; at >= 0; at -= 1) {
            if (out[at] !== '{') continue;
            const read = jsonAt(out, at);
            const value = read?.value;
            const named = value && typeof value === 'object' && (value.function?.name ?? value.name ?? value.tool_name);
            // A call whose JSON does not parse (a small model's stray escapes) is known by how it begins.
            const broken = read && value === undefined && /^\{\s*"(?:name|function)"\s*:\s*"[\w .-]{2,64}"\s*,\s*"(?:arguments|parameters|properties|args|input)"\s*:/.test(out.slice(read.start, read.start + 120));
            // A name may be a skill's, with spaces ("Rich Markdown First").
            const asCall = typeof named === 'string' && /^[\w .-]{2,64}$/.test(named) && ['arguments', 'parameters', 'properties', 'args', 'input', 'function'].some((key) => key in value);
            // phi4-mini's {"type": "ask_user", "question": ...}: a function's name in "type", beside its input.
            const typedCall = value && typeof value === 'object' && !Array.isArray(value) && typeof value.type === 'string' && OWN_FUNCTION_NAMES.test(value.type) && Object.keys(value).length > 1;
            // A bare {"name": "improve"} with nothing else on its line is a call too; one inside a sentence is not.
            const alone = (from, to) => /(^|\n)[ \t[,;]*$/.test(out.slice(0, from)) && /^[ \t\],;]*(\n|$)/.test(out.slice(to));
            const bareName = value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 1 && typeof value.name === 'string' && /^[\w .-]{2,64}$/.test(value.name) && alone(read.start, read.end);
            if (broken || asCall || typedCall || bareName) out = `${out.slice(0, read.start)}\u0000${out.slice(read.end)}`;
        }
        if (out === part) return out;
        // A line that held a call loses the rest of its JSON too (phi4-mini puts a call's choices in an object of their
        // own beside it) when nothing but JSON and brackets is left there; then the list or stray marks go.
        return out.split('\n').map((line) => {
            if (!line.includes('\u0000')) return line;
            let rest = line;
            for (let at = rest.length - 1; at >= 0; at -= 1) {
                if (rest[at] !== '{') continue;
                const read = jsonAt(rest, at);
                if (read) rest = rest.slice(0, read.start) + rest.slice(read.end);
            }
            return /^[\s\u0000[\],;{}]*$/.test(rest) ? '' : line.replace(/\u0000/g, '');
        }).join('\n').replace(/\u0000/g, '').replace(/^[ \t]*[[\],;{}]+[ \t]*$/gm, '');
    }).join('');
    if (cleaned === source) return { text: source, removed: false };
    return { text: cleaned.replace(/\n{3,}/g, '\n\n').trim(), removed: true };
};

// A model sometimes gets a function's name slightly wrong: open_skill_skill, openSkill, websearch.
const nearestFunction = (name, names) => {
    const plain = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
    const asked = plain(name);
    if (!asked) return null;
    return names.find((one) => plain(one) === asked)
        || [...names].sort((a, b) => b.length - a.length).find((one) => asked.startsWith(plain(one)))
        || names.find((one) => closeTo(plain(one), asked, 2))
        || null;
};
const runSearchTool = async (name, input) => {
    const text = (content) => ({ content, failed: null });
    try {
        if (!input) return text('The tool was called with nothing to look up.');
        if (name === 'web_search') {
            const results = (await searchWeb(input)).map((result) => ({ title: clip(result.title, 200), url: result.url, content: clip(result.content, 1500) }));
            return text(results.length > 0 ? JSON.stringify(results) : 'The search found nothing.');
        }
        if (name === 'web_fetch') {
            if (!/^https:\/\//i.test(input)) return text('web_fetch needs a full address that starts with https://');
            const page = await readPage(input);
            return text(JSON.stringify({ title: clip(page?.title, 200), content: clip(page?.content, 8000), links: (page?.links || []).slice(0, 80) }));
        }
        return text(`There is no tool called ${name}.`);
    } catch (error) {
        const failed = error?.code === 'SEARCH_REFUSED' ? 'refused' : error?.code === 'SEARCH_LIMITED' ? 'limited' : error?.code === 'REMOTE_BLOCKED' ? 'blocked' : 'unreachable';
        const detail = error?.detail ? ` (${String(error.detail).slice(0, 200)})` : '';
        logger.warn('[Chat] Web tool failed', { tool: name, code: error?.code || null, detail });
        return { content: `Error: ${String(error?.message || 'the request failed').slice(0, 300)}${detail}\n${NOTHING_CAME}`, failed };
    }
};

const MAX_CHAT_MESSAGES = 200;
const MAX_CHAT_ATTACHMENT_CHARS = 2000000;
// What an image costs a model that can see, roughly: most count an image as several hundred to about a thousand tokens.
const IMAGE_TOKENS = 1000;
const AUTO_CONTEXT_LIMIT = 32768;
const CONTEXT_STEPS = [8192, 16384, AUTO_CONTEXT_LIMIT];
const REPLY_RESERVE = 1024;
const PROGRAM_ROOM = 8192;
// A model with less room than this is offered a skill's own functions and files only once it has opened that skill.
// It cannot use them before it has read the skill, and offered ahead they take over a third of a 16k room.
const LIGHT_ROOM = 32768;
// Families that round 1 of Stage 6B found calling a function when none fits (BFCL's no-call cases) are offered what a
// little room is (`few`), less the file and room functions, and families that answered with a question instead of an
// answer are not offered ask_user (`noAsking`). A habit is a family's, never one model's alone.
const MODEL_HABITS = [
    { family: /^llama3\.[12]\b/, few: true, noAsking: true },
    { family: /^mistral-nemo\b/, few: true },
    { family: /^gemma3\b/, noAsking: true },
    // Round 2: these scored at least 0.35 lower through Mollama than asked directly, so they go the plain way unless
    // the gate is sure (plainFirst in routeChat).
    { family: /^(granite3|llama3\.[12]|gemma3|deepseek-r1|mistral-small|phi4-mini|qwen3\.5:4b)\b/, plainFirst: true }
];
const SKILL_ONLY_TOOLS = new Set(['open_component', 'open_skill_file', 'open_skill', 'find_skill']);
const FEW_HIDDEN = new Set(['list_my_files', 'read_my_file', 'compress_context', 'find_in_my_files', 'index_my_folder', 'find_earlier']);
export const habitsOf = (model) => {
    const base = String(model ?? '').toLowerCase().replace(/^.*\//, '');
    return Object.assign({ few: false, noAsking: false }, ...MODEL_HABITS.filter((habit) => habit.family.test(base)).map(({ family, ...habit }) => habit));
};
// How long a reply waits for a computer whose link dropped, and how many times.
const RETURN_MS = process.env.NODE_ENV === 'test' ? 1500 : 2 * 60 * 1000;
const MAX_DROPS = 10;
const DRAFT_MS = 8000;
// A model that thinks before it answers spends room on the thinking too, often several thousand tokens of it.
const THINK_RESERVE = 6144;
const CONTEXT_WARN_PERCENT = 75;

export const queue = new GenerationQueue();
const busyChats = new Set();
const liveReplies = new Map();
const queuedTurns = new Map();
// The one way a reply is ended before it finishes. Stop, a chat being deleted, its computer or its model being
// removed, and the server closing all come here, so none of them can leave a model working for nobody. With `wait`
// it also gives the reply that long to save what it had written.
const endReplies = async (chatIds, { restarting = false, wait = 0, code = null, detail = null } = {}) => {
    const ids = [...chatIds].map(String);
    let ended = 0;
    for (const id of ids) {
        queuedTurns.delete(id);
        const live = liveReplies.get(id);
        if (!live) continue;
        if (restarting) live.restarting = true;
        if (code) live.ended = { code, detail };
        live.stopped = true;
        live.stop?.();
        ended += 1;
    }
    for (const until = Date.now() + wait; Date.now() < until && ids.some((id) => busyChats.has(id));) await new Promise((resolve) => setTimeout(resolve, 50));
    return ended;
};
// The chats whose reply is being written on one computer, or by one model on it.
const repliesOn = (targetId, model = null) => [...liveReplies].filter(([, live]) => String(live.target) === String(targetId) && (!model || live.model === model)).map(([id]) => id);
const MAX_QUEUED_TURNS = 5;

const applyQueueSettings = async () => {
    const settings = await getSettings();
    queue.maxConcurrent = settings.maxConcurrentGenerations;
    return settings;
};

const WORD_ROOM = 8192;
let wordRoom = WORD_ROOM;
// For tests of models that use no functions at all; null puts the usual room back.
export const setWordRoom = (tokens) => { wordRoom = tokens ?? WORD_ROOM; };
const modelFacts = async (ollama, name) => {
    const shown = await ollama.show(name);
    // A model's template is what its functions are written into. One with no place for them never sees them, whatever
    // Ollama lists, so they are put in words instead. A model with a renderer of its own has no template to read.
    const template = String(shown?.template || '');
    const listed = shown.capabilities || [];
    // A model that lists no functions is told of them in words too, when it has room for them and its work besides.
    const room = contextLength(shown) || 4096;
    const untold = listed.includes('completion') && !listed.includes('tools') && !listed.includes('embedding') && room >= wordRoom;
    const wordy = listed.includes('tools') && !shown?.renderer && template.length > 60 && /\{\{|\{%/.test(template) && !/\btools\b/i.test(template);
    return { contextLength: room, capabilities: untold ? [...listed, 'tools'] : listed, wordy: wordy || untold, online: Object.keys(shown?.model_info || {}).some((key) => key.startsWith('cloud.')) };
};

// How much a model may be given to read. A model on a computer is held to a limit that protects the computer's memory;
// an online model reads as much as its service says it can.
const capacityFor = (chat, facts) => {
    const chosen = Number(chat.options?.num_ctx) || 0;
    if (chosen > 0) return Math.min(chosen, facts.contextLength);
    return facts.online ? facts.contextLength : Math.min(facts.contextLength, AUTO_CONTEXT_LIMIT);
};

// What the models are told lives in server/instructions/library, and all of it is skills a chat turns on or off: one
// folder for each project skills come from, and one for each of Mollama's own two (OWN_FOLDERS), components, which makes
// its viewers work, and skill-map, the map of what each skill is for. Nothing else is sent: no base instructions, no tool
// rules, no search rules. Credits and licences are in THIRD_PARTY.md.
const LIBRARY = path.join(import.meta.dirname, '..', 'instructions', 'library');
const OWN_FOLDERS = ['components', 'skill-map'];
const readGuide = (file) => {
    const text = fs.readFileSync(path.join(LIBRARY, file), 'utf8').replace(/\r\n/g, '\n');
    const head = text.match(/^---\n([\s\S]*?)\n---\n/);
    const facts = Object.fromEntries((head?.[1] || '').split('\n').map((line) => line.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((match) => [match[1], match[2].trim()]));
    const parts = `\n${text.slice(head?.[0].length || 0)}`.split(/\n=== ([A-Z ]+) ===\n/);
    return { facts, body: parts[0].trim(), part: (name) => (parts.includes(name) ? parts[parts.indexOf(name) + 1] : '').trim() };
};
// A skill may come with files of its own: the reference pages, examples and code its instructions name. They sit in a
// folder named after the skill, beside its page, exactly as their project ships them. Only text files are kept.
const SKILL_FILE_TYPES = /\.(md|txt|js|mjs|cjs|ts|tsx|jsx|json|html|css|svg|py|rb|sh|ya?ml|csv)$/i;
const MAX_SKILL_FILE_CHARS = 120000;
// The files a skill names by path (references/x.md, scripts/run.py and so on), to tell whether all of them are here.
const namedFiles = (text) => [...new Set([...String(text).matchAll(/\b((?:references?|resources?|assets|templates?|examples?|rules|docs|scripts)\/[\w./-]+\.\w+)/gi)].map((match) => match[1].replace(/[.,)]+$/, '')))];
// Tool servers a skill relies on, named in its own text (the GitHub MCP, mcp__context7 and so on). A skill counts as
// ready only when each is connected and ready on the person's account.
const SKILL_TOOL_SERVERS = [
    ['GitHub', /GitHub MCP|mcp__github/i], ['Stripe', /Stripe MCP|mcp__stripe/i], ['Context7', /Context7 MCP|mcp__context7/i],
    ['Playwright', /Playwright MCP|mcp__playwright/i], ['Notion', /Notion MCP|mcp__notion/i], ['Atlassian', /Atlassian MCP|Jira MCP|mcp__atlassian/i],
    ['Firecrawl', /Firecrawl MCP|mcp__firecrawl/i], ['Exa', /Exa MCP|mcp__exa/i], ['Slack', /Slack MCP|mcp__slack/i], ['Linear', /Linear MCP|mcp__linear/i]
];
const toolServersOf = (text) => SKILL_TOOL_SERVERS.filter(([, pattern]) => pattern.test(String(text))).map(([name]) => name);
const skillFilesIn = (folder, base = '') => (fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    if (entry.isDirectory()) return skillFilesIn(path.join(folder, entry.name), `${base}${entry.name}/`);
    return SKILL_FILE_TYPES.test(entry.name) ? [{ path: `${base}${entry.name}`, bytes: fs.statSync(path.join(folder, entry.name)).size }] : [];
}) : []);
// An own skill's page is named after its folder. Its other files are the ones in folders beside the page: the pages
// beside the Components page are opened by open_component instead.
const OWN_SKILLS = OWN_FOLDERS.map((id) => {
    const guide = readGuide(path.join(id, `${id}.md`));
    const folder = path.join(LIBRARY, id);
    return {
        folder,
        files: skillFilesIn(folder).filter((file) => file.path.includes('/')),
        id,
        name: guide.facts.name || id,
        description: guide.facts.description || '',
        default: guide.facts.default === 'true',
        order: Number(guide.facts.order) || 99,
        credit: guide.facts.credit || null,
        source: 'mollama',
        needs: [],
        text: guide.body,
        remember: guide.part('REMEMBER')
    };
}).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

// The projects the library's skills come from, in the order they are listed.
export const SKILL_SOURCES = {
    mollama: { name: 'Mollama', repo: null },
    mine: { name: 'My skills', repo: null },
    anthropic: { name: 'Anthropic', repo: 'anthropics/skills' },
    engineering: { name: 'Engineering (Matt Pocock)', repo: 'mattpocock/skills' },
    marketing: { name: 'Marketing (Corey Haines)', repo: 'coreyhaines31/marketingskills' },
    medical: { name: 'Medical (Open Medica)', repo: 'Open-Medica/open-medical-skills' },
    dex: { name: 'Chief of staff (Dex)', repo: 'davekilleen/dex' },
    search: { name: 'Web search (Perplexica, Morphic)', repo: 'ItzCrazyKns/Perplexica, miurla/morphic' },
    last30days: { name: 'Last 30 days', repo: 'mvanhorn/last30days-skill' },
    anatomy: { name: 'Anatomy', repo: 'wheresryan22/anatomy' },
    hairline: { name: 'Hairline', repo: 'lucasmarkes/hairline' },
    taste: { name: 'Taste (Leonxlnx)', repo: 'Leonxlnx/taste-skill' },
    richmd: { name: 'Rich Markdown First', repo: 'xronocode/rich-md-skill' },
    explainer: { name: 'Visual Explainer', repo: 'nicobailon/visual-explainer' },
    cadsmith: { name: 'CadSmith (Jonathan Fermin)', repo: 'JonFermin/cadsmith' },
    caveman: { name: 'Caveman (Julius Brussee)', repo: 'JuliusBrussee/caveman' }
};
// The text of one of a skill's files, or null when the skill has no such file. Only a path from the skill's own list
// is ever read, so nothing outside its folder can be reached.
export const skillFileText = (skill, wanted) => {
    const asked = String(wanted ?? '').trim().replace(/\\/g, '/').replace(/^\.?\//, '');
    const file = (skill?.files || []).find((one) => one.path === asked) || (skill?.files || []).find((one) => one.path.toLowerCase() === asked.toLowerCase());
    return file ? fs.readFileSync(path.join(skill.folder, file.path), 'utf8').replace(/\r\n/g, '\n').slice(0, MAX_SKILL_FILE_CHARS) : null;
};
// What a skill asks for that a chat may not have: commands to run, and files of its own to open. A line that only
// installs the skill itself is not a command the model has to run, and a program's name in a sentence is not one
// either: a command counts when it is written as code.
const INSTALL_LINE = /^.*(?:\bnpx (?:-y )?skills add\b|\bgit clone \S+ && cp -r\b|\/plugin (?:marketplace add|install)\b).*$/gim;
const COMMAND = /^\s*\$?\s*(?:python3?|pip3?|npx|npm|node|uv|docker|brew|bash|sh)\s+[\w./@-]/im;
const skillNeeds = (body) => {
    const text = String(body).replace(INSTALL_LINE, '');
    const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]);
    const spans = [...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((match) => match[1]);
    const shell = [...text.matchAll(/```(?:bash|sh|shell|zsh)\n([\s\S]*?)```/gi)].some((match) => match[1].split('\n').some((line) => line.trim() && !line.trim().startsWith('#')));
    return [
        (shell || /(?:^|[\s`"'(])scripts\/[\w.-]+/.test(text) || [...fenced, ...spans].some((piece) => COMMAND.test(piece))) && 'commands',
        /\b(references?|resources?|assets|templates?|examples?|rules|docs)\/[\w./-]+\.\w+|\]\((?!https?:|#)[^)]+\.(md|txt|json|ya?ml|py|sh|js|ts)\)/i.test(text) && 'files'
    ].filter(Boolean);
};
// What a person needs on their own computer to run a skill's commands themselves, without any service of Mollama's:
// where the skill comes from, the line its author gives for installing it, the programs its commands call and the
// Python libraries it installs. All of it is read from the skill's own page.
const SETUP_PROGRAMS = [
    ['python', /(?:^|[\s$`(])(?:python3?|pip3?)\s/m, false],
    ['node', /(?:^|[\s$`(])(?:node|npm|npx)\s/m, false],
    ['uv', /(?:^|[\s$`(])uvx?\s/m, false],
    ['docker', /(?:^|[\s$`(])docker\s/m, false],
    ['brew', /(?:^|[\s$`(])brew\s/m, false],
    ['git', /(?:^|[\s$`(])git\s+(?:clone|pull)\b/m, false],
    ['libreoffice', /\bsoffice\b|libreoffice/i, true],
    ['poppler', /\bpdftoppm\b|\bpdftotext\b|\bpoppler\b/i, true],
    // A shell block counts only when it holds a command, not when all it held was the line that installs the skill.
    ['shell', /```(?:bash|sh|shell|zsh)\n(?:[ \t]*(?:#[^\n]*)?\n)*[ \t]*[^\s#`]/i, true]
];
const INSTALL_COMMAND = /(?:npx (?:-y )?skills add|git clone \S+ && cp -r|\/plugin (?:marketplace add|install))[^`\n]*/gi;
const skillSetup = (skill) => {
    const whole = String(skill.text || '');
    const install = [...new Set((whole.match(INSTALL_COMMAND) || []).map((line) => line.trim().replace(/[.,;:)]+$/, '')))];
    // The line that installs a skill is not one of its commands, so it is set aside before they are read.
    const body = whole.replace(new RegExp(INSTALL_LINE.source, 'gim'), '');
    const code = [...[...body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]), ...[...body.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)].map((match) => match[1])].join('\n');
    const libraries = [...code.matchAll(/\bpip3? install ([^\n|&;#]+)/g)].flatMap((match) => match[1].trim().split(/\s+/)).filter((word) => /^[A-Za-z][\w.-]*(?:\[[\w,-]+\])?(?:[=<>~!]=?[\w.*]+)?$/.test(word));
    return {
        repos: skill.source === 'mine' ? [] : String(SKILL_SOURCES[skill.source]?.repo || '').split(',').map((repo) => repo.trim()).filter(Boolean),
        address: skill.source === 'mine' ? skill.credit : null,
        install,
        runs: skillNeeds(whole).includes('commands'),
        programs: [...new Set([...SETUP_PROGRAMS.filter(([, test, anywhere]) => test.test(anywhere ? body : code)).map(([id]) => id), ...(install.some((line) => line.startsWith('npx')) ? ['node'] : []), ...(install.some((line) => line.startsWith('git')) ? ['git'] : [])])],
        libraries: [...new Set(libraries)].slice(0, 40)
    };
};
// Library skills that are on in a chat until the person chooses its skills. 'tools' means only for a model that can
// use tools: such a model is shown just the skill's name and description and opens it when a request fits, where a
// model that cannot use tools would be sent the whole skill with every message.
export const DEFAULT_LIBRARY_SKILLS = { 'richmd-rich-md-first': 'tools', 'explainer-visual-explainer': 'tools' };
const LIBRARY_SKILLS = Object.keys(SKILL_SOURCES).filter((source) => fs.existsSync(path.join(LIBRARY, source))).flatMap((source) => fs.readdirSync(path.join(LIBRARY, source)).filter((file) => file.endsWith('.md')).sort().map((file) => {
    const text = fs.readFileSync(path.join(LIBRARY, source, file), 'utf8').replace(/\r\n/g, '\n');
    const head = text.match(/^---\n([\s\S]*?)\n---\n/);
    const facts = Object.fromEntries((head?.[1] || '').split('\n').map((line) => line.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map((match) => [match[1], match[2].trim()]));
    const files = skillFilesIn(path.join(LIBRARY, source, file.slice(0, -3)));
    // The mark a skill was given when it was taken in is kept only where it still holds: its files may be here now.
    const asks = skillNeeds(text.slice(head?.[0].length || 0));
    // A named file counts as missing only where the skill ships that folder: a path in another folder is usually the
    // person's own project (docs/..., scripts/... of theirs), not a file of the skill's.
    const shipped = new Set(files.map((one) => one.path.split('/')[0].toLowerCase()));
    const missing = namedFiles(text).filter((named) => shipped.has(named.split('/')[0].toLowerCase()) && !files.some((one) => one.path === named || one.path.endsWith(`/${named}`)));
    const needs = (facts.needs || '').split(',').filter((need) => asks.includes(need) && !(need === 'files' && files.length > 0 && missing.length === 0));
    const name = facts.name || file.slice(0, -3);
    return {
        id: file.slice(0, -3),
        name,
        description: facts.description || '',
        default: DEFAULT_LIBRARY_SKILLS[file.slice(0, -3)] || false,
        order: 100,
        credit: `${SKILL_SOURCES[source].repo} (${facts.licence})`,
        source,
        needs,
        folder: path.join(LIBRARY, source, file.slice(0, -3)),
        files,
        text: `SKILL: ${name}\n\n${text.slice(head?.[0].length || 0).trim()}`,
        remember: ''
    };
}));
export const SKILLS = [...OWN_SKILLS, ...LIBRARY_SKILLS];
// Which skills go together, read from what the skills themselves say, the way notes link by naming each other: no
// model is asked and nothing is downloaded. A skill counts as named when it is written as one: `slug`, a /slug
// command, "the Copywriting skill", or a longer name in a list of skills. A one-word name is also an ordinary word,
// so it needs one of the first three forms, and a name of three letters or fewer one of the first two. The skill
// map's combining guide adds the pairs it names. Each skill keeps its strongest links.
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SKILL_LINK_LIMIT = 6;
export const skillLinks = (all, guide = '') => {
    const slugOf = (skill) => (skill.source && skill.id.startsWith(`${skill.source}-`) ? skill.id.slice(skill.source.length + 1) : skill.id);
    const finders = all.map((skill) => {
        const slug = slugOf(skill);
        const names = [...new Set([skill.name, slug, slug.replace(/-/g, ' ')].filter((word) => word.length >= 4))].map(escapeRe);
        const res = [new RegExp(`\`/?${escapeRe(slug)}\``, 'i'), new RegExp(`(?<![\\w/.:-])/${escapeRe(slug)}(?=[\\s.,;:)]|$)`, 'i')];
        if (names.length > 0) {
            const either = `(?:${names.join('|')})`;
            res.push(new RegExp(`(?<![\\w-])${either}(?![\\w-])[\`*"'’”]?\\s+skill\\b`, 'i'));
            if (/[\s-]/.test(skill.name) || slug.includes('-')) res.push(new RegExp(`\\bskills?\\b[^.\\n]{0,60}?(?<![\\w-])${either}(?![\\w-])`, 'i'));
        }
        return { skill, res };
    });
    const links = new Map(all.map((skill) => [skill.id, new Map()]));
    const nameOf = new Map(all.map((skill) => [skill.id, skill.name.toLowerCase()]));
    const add = (a, b, weight = 1) => {
        if (a === b || nameOf.get(a) === nameOf.get(b)) return;
        links.get(a).set(b, (links.get(a).get(b) || 0) + weight);
        links.get(b).set(a, (links.get(b).get(a) || 0) + weight);
    };
    for (const skill of all) {
        const prose = String(skill.text || '').replace(/^---\n[\s\S]*?\n---\n/, '').replace(/```[\s\S]*?```/g, ' ');
        for (const { skill: other, res } of finders) if (other.id !== skill.id && res.some((re) => re.test(prose))) add(skill.id, other.id);
    }
    // The guide is Mollama's own, so a name written with its capitals is meant: every pair in a paragraph is linked.
    for (const paragraph of String(guide).split(/\n\s*\n/)) {
        const named = all.filter((skill) => skill.name.length >= 6 && new RegExp(`(?<![\\w-])${escapeRe(skill.name)}(?![\\w-])`).test(paragraph));
        named.forEach((one, at) => named.slice(at + 1).forEach((other) => add(one.id, other.id, 2)));
    }
    const sourceOf = new Map(all.map((skill) => [skill.id, skill.source]));
    const same = (id, other) => (sourceOf.get(other) === sourceOf.get(id) ? 1 : 0);
    return new Map([...links].map(([id, found]) => [id, [...found].sort((x, y) => y[1] - x[1] || same(id, y[0]) - same(id, x[0])).slice(0, SKILL_LINK_LIMIT).map(([other]) => other)]));
};
const COMBINING_GUIDE = (() => {
    try {
        return fs.readFileSync(path.join(LIBRARY, 'skill-map', 'examples', 'combining.md'), 'utf8').replace(/\r\n/g, '\n');
    } catch {
        return '';
    }
})();
const SKILL_LINKS = skillLinks(LIBRARY_SKILLS, COMBINING_GUIDE);
// A skill is one to eight thousand tokens of instructions, so a chat holds only a few at once.
export const MAX_CHAT_SKILLS = 8;
// Short skills that need no commands or files and work as a conversation, so a small model can follow them.
export const SUGGESTED_SKILLS = ['engineering-grilling', 'dex-brainstorming', 'engineering-to-questionnaire', 'engineering-writing-shape', 'dex-decision-log', 'dex-weekly-reflection', 'dex-delegate-check'];

// The skills a person added by address are kept with their account. They are read once and remembered for a minute,
// so building a chat's instructions does not wait on the database.
export const MAX_OWN_SKILLS = 50;
const MAX_SKILL_BYTES = 120 * 1024;
const ownSkillCache = new Map();
const ownSkill = (doc) => {
    const needs = skillNeeds(doc.text);
    return {
        id: `mine-${doc.id}`, name: doc.name, description: doc.description || '', default: false, order: 200, credit: doc.address, source: 'mine', needs,
        text: `SKILL: ${doc.name}\n\n${doc.text}`, remember: ''
    };
};
const ownSkillsOf = async (userId) => {
    const key = String(userId);
    const kept = ownSkillCache.get(key);
    if (kept && Date.now() - kept.at < 60000) return kept.skills;
    const skills = (await Skill.find({ service: SERVICE, owner: userId }).sort({ name: 1 })).map(ownSkill);
    if (ownSkillCache.size >= 2000) ownSkillCache.delete(ownSkillCache.keys().next().value);
    ownSkillCache.set(key, { at: Date.now(), skills });
    return skills;
};
const skillsFor = (ownerId) => [...SKILLS, ...(ownSkillCache.get(String(ownerId))?.skills || [])];
const skillsOf = (chat) => skillsFor(chat.owner).filter((skill) => (Array.isArray(chat.skills) ? chat.skills.includes(skill.id) : skill.default));
// A model that can use tools is sent only the name and description of each skill its chat has on, inside one function,
// and opens a skill with that function when a request fits it. A skill opened earlier in the chat is sent in full from
// then on, and so is Mollama's own. A model that cannot use tools is sent every skill in full.
const SKILL_STEP = 'Skill';
// A skill that would take more than a sixth of what the model can read is opened in parts, word for word: its start and
// the first sections that fit, then the rest by their headings, each opened when it is needed. A model with a large
// room is given every skill whole.
// The page a skill says to read before anything is built with it, given with the skill when it fits: a small model opens
// the skill and goes straight to building. One too long for the room is named instead.
const FIRST_PAGES = {
    'hairline-hairline-create': [{ file: 'kernel.js', until: 'var HL' }, { file: 'examples/README.md' }, { file: 'examples/spring-button.js' }],
    'cadsmith-make-model': [{ file: 'references/build123d-guide.md' }, { file: 'examples/README.md' }, { file: 'examples/bracket.py' }],
    'cadsmith-make-mechanism': [{ file: 'references/mech-api.md' }],
    'anatomy-anatomy': [{ file: 'examples/dial-indicator/build.mjs' }]
};
const firstPages = (skill, capacity, kept) => {
    const lines = [];
    for (const page of FIRST_PAGES[skill.id] || []) {
        const { file, until } = page;
        const key = `file:${skill.id}/${file}`;
        const whole = skillFileText(skill, file);
        if (!whole || kept?.has(key)) continue;
        const end = until ? whole.indexOf(until) : -1;
        const text = (end > 0 ? whole.slice(0, end) : whole).trim();
        if (estimateTokens(text) > skillRoom(capacity)) {
            lines.push(`${file} (about ${estimateTokens(text).toLocaleString('en-GB')} tokens): read it with open_skill_file before you build.`);
            continue;
        }
        kept?.set(key, until ? true : 'given');
        // A worked example shows how a script is written. Small models given the nearest example renamed it and handed it
        // over (a door that was the lever example), so one fixed small example is sent, said to be about the calls only.
        const example = /^examples\/(?:[\w-]+\/)?[^/]+\.(js|py)$/.test(file);
        lines.push(`${file}${example ? ' (shows how a script is written; it is not the object you were asked for: build the parts of that object)' : ''}:\n\n${text}`);
    }
    return lines.length > 0 ? `\n\nREAD BEFORE YOU BUILD\n${lines.join('\n\n')}` : '';
};
const skillRoom = (capacity) => Math.max(1500, Math.floor(capacity / 6));
export const skillParts = (text) => {
    const parts = [];
    let start = [];
    let into = start;
    let fenced = false;
    for (const line of String(text || '').split('\n')) {
        if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
        if (!fenced && /^## /.test(line)) {
            into = [];
            parts.push({ title: line.replace(/^##\s+/, '').trim(), lines: into });
        }
        into.push(line);
    }
    return { start: start.join('\n').trim(), parts: parts.map((part) => ({ title: part.title, text: part.lines.join('\n').trim() })) };
};
const isLong = (skill, capacity) => estimateTokens(skill.text) > skillRoom(capacity) && skillParts(skill.text).parts.length > 1;
export const skillInParts = (skill, capacity, wanted = '') => {
    const { start, parts } = skillParts(skill.text);
    const asked = String(wanted ?? '').trim().toLowerCase();
    const about = (at) => `- ${at + 1}. ${parts[at].title} (about ${estimateTokens(parts[at].text).toLocaleString('en-GB')} tokens)`;
    if (asked) {
        const numbers = (asked.match(/\d+/g) || []).map(Number).filter((number) => number >= 1 && number <= parts.length);
        const named = parts.findIndex((part) => part.title.toLowerCase() === asked || part.title.toLowerCase().includes(asked));
        const chosen = named >= 0 && !/^[0-9, ]+$/.test(asked) ? [named] : [...new Set(numbers)].map((number) => number - 1);
        if (chosen.length === 0) return { content: `${skill.name} has no such part. Its parts are:\n${parts.map((part, at) => about(at)).join('\n')}`, failed: 'failed' };
        return { content: chosen.map((at) => `${skill.name}, part ${at + 1} of ${parts.length}\n\n${parts[at].text}`).join('\n\n') };
    }
    const given = [];
    let room = skillRoom(capacity) - estimateTokens(start);
    for (const [at, part] of parts.entries()) {
        room -= estimateTokens(part.text);
        if (room < 0) break;
        given.push(at);
    }
    const rest = parts.map((part, at) => at).slice(given.length);
    return {
        content: [start, ...given.map((at) => parts[at].text), `This skill is long, so it comes in parts. Above ${given.length === 0 ? 'is its start' : given.length === 1 ? 'are its start and part 1' : `are its start and parts 1 to ${given.length}`}. Not read yet:\n${rest.map(about).join('\n')}\nOpen each one that bears on what you are doing before you do it: call open_skill with the same skill and part set to its number.`].filter(Boolean).join('\n\n') + hereNotes(skill)
    };
};
const openedNames = (chat) => new Set(chat.messages.flatMap((message) => (message.steps || []).filter((step) => step.tool === SKILL_STEP && !step.failed).map((step) => String(step.input).replace(/, part .*$/, ''))));
const sortSkills = (chat, listing, capacity = Infinity) => {
    const active = skillsOf(chat);
    if (!listing) return { full: active.filter((skill) => Array.isArray(chat.skills) || skill.default !== 'tools'), listed: [] };
    const opened = openedNames(chat);
    const full = active.filter((skill) => skill.source === 'mollama' || (opened.has(skill.name) && !isLong(skill, capacity)));
    return { full, listed: active.filter((skill) => !full.includes(skill)) };
};
// The skills an opened skill goes with, so a model knows its companions without searching for them.
const SKILL_BY_ID = new Map(SKILLS.map((skill) => [skill.id, skill]));
const companionsOf = (skill, others) => {
    const off = new Set(others.map((one) => one.id));
    const linked = (SKILL_LINKS.get(skill.id) || []).map((id) => SKILL_BY_ID.get(id)).filter(Boolean);
    if (linked.length === 0) return '';
    const on = linked.filter((one) => !off.has(one.id)).map((one) => one.name);
    const away = linked.filter((one) => off.has(one.id)).map((one) => one.name);
    return [
        `\n\nGOES WITH`,
        ...(on.length > 0 ? [`On in this chat, open with open_skill when the request needs it: ${on.join(', ')}.`] : []),
        ...(away.length > 0 ? [`In the library, not on: ${away.join(', ')}. When one is needed, ask the user with ask_user to turn it on (choices "Turn on <name>" and "Go on without it").`] : [])
    ].join('\n');
};
// Library skills are written for another place: a terminal, a previewer, agents, a person who runs commands. Their text
// is sent unchanged, and after it these notes map each step that cannot run here to what happens instead, in the skill's
// own step names (a test checks each name is still in the skill). `fn` is the function the notes rely on: without it
// (no sandboxes) no notes are sent.
export const HERE_NOTES = {
    'cadsmith-make-model': { fn: 'cad_build', steps: [
        ['Phase 1: Clarifying Questions', 'ask none. Pick sensible sizes and say them in one line.'],
        ['Phase 2: Generate the Python CAD Script', 'write the plan (parts, size, pieces), then the script, and give both to cad_build. It runs there, with build123d and CadQuery ready. The user runs and installs nothing.'],
        ['Phase 3: Generate the Scene Manifest JSON', 'skip it. The chat shows the model itself.'],
        ['Phase 4: Review & Fix Loop (Agent Team)', 'skip the previewer and the agents. cad_build returns the measured size, bodies and three views. Check those against your plan and mend the script with cad_change.'],
        ['Phase 5: Present to User', 'say what you built, its measured size, and the 3 to 5 sizes worth changing. The chat shows the model and offers its files to the user to save.']
    ] },
    'cadsmith-edit-model': { fn: 'cad_change', steps: [
        ['Phase 1: Identify the Target Model', 'the model is the last script built in this chat. A script the user gives you: build it with cad_build first. No manifest is needed.'],
        ['Phase 2: Gather Context', 'read the script with cad_change and its show lines.'],
        ['Phase 3: Review & Fix Loop (Agent Team)', 'skip the previewer and the agents. Mend the script with cad_change. It returns the measured size, bodies and three views: check those against what the user asked.'],
        ['Phase 4: Present Results to User', 'say what changed and the measured size. The chat shows the model and offers its files to the user to save.']
    ] },
    'cadsmith-make-mechanism': { fn: 'mech_run', steps: [
        ['1. Clarify', 'ask none. Pick sensible values and say them in one line.'],
        ['3. Check, run, read', 'give the whole script to mech_run. It runs mech run there and returns the summary. The user runs nothing.'],
        ['4. Iterate', 'change one thing at a time with cad_change, or try values with its params, as -p does. Try values one run at a time.'],
        ['5. Pictures only when needed', 'use the summary\'s numbers. The chat shows the mechanism at its home pose.'],
        ['6. Present the result', 'give the status and the numbers from the summary. The chat shows the mechanism and offers its files to the user to save.']
    ] },
    'hairline-hairline-create': { fn: 'hairline_build', steps: [
        ['0. Source', 'read the SVG with hairline_read. It does what read.mjs does.', 'hairline_read'],
        ['2. Build', 'write the plan (parts), then the figure, and give both to hairline_build. It assembles the page there. The user runs nothing.'],
        ['3. Check', 'hairline_build runs the validate.mjs checks and opens the page in a browser. Fix each line it returns with hairline_change. You cannot see the figure, so say only what the checks found.'],
        ['4. Hand over', 'the chat shows the figure. Say the one-line points, and tell the user the page has a play button for the tour.'],
        ['5. Adjust', 'change the figure with hairline_change.']
    ] },
    'anatomy-anatomy': { fn: 'anatomy_build', steps: [
        ['Size it before you start', 'build a Figure of 40 to 80 parts now, in this reply. Say its size in one line.'],
        ['Pick the path that fits the project', 'the path here is a standalone page: give the build script to anatomy_build. It writes the page and the chat shows it in the app\'s theme.'],
        ['Verify like a critic', 'anatomy_build runs the build and scripts/lines.mjs and opens the page in a browser. Fix each line it returns with anatomy_change. You cannot see the page, so say only what the checks found.'],
        ['3D: figures that turn (beta)', 'keep to a flat figure. Its full check runs longer than a build may.'],
        ['Printable sheets (A4)', 'the user saves the figure as a page with its Save button. Tell them a printed sheet is made outside this chat.']
    ] },
    'explainer-visual-explainer': { fn: 'visual_explainer_render', steps: [
        ['Deliver', 'give the whole source page to visual_explainer_render. It renders it and the chat shows it. You get its report of ✗ lines; fix each with visual_explainer_change.'],
        ['Switchable themes or a named palette', 'the page takes the app\'s theme. Use the app\'s variables for colour.'],
        ['Before delivery', 'the render\'s report is your check. You cannot see the page, so say only what the report found.']
    ] }
};
export const hereNotes = (skill) => {
    const notes = HERE_NOTES[skill?.id];
    const ready = (name) => (SKILL_FUNCTIONS[skill.id] || []).some((entry) => entry.name === name && (!entry.ready || entry.ready()));
    if (!notes || !ready(notes.fn)) return '';
    const lines = notes.steps.filter(([, , needs]) => !needs || ready(needs)).map(([step, here]) => `- ${step}: ${here}`);
    return `\n\nIN THIS CHAT\nThese steps of the skill work differently here. Follow these lines where they differ from the skill's page.\n${lines.join('\n')}`;
};
// A model often names a skill by part of its name ("hairline" for Hairline Create): taken when only one skill fits.
export const nearSkill = (list, given) => {
    const wanted = String(given ?? '').trim().toLowerCase();
    if (!wanted) return null;
    const exact = list.find((skill) => skill.id === wanted || skill.name.toLowerCase() === wanted);
    if (exact) return exact;
    const words = wanted.replace(/[_-]+/g, ' ').trim();
    if (words.length < 3) return null;
    const near = list.filter((skill) => skill.id.split('-').includes(wanted) || skill.name.toLowerCase().split(/\s+/).includes(words) || skill.name.toLowerCase().includes(words) || skill.id.endsWith(`-${wanted}`));
    return near.length === 1 ? near[0] : null;
};
const openSkillTool = (listedAll, others = [], capacity = Infinity, light = false, matched = null) => {
    // With search before sending, the skills that match this request come first and are named; the others stay on and
    // can still be opened, but the model is not asked to weigh each of them.
    const hits = matched?.skills || null;
    const listed = hits ? [...listedAll.filter((skill) => hits.has(skill.id)), ...listedAll.filter((skill) => !hits.has(skill.id))] : listedAll;
    const guidance = !hits
        ? 'The user turned these skills on, so the list itself says what kind of help they expect: before you answer, weigh every skill on it against the request and open each one that bears on it, not only the first that fits.'
        : hits.size === 0
            ? 'The user turned these skills on. None of them matches this request, so answer without opening one unless the request clearly calls for it.'
            : `The user turned these skills on. These match this request, so open them before you answer: ${listed.filter((skill) => hits.has(skill.id)).map((skill) => skill.name).join(', ')}. Open any other only if the request needs it.`;
    const partsHint = (skill) => {
        const parts = hits?.get(skill.id)?.parts || [];
        return parts.length ? `\n\nThe parts of this skill that match this request: ${parts.map((part) => `${part.part}. ${part.title}`).join('; ')}. Open those first.` : '';
    };
    const find = (input) => nearSkill(listed, input?.skill);
    return {
        fn: 'open_skill',
        label: SKILL_STEP,
        changes: false,
        shown: (input) => `${find(input)?.name || clip(String(input?.skill ?? ''), 80)}${find(input) && String(input?.part ?? '').trim() ? `, part ${clip(String(input.part).trim(), 30)}` : ''}`,
        knows: (name) => Boolean(find({ skill: String(name).replace(/[_-]+/g, ' ') })),
        slip: (name) => ({ skill: String(name).replace(/[_-]+/g, ' ') }),
        definition: {
            type: 'function',
            function: {
                name: 'open_skill',
                description: `Open one of this chat's skills and get its full instructions. ${guidance} The instructions are written for you and the user does not see them: do what they say in your reply, and do not repeat them back.${light ? ' A skill\'s own functions and files are given to you when you open it.' : ''}\n${listed.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')}`,
                parameters: { type: 'object', properties: { skill: { type: 'string', enum: listed.map((skill) => skill.name), description: 'The name of the skill to open' }, part: { type: 'string', description: 'Only for a long skill you have opened: the number of one of its parts' } }, required: ['skill'] }
            }
        },
        run: async (input, { kept } = {}) => {
            const skill = find(input);
            if (skill && isLong(skill, capacity)) {
                const answer = skillInParts(skill, capacity, input?.part);
                return String(input?.part ?? '').trim() ? answer : { ...answer, content: `${answer.content}${partsHint(skill)}${firstPages(skill, capacity, kept)}${companionsOf(skill, others)}` };
            }
            if (skill) return { content: `${skill.text}${hereNotes(skill)}${firstPages(skill, capacity, kept)}${companionsOf(skill, others)}` };
            const named = String(input?.skill ?? '').trim().toLowerCase();
            const off = named ? others.find((one) => one.name.toLowerCase() === named || one.id === named) : null;
            if (off) return { content: `${off.name} is not turned on in this chat. Ask the user to turn it on: call ask_user with the question "${off.name} would help with this. Turn it on?" and the choices "Turn on ${off.name}" and "Go on without it", and end there.`, failed: 'failed' };
            return { content: `There is no skill by that name in this chat. The skills are: ${listed.map((one) => one.name).join(', ')}.`, failed: 'failed' };
        }
    };
};
// The files of the skills a chat has on are read one at a time, when the skill's instructions send the model to one.
// What the person is told a model is doing while it writes a call to a tool and while that tool runs.
// Within one reply, a tool result the model has moved past is put away to save room: one from PUT_AWAY_AFTER steps
// back or more, or any older than the last step once the prompt is past half the model's room. Pages that tell the
// model how to work (skills, their files, component pages) stay. Calling the same function again with the same input
// gives the whole result back.
const KEPT_RESULTS = new Set(['open_skill', 'open_skill_file', 'open_component', 'find_skill', 'ask_user', 'save_note']);
const PUT_AWAY_AFTER = 3;
const PUT_AWAY_MIN_CHARS = 600;
// A note the model keeps for the rest of the chat: shown with every message after this one, so it outlasts the memory
// folding and results put away.
// A model may free its own room in the middle of a reply: it writes down what it still needs, and what it has read is put
// away. The loop does the putting away, as it holds the messages.
const ALREADY_GIVEN = 'You already have ';
const COMPRESS_STEP = 'Make room';
const compressTool = () => ({
    fn: 'compress_context',
    label: COMPRESS_STEP,
    doing: 'Making room…',
    changes: false,
    shown: (input) => clip(String(input?.keep ?? ''), 300),
    definition: {
        type: 'function',
        function: {
            name: 'compress_context',
            description: 'Frees room in your context in the middle of your work: everything you have read and sent in this reply so far (skill pages, files, results, earlier versions) is put away, and only what you write in keep stays. Use it before writing something long when you are told little room is left. In keep put all you still need: the exact names and arguments of the functions you will call, sizes, the plan, what is done and what is next. Anything put away can be read again with the same call.',
            parameters: { type: 'object', properties: { keep: { type: 'string', description: 'What you still need, in full. It is all that stays.' } }, required: ['keep'] }
        }
    },
    run: async (input) => {
        const keep = String(input?.keep ?? '').trim();
        if (keep.length < 20) return { content: 'Nothing was put away. Write in keep what you still need: it is all that stays.', failed: 'failed' };
        return { content: 'Put away.', compress: true };
    }
});
const MAX_NOTES = 40;
const NOTE_STEP = 'Note';
const noteTool = (chat) => ({
    fn: 'save_note',
    label: NOTE_STEP,
    doing: 'Keeping a note…',
    changes: false,
    shown: (input) => clip(String(input?.key ?? ''), 60),
    definition: {
        type: 'function',
        function: {
            name: 'save_note',
            description: 'Keep a note in this chat: a fact, a number, a decision, a source or a step you will need later. Notes are shown to you with every message of this chat from now on, even after older messages are folded into a memory and tool results you have read are put away. A note with a key already used replaces it; empty text removes it.',
            parameters: { type: 'object', properties: { key: { type: 'string', description: 'A short name for the note, such as battery-capacity' }, text: { type: 'string', description: 'What to keep, in a sentence or a few short lines. Empty to remove the note.' } }, required: ['key', 'text'] }
        }
    },
    run: async (input) => {
        const key = clip(String(input?.key ?? '').replace(/\s+/g, ' ').trim(), 60);
        const text = clip(String(input?.text ?? '').trim(), 2000);
        if (!key) return { content: 'Nothing was kept. Give the note a short key.', failed: 'failed' };
        const others = (chat.notes || []).filter((note) => note.key !== key);
        if (!text) {
            chat.notes = others;
            return { content: `Removed the note "${key}".` };
        }
        // A word or two is a reply put in a note ("hi" for "Say hi in three words"), not something to keep.
        if (plainWords(text).length < 3) return { content: 'Nothing was kept: a note holds a fact, a number or a decision for later, not your reply. Answer the user in your reply.', failed: 'failed' };
        if (others.length >= MAX_NOTES) return { content: `Nothing was kept: this chat already has ${MAX_NOTES} notes. Remove one by saving it with empty text.`, failed: 'failed' };
        chat.notes = [...others, { key, text, updatedAt: new Date() }];
        return { content: `Kept the note "${key}". It is shown to you with every message of this chat from now on.` };
    }
});
// Saves something a model made, or a file it found at a web address, to the person's FilesystemOne. It writes to
// their files, so it asks first.
// Looking through the person's files and reading one only reads, so neither asks: FilesystemOne itself decides what
// their sign-in may see. A path not found as given is tried again inside their own folder.
const FILE_TEXT_CHARS = 40000;
const fileTool = (fn, label, doing, description, properties, run) => ({
    fn,
    label,
    doing,
    shown: (input) => clip(String(input?.path ?? input?.folder ?? '/'), 160),
    definition: { type: 'function', function: { name: fn, description, parameters: { type: 'object', properties } } },
    run: async (input) => {
        try {
            return await run(personFiles(), input);
        } catch (error) {
            const failure = error instanceof OllamaError ? error : new OllamaError('FILE_NOT_FOUND', error.message);
            return { content: `Nothing was read: ${failure.toJSON().message}`, failed: 'failed' };
        }
    }
});
const homeFirst = async (given, read) => {
    const asked = `/${String(given || '').split('/').filter((part) => part && part !== '.' && part !== '..').join('/')}`;
    const inside = inHome(asked);
    try {
        return await read(asked === '/' ? inside : asked);
    } catch (error) {
        if (inside === asked) throw error;
        return read(inside);
    }
};
const listFilesTool = () => fileTool('list_my_files', 'List files', 'Looking in your files…',
    "List what is in a folder of the user's FilesystemOne files: each folder and file with its full path and size. Left out, the user's own top folder.",
    { folder: { type: 'string', description: 'The folder, such as /Drawings' } },
    async (files, input) => {
        const first = await homeFirst(input?.folder, (folder) => files.browse(folder));
        const inside = inHome(input?.folder || '/');
        const entries = first.length === 0 && inside !== `/${String(input?.folder || '').split('/').filter(Boolean).join('/')}` ? await files.browse(inside).catch(() => first) : first;
        if (entries.length === 0) return { content: 'That folder is empty.' };
        return { content: clip(entries.map((entry) => `${entry.type} ${entry.path}${entry.type === 'file' ? ` (${Math.max(1, Math.round(entry.size / 1024))} KB)` : ''}`).join('\n'), 8000) };
    });
const readFileTool = () => fileTool('read_my_file', 'Read a file', 'Reading your file…',
    "Read one of the user's FilesystemOne files as text: documents, PDFs, Word files, spreadsheets as text, code and notes. Give its full path; list_my_files shows the paths.",
    { path: { type: 'string', description: 'The file, such as /Notes/plan.md' } },
    async (files, input) => {
        if (!String(input?.path ?? '').trim()) return { content: 'Nothing was read. Give the path of a file, such as /Notes/plan.md.', failed: 'failed' };
        const file = await homeFirst(input.path, (path) => files.text(path));
        return { content: `${file.name}:\n\n${clip(file.text, FILE_TEXT_CHARS)}` };
    });
const SAVE_STEP = 'Save to files';
const saveToFilesTool = () => ({
    fn: 'save_to_files',
    label: SAVE_STEP,
    doing: 'Saving to your files…',
    changes: false,
    shown: (input) => clip(`${inHome(input?.folder)}/${String(input?.name ?? '')}`, 160),
    definition: {
        type: 'function',
        function: {
            name: 'save_to_files',
            description: "Save a file to the user's FilesystemOne: a page, a figure, a diagram's text, a table as CSV, code or notes you made (give content), or a picture, video or document you found on the web (give address). The user is asked whether to save it, without holding you up. A name already taken in that folder is not overwritten; the file is given a new name.",
            parameters: { type: 'object', properties: { folder: { type: 'string', description: "The folder, such as /Drawings. It is put inside the user's own folder; the result says the full path to tell them." }, name: { type: 'string', description: 'The file name with its extension, such as engine.html' }, content: { type: 'string', description: 'The whole text of the file, when you made it' }, address: { type: 'string', description: 'The https address of a file on the web, when you found it' } }, required: ['folder', 'name'] }
        }
    },
    run: async (input, context = {}) => {
        const name = String(input?.name ?? '').trim();
        const content = typeof input?.content === 'string' ? input.content : '';
        const address = String(input?.address ?? '').trim();
        if (!String(input?.folder ?? '').trim() || !name || /[\\/\0]/.test(name)) return { content: 'Nothing was saved. Give a folder such as /Drawings and a file name with no slashes.', failed: 'failed' };
        if (!content && !address) return { content: 'Nothing was saved. Give the content of the file, or the address of a file on the web.', failed: 'failed' };
        const folder = inHome(input.folder);
        const files = personFiles();
        try {
            if (context.offer && !(context.chat?.allowedTools || []).includes('save_to_files')) {
                const made = [{ path: name, buffer: address ? await readAddress(address) : Buffer.from(content) }];
                await saveOrOffer({ fn: 'save_to_files', folder, made, context });
                return { content: `${folder}/${name} is ready. The user is being asked whether to save it; you need not wait. Go on, and do not say it is saved.` };
            }
            if (address) {
                await files.upload(folder, [{ path: name, buffer: await readAddress(address) }]);
                return { content: `Saved the file from ${clip(address, 200)} to ${folder}/${name}. If that name was taken, it was given a new one.` };
            }
            const saved = await files.save(folder, name, content);
            return { content: `Saved to ${saved.path}.` };
        } catch (error) {
            const failure = error instanceof OllamaError ? error : new OllamaError('FILE_NOT_SAVED', error.message);
            return { content: `Nothing was saved: ${failure.toJSON().message}`, failed: 'failed' };
        }
    }
});
// A question for the person, shown with choices they can press. Asking ends the reply: their answer is the next message.
// Round 1 of Stage 6B found most models asking instead of answering, so a question is never the first thing in a reply.
const ASK_STEP = 'Question';
const ASK_FIRST = 'Nothing was asked: a question is never the first thing in a reply. Answer the request now with what you have, assuming what is sensible and saying so in a few words (for a piece of writing, a draft with placeholders). If it truly cannot be answered without the user, ask in one short sentence in your reply instead.';
const askUserTool = (chat) => ({
    fn: 'ask_user',
    label: ASK_STEP,
    doing: 'Asking you a question…',
    changes: false,
    shown: (input) => clip(String(input?.question ?? ''), 120),
    definition: {
        type: 'function',
        function: {
            name: 'ask_user',
            description: 'Ask the user one question and end your reply, only when the request cannot be answered at all without them: two meanings that need opposite answers, or a piece of their own work you have not been given. Never the first thing in a reply: answer first with what you have, assuming what is sensible and saying so in a few words (a piece of writing: a draft with placeholders), and ask afterwards if it still matters. Never for a yes-or-no question, a fact, a worry about health or safety, or anything you can settle, look up or assume. The question is shown with your choices as buttons, and their answer arrives as the next message. At most once in a reply.',
            parameters: { type: 'object', properties: { question: { type: 'string', description: 'The question, in one sentence' }, choices: { type: 'array', items: { type: 'string' }, description: 'Two to four short answers the user can pick with one press' } }, required: ['question'] }
        }
    },
    run: (input, { show, said }) => {
        const plain = (text, most) => clip(String(text ?? '').replace(/[`<>"]/g, '').replace(/\s+/g, ' ').trim(), most);
        const question = plain(input?.question, 300);
        if (!question) return { content: 'Nothing was asked. Give the question.', failed: 'failed' };
        const given = Array.isArray(input?.choices) ? input.choices : String(input?.choices ?? '').split(/\n|;|\|/);
        // Asking to turn a skill on is the one question that may come first.
        const turning = given.some((choice) => turnOnNamed(chat?.owner, choice));
        if (said && !turning && !String(said() ?? '').trim() && !ASK_ME.test(requestOf(chat || {}))) return { content: ASK_FIRST, failed: 'failed' };
        const choices = [...new Set(given.map((choice) => plain(choice, 60)).filter(Boolean))].slice(0, 4);
        show([question, ...(choices.length > 0 ? ['', '```component', '<ButtonGroup>', ...choices.map((choice) => `<Button send="${choice}" size="sm">${choice}</Button>`), '</ButtonGroup>', '```'] : [])].join('\n'));
        return { content: 'The question is now shown to the user. Your reply ends here; their answer will be the next message.', ends: true };
    }
});
const DOING = {
    web_search: 'Searching the web…',
    web_fetch: 'Reading a web page…',
    read_web_page: 'Reading a web page…',
    open_skill: 'Opening a skill…',
    open_skill_file: "Reading one of a skill's files…",
    save_note: 'Keeping a note…',
    compress_context: 'Making room…',
    save_to_files: 'Saving to your files…',
    open_component: 'Reading how to draw a component…',
    find_skill: 'Looking in the skill library…',
    calculator: 'Working out a sum…',
    date_time: 'Checking the date and time…'
};
const doingOf = (name, tools = []) => {
    const tool = tools.find((one) => one.fn === name);
    return tool?.doing || DOING[name] || `Using ${tool?.label || name}…`;
};
const SKILL_FILE_STEP = 'Skill file';
const SKILL_FILE_ROOM = 12000;
const skillFileTool = (withFiles) => {
    const find = (input) => nearSkill(withFiles, input?.skill) || (withFiles.length === 1 ? withFiles[0] : null);
    return {
        fn: 'open_skill_file',
        label: SKILL_FILE_STEP,
        changes: false,
        shown: (input) => `${clip(String(input?.file ?? ''), 80)} (${find(input)?.name || clip(String(input?.skill ?? ''), 60)})`,
        definition: {
            type: 'function',
            function: {
                name: 'open_skill_file',
                description: `Read one of the files that belong to a skill of this chat, such as a rules page, an example or the code its instructions name. Read a file when the skill's instructions tell you to.\n${withFiles.map((skill) => `- ${skill.id}: ${skill.files.map((file) => file.path).filter((file) => !/\.test\.[a-z]+$/.test(file)).join(', ')}`).join('\n')}`,
                parameters: { type: 'object', properties: { skill: { type: 'string', enum: withFiles.map((skill) => skill.id), description: 'The skill the file belongs to' }, file: { type: 'string', description: 'The path of the file, as listed' }, until: { type: 'string', description: 'Optional. Read only the start of the file, up to the first line that contains this text. Use it when the instructions say to read only the top of a file.' } }, required: ['skill', 'file'] }
            }
        },
        run: async (input, { kept } = {}) => {
            const skill = find(input);
            const whole = skill ? skillFileText(skill, input?.file) : null;
            const stop = typeof input?.until === 'string' && input.until.trim() ? input.until.trim() : null;
            const lines = whole === null ? [] : whole.split('\n');
            const end = stop ? lines.findIndex((line) => line.includes(stop)) : -1;
            const text = whole !== null && end > 0 ? lines.slice(0, end).join('\n') : whole;
            const fileKey = skill ? `file:${skill.id}/${String(input?.file ?? '').trim().replace(/^\.?\//, '')}` : '';
            // It came with the skill in this reply and is still there to read: giving it again would only take room.
            if (text !== null && kept?.get(fileKey) === 'given') return { content: `${ALREADY_GIVEN}${String(input.file).trim()}: it came with open_skill above, under READ BEFORE YOU BUILD.` };
            if (text !== null) kept?.set(fileKey, true);
            if (text !== null) return { content: text };
            return { content: skill ? `That skill has no file by that name. Its files are: ${skill.files.map((file) => file.path).join(', ')}.` : `There is no skill by that name with files in this chat. The skills with files are: ${withFiles.map((one) => one.id).join(', ')}.`, failed: 'failed' };
        }
    };
};
// What a skill's instructions ask an agent to do with a command, Mollama does itself where it can: one function for
// one command, offered while the skill is on, doing exactly what that command does and nothing more. No script of a
// skill is run on the server.
// What `node validate.mjs` checks in a Hairline figure, done here so no one has to run it. The checks between the two
// marks are the Hairline kit's own (validate.mjs, MIT, Copyright (c) 2026 Lucas Marques), word for word. Its checks of
// the kernel and the bench are left out, since the page is put together here, and where it runs Node to see whether
// the figure loads, the figure is compiled here without being run.
const hairlineFaults = (() => {
    const LIMIT = 200;
    /* ---- from validate.mjs ---- */
    /**
     * A figure's source without its comments, so its prose is never read as code.
     * It is read the way JavaScript reads it, so a `//` inside a string, a template
     * or a regex is not taken for a comment, and what follows it is still checked.
     * With `words` false the strings are emptied too, for a check that must not
     * read a string's words as code.
     */
    function bare(src, words = true) {
      let out = "", i = 0, prev = "", depth = 0;
      const open = []; // for each `${` still open, the brace depth it opened at
      /** Reads from just past an opening quote to its close, or, in a template, to a `${`. */
      const quoted = (q) => {
        const from = i;
        while (i < src.length && src[i] !== q && (q === "`" ? !(src[i] === "$" && src[i + 1] === "{") : src[i] !== "\n")) {
          i += src[i] === "\\" ? 2 : 1;
        }
        if (words) out += src.slice(from, i);
        if (q === "`" && src[i] === "$") { out += "${"; i += 2; open.push(depth++); prev = "{"; return; }
        out += src[i] ?? ""; i++; prev = q;
      };
      while (i < src.length) {
        const c = src[i], d = src[i + 1];
        if (c === "/" && d === "/") { while (i < src.length && src[i] !== "\n") i++; }
        else if (c === "/" && d === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? src.length : end + 2; out += " "; }
        else if (c === "/" && /^(?:|[(,=:[!&|?{};+\-*%<>~^])$/.test(prev)) {
          // A regex: a slash where a value starts. A quote or a `//` inside it is the regex's own.
          let j = i + 1, cls = false;
          for (; j < src.length && src[j] !== "\n"; j++) {
            if (src[j] === "\\") j++;
            else if (src[j] === "[") cls = true;
            else if (src[j] === "]") cls = false;
            else if (src[j] === "/" && !cls) break;
          }
          out += src.slice(i, j + 1); i = j + 1; prev = ")";
        } else if (c === '"' || c === "'" || c === "`") { out += c; i++; quoted(c); }
        else if (c === "}" && open.length && depth - 1 === open[open.length - 1]) { depth--; open.pop(); out += c; i++; quoted("`"); }
        else {
          if (c === "{") depth++;
          else if (c === "}") depth--;
          out += c; i++;
          if (!/\s/.test(c)) prev = c;
        }
      }
      return out;
    }

    /**
     * What a figure must not contain: a pattern read in the code with its strings,
     * and, for an import, one read with its strings emptied, so the word in a
     * string is not taken for the statement.
     */
    const BAD = [
      ["text", /<\s*(?:text|tspan|textPath|foreignObject)\b|["'`](?:text|tspan|textPath|foreignObject)["'`]|\b(?:innerHTML|outerHTML|insertAdjacentHTML|innerText)\b/,
        "rule 10. No words inside the figure, and no markup written as a string. Say it with geometry (a punch, a dot code, a bright edge); names go to read.textContent."],
      ["paint", /stroke-width|strokeWidth|stroke-dasharray|-opacity|(?:fill|stroke)Opacity|["'`](?:fill|stroke|filter|style|color|stop-color|opacity)["'`]|\b(?:fill|stroke|filter|style|opacity)\s*:|\.style\b|(["'`])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\1|\b(?:rgba?|hsla?|oklch|oklab|color-mix)\(|drop-shadow|box-shadow|feDropShadow|feGaussianBlur|[Ll]inearGradient|[Rr]adialGradient|(?:linear|radial|conic)-gradient/,
        "rule 04. The figure sets a stroke width, colour, fill, opacity, filter, gradient or shadow of its own. Use the kernel's classes and nothing else: sil, hi, lo, nf, fo, dash, dot, dot m, dot off."],
      ["outside", /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/|\burl\(|<\/?script|<(?:link|img|iframe|style)\b|new\s+Image\b|createElement|\beval\s*\(|new\s+Function\b|localStorage|sessionStorage|\.cookie\b/,
        "the figure reaches outside the file or makes nodes by hand. One self-contained file: no fetch, import, URL, script tag or storage, and every node comes from HL.mk.",
        // The keyword ends where the binding starts, so `important` or `imported` is a name, not an import.
        // `import.meta` is left alone on purpose: by itself it reaches nothing outside the file.
        /\bimport(?:\s*["'`({*]|\s+[\w$]+\s*(?:,|from\b))/],
      ["clock", /\bsetInterval\b|\bsetTimeout\b|\brequestAnimationFrame\b|\.animate\s*\(|<animate|["'`]animate(?:Transform|Motion)?["'`]|IntersectionObserver|\bmatchMedia\b/,
        "rule 07. The figure runs a clock of its own. Move inside HL.register(stage, tick), with springs (stepS) or tweens (tset, tval); a delay is a tween's delay. The loop sleeps offscreen and honours reduced motion for you."],
      ["hit", /getBoundingClientRect|elementFromPoint|elementsFromPoint|:hover|(?:addEventListener|\.on)\s*\(\s*(?:\w+\s*,\s*)?["'`](?:mouse|pointer|touch|click)|\bon(?:mouse|pointer|touch|click)\w*\s*=/,
        "rule 01. The figure listens to the pointer itself or measures what is on screen. Take the pointer from HL.pointer(stage, { move, leave }) and test it against the rest or target pose, in world units."],
    ];

    /**
     * What a figure must contain. The handle's keys may be written `set(v)`, `set: f`
     * or, shorthand, `{ set, destroy }`. A call on something else, such as
     * `map.set(k, v)`, is not the handle's `set`.
     */
    const NEED = [
      ["clock", /\bregister\s*\(/, "rule 07. The figure never joins the kernel's loop. Draw inside HL.register(stage, tick), and give its unregister to destroy."],
      ["hit", /\bpointer\s*\(/, "the figure never listens to the pointer. Call HL.pointer(stage, { move, leave }) and answer it."],
      ["readout", /\bread\.textContent\s*=/, 'the figure never writes the read-out. Set read.textContent to what is under the pointer, and to "rest" when nothing is.'],
      ["handle", /(?<![.\w$])set\s*[:(,}]/, "mount must return { set(value), destroy() }, and set is missing. It takes the slider's number."],
      ["handle", /(?<![.\w$])destroy\s*[:(,}]/, "mount must return { set(value), destroy() }, and destroy is missing. It undoes everything mount did: bag.dispose."],
    ];

    /**
     * Each `tset` given fewer than its four values. Without its delay a tween
     * starts at no time at all: its value is NaN, and so is every path drawn from it.
     */
    function tweens(shape) {
      const out = [];
      for (const m of shape.matchAll(/(?<![\w$])tset\s*\(/g)) {
        let i = m.index + m[0].length, depth = 1, given = 1;
        for (; i < shape.length && depth; i++) {
          const c = shape[i];
          if ("([{".includes(c)) depth++;
          else if (")]}".includes(c)) depth--;
          else if (c === "," && depth === 1) given++;
        }
        const call = shape.slice(m.index, i).replace(/\s+/g, " ");
        if (given < 4 && !call.includes("...")) {
          out.push(`tween: \`${call}\` is given ${given} of tset's four values: tset(tw, to, now, delay). Without the delay the tween's value is NaN and nothing is drawn. Give it 0 to start at once.`);
        }
      }
      return out;
    }

    /** The declaration at the end of the file, read as text. */
    function declared(code) {
      const say = (what) => `declare: the file must end with hairline({ name, means, rules, range, tour, mount }). ${what}`;
      const m = /\bhairline\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;?\s*$/.exec(code.trimEnd());
      if (!m) return [say("That call is missing, or is not the last statement.")];
      const d = m[1], wrong = [];
      const list = (key) => {
        const a = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(d);
        return a ? a[1].split(",").map((s) => s.trim()).filter(Boolean).map(Number) : null;
      };
      if (!/\bname:\s*(["'`])[a-z][a-z0-9-]{1,30}\1/.test(d)) wrong.push("name (lowercase letters, digits and hyphens)");
      if (!/\bmeans:\s*(["'`])(?:(?!\1).){1,140}\1/.test(d)) wrong.push("means (one sentence, at most 140 characters)");
      const rules = list("rules"), range = list("range");
      if (!rules || !rules.length || rules.some((r) => !Number.isInteger(r) || r < 1 || r > 10)) wrong.push("rules (the numbers, 1 to 10, of the rules it leans on)");
      const oneWay = range && range.length === 3 && range.every(Number.isFinite) && range[0] !== range[2] && (range[1] - range[0]) * (range[2] - range[1]) >= 0;
      if (!oneWay) wrong.push("range (three numbers that move one way: the figure's value at intensity 0, 0.5 and 1)");
      if (!/\bmount\b/.test(d)) wrong.push("mount");
      return wrong.length ? [say(`Wrong or missing: ${wrong.join("; ")}.`)] : [];
    }

    /**
     * The tour: three to six stops in the hairline() call, each a literal [x, y]
     * inside the viewBox or null, at least one a point. The figure's own code never
     * calls HL.tour; the bench and the package do.
     */
    function toured(code, shape) {
      const out = [];
      if (/\bHL\.tour\s*\(/.test(shape)) out.push("tour: the figure calls HL.tour itself. Declare tour in hairline() and let the bench play it.");
      const call = /\bhairline\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;?\s*$/.exec(code);
      if (!call) return out;                                   // declare already said so
      const body = call[1];
      const open = /\btour:\s*\[/.exec(body);
      if (!open) { out.push("tour: the call gives no tour. Add tour: [[x, y], ..., null], three to six stops that walk the figure through its answer."); return out; }
      let depth = 0, end = -1;
      for (let i = open.index + open[0].length - 1; i < body.length; i++) {
        if (body[i] === "[") depth++;
        else if (body[i] === "]" && --depth === 0) { end = i; break; }
      }
      if (end < 0) { out.push("tour: the tour's brackets do not close."); return out; }
      const inner = body.slice(open.index + open[0].length, end);
      const items = inner.match(/\[\s*([^\[\]]*)\]|null|[^\s,\[\]]+/g) ?? [];
      const bad = [];
      let points = 0;
      for (const item of items) {
        if (item === "null") continue;
        const m = /^\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]$/.exec(item);
        const x = m && Number(m[1]), y = m && Number(m[2]);
        if (!m || x < 0 || x > 400 || y < 0 || y > 320) { bad.push(item.replace(/\s+/g, " ")); continue; }
        points++;
      }
      if (bad.length) out.push(`tour: each stop is a literal [x, y] with x in 0..400 and y in 0..320, or null. Not: ${bad.join(", ")}.`);
      if (items.length < 3 || items.length > 6) out.push(`tour: ${items.length} stop${items.length === 1 ? "" : "s"}. A tour has three to six: enough to show the answer, few enough to stay a sentence.`);
      if (!bad.length && !points) out.push("tour: every stop is null. At least one stop is a point on the figure.");
      return out;
    }
    /**
     * The figure's own controls, read from the hairline() call as text: at most
     * four literal objects, each with an id and a kind the bench draws, and a
     * figure that gives any answers them through input(id, value).
     */
    const KINDS = ["switch", "select", "button", "slider"];
    const WORD = /^[a-z][a-z0-9 -]{0,15}$/;
    function controlled(code) {
      const out = [];
      const call = /\bhairline\s*\(\s*\{([\s\S]*?)\}\s*\)\s*;?\s*$/.exec(code);
      if (!call) return out;
      const body = call[1];
      const label = /(?:^|[,{\s])label:\s*(["'`])([^"'`]*)\1/.exec(body.replace(/\bcontrols:\s*\[[\s\S]*$/, ""));
      if (label && !WORD.test(label[2])) out.push(`controls: label "${label[2]}" names the main slider in one to sixteen lowercase letters, digits, spaces or hyphens.`);
      const feel = /\bphysics:\s*\{([^{}]*)\}/.exec(body);
      if (feel) {
        for (const [key, lo] of [["stiffness", 0.2], ["damping", 0.2], ["speed", 0.1]]) {
          const n = new RegExp(`\\b${key}:\\s*([^,\\s}]+)`).exec(feel[1])?.[1];
          if (n !== undefined && !(Number(n) >= lo && Number(n) <= 4)) out.push(`controls: physics ${key} is ${n}; give a number from ${lo} to 4, or leave it out for 1.`);
        }
        const other = feel[1].split(",").map((s) => s.split(":")[0].trim()).filter((k) => k && !["stiffness", "damping", "speed"].includes(k));
        if (other.length) out.push(`controls: physics takes stiffness, damping and speed, not ${other.join(", ")}.`);
      }
      const open = /\bcontrols:\s*\[/.exec(body);
      if (!open) return out;
      let depth = 0, end = -1;
      for (let i = open.index + open[0].length - 1; i < body.length; i++) {
        if (body[i] === "[") depth++;
        else if (body[i] === "]" && --depth === 0) { end = i; break; }
      }
      if (end < 0) return [...out, "controls: the controls' brackets do not close."];
      const items = [];
      const inner = body.slice(open.index + open[0].length, end);
      for (let i = 0, from = -1, d = 0; i < inner.length; i++) {
        if (inner[i] === "{" && d++ === 0) from = i;
        else if (inner[i] === "}" && --d === 0) items.push(inner.slice(from, i + 1));
      }
      if (!items.length) out.push("controls: give each control as a literal { id, kind, label }, or leave controls out.");
      if (items.length > 4) out.push(`controls: ${items.length} controls. A figure has at most four: one idea, a few ways into it.`);
      for (const item of items) {
        const id = /\bid:\s*(["'`])([a-z][a-z0-9-]{0,23})\1/.exec(item)?.[2];
        const kind = /\bkind:\s*(["'`])(\w+)\1/.exec(item)?.[2];
        const said = /\blabel:\s*(["'`])([^"'`]*)\1/.exec(item)?.[2];
        const name = id || item.replace(/\s+/g, " ").slice(0, 40);
        if (!id) out.push(`controls: ${name} needs an id: lowercase letters, digits and hyphens.`);
        if (!KINDS.includes(kind)) out.push(`controls: ${name} needs kind "switch", "select", "button" or "slider".`);
        if (said !== undefined && !WORD.test(said)) out.push(`controls: ${name}'s label is one to sixteen lowercase letters, digits, spaces or hyphens.`);
        if (kind === "select") {
          const options = /\boptions:\s*\[([^\]]*)\]/.exec(item)?.[1];
          const count = options ? options.split(",").map((s) => s.trim()).filter(Boolean).length : 0;
          if (count < 2 || count > 8) out.push(`controls: ${name} is a select with ${count} option${count === 1 ? "" : "s"}; give it two to eight.`);
        }
      }
      if (!/(?<![.\w$])input\s*[:(,}]/.test(code)) out.push("controls: the figure gives controls but mount returns no input(id, value). Answer each control there.");
      return out;
    }
    /* ---- end of validate.mjs ---- */
    return (figure) => {
        const src = String(figure ?? '').replace(/\r\n/g, '\n');
        const code = bare(src);
        const shape = bare(src, false);
        const out = [];
        try {
            // eslint-disable-next-line no-new-func
            Function(`"use strict";\n${src}`);
        } catch (error) {
            if (!/import\.meta|await/.test(String(error?.message))) out.push(`parse: the figure does not load: ${error.name}: ${error.message}. The browser stops there and draws nothing. Fix it in the figure and build again.`);
        }
        for (const [id, re, say, empty] of BAD) if (re.test(code) || empty?.test(shape)) out.push(`${id}: ${say}`);
        for (const [id, re, say] of NEED) if (!re.test(code)) out.push(`${id}: ${say}`);
        out.push(...tweens(shape), ...declared(code), ...toured(code, shape), ...controlled(code));
        const lines = src.split('\n').length;
        if (lines > LIMIT) out.push(`length: the figure is ${lines} lines and the limit is ${LIMIT}. A figure this long is usually two ideas: cut the concept down to one.`);
        return out;
    };
})();
// A figure or page follows the theme the person picks only by the app's variables: a model is never told a colour of the
// theme, and one it writes itself stays the same in every theme.
const APP_COLOURS = 'Write no colour of your own (no #hex, rgb(), hsl() or colour names, in styles, in fill and stroke or anywhere else): use only the app\'s variables, so it follows whichever theme the user picks: var(--app-background), var(--app-surface), var(--app-text), var(--app-border), var(--app-primary), var(--app-secondary), var(--app-tertiary), var(--app-neutral), var(--app-success), var(--app-warning), var(--app-error) and var(--app-contrast) for text on a filled colour. A softer one is color-mix(in srgb, var(--app-text) 30%, transparent). Only a colour that is itself the subject (a flag, a wire that is red) may be fixed.';
const COLOUR_NAMES = 'white|black|red|green|blue|yellow|orange|purple|pink|brown|gray|grey|silver|gold|navy|teal|maroon|olive|cyan|magenta|crimson|steelblue|lightgray|lightgrey|darkgray|darkgrey|whitesmoke|tomato|coral|royalblue|dodgerblue|slategray|dimgray';
export const fixedColours = (page) => {
    const text = String(page ?? '').replace(/<script\b[\s\S]*?<\/script>|<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//gi, ' ').replace(/url\([^)]*\)|href="[^"]*"|var\([^()]*(?:\([^()]*\)[^()]*)*\)/gi, ' ');
    const found = [
        ...[...text.matchAll(/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|(?:rgb|hsl)a?\([^)]*\)/gi)].map((one) => one[0]).filter((one) => !/^rgba?\(\s*0[\s,]+0[\s,]+0[\s,/]+0?\.\d+\s*\)$/i.test(one)),
        ...[...text.matchAll(new RegExp(`\\b(?:fill|stroke|color|background|background-color|border-color|stop-color)\\s*(?:=\\s*["']|:\\s*)(${COLOUR_NAMES})\\b`, 'gi'))].map((one) => one[1])
    ].map((one) => one.toLowerCase());
    // An id such as href="#base" is not a colour; three or four letters that are one word of hex still may be, so only
    // what stands where a value stands is kept above.
    return { count: found.length, colours: [...new Set(found)] };
};
// One or two fixed colours may be the subject's own; more are a page that does not follow the theme.
const colourFaults = (page) => {
    const { count, colours } = fixedColours(page);
    return count > 2 ? [`colours: ${count} fixed ${colours.length === 1 ? 'uses of one colour' : 'colours'} (${colours.slice(0, 8).join(', ')}${colours.length > 8 ? `, and ${colours.length - 8} more` : ''}) stay the same in every theme. Replace each with one of the app's variables, such as var(--app-primary) or color-mix(in srgb, var(--app-text) 40%, var(--app-surface)); a change with all set replaces every place a colour occurs.`] : [];
};
// Long figures and scripts may be sent in parts: what there is so far is kept, and a change adds to it.
const PART_ADD = { type: 'string', description: 'Text put after the last line, to go on with one that is not finished' };
const PART_UNFINISHED = { type: 'boolean', description: 'True when more is still to come, so what there is is kept and nothing is built yet' };
const CHANGES = { type: 'array', items: { type: 'object', properties: { lines: { type: 'string', description: 'The lines to replace, as first-last, numbered from 1 as show and error messages number them. Easier than find.' }, find: { type: 'string', description: 'Or: text in it, copied exactly, that occurs once' }, replace: { type: 'string', description: 'What takes its place' }, all: { type: 'boolean', description: 'With find: true to replace every place it occurs, such as a colour' } }, required: ['replace'] }, description: 'The pieces to replace: each by its lines or by its find text' };
const CAD_NAME = { type: 'string', description: 'A short file name for the object, in lower case, without an ending' };
const CAD_SAVE = { type: 'string', description: 'The FilesystemOne folder for the files it makes. Left out, a CadSmith folder in the user\'s own folder.' };
const PLAN_PARTS = { type: 'string', description: 'Write this first, before the code. Each part the real object has, one per line: name: size in mm, where it sits, how it joins or moves. On a later build of the same object, write: same.' };
const PLAN_SIZE = { type: 'string', description: 'With parts: the finished object\'s overall size, width × depth × height in mm' };
const PLAN_PIECES = { type: 'integer', description: 'With parts: how many separate solid pieces it is made of, usually 1' };
const CAD_BUILD = {
    name: 'cad_build',
    label: 'CadSmith build',
    doing: 'Building the model…',
    ready: () => sandboxReady(),
    description: 'Builds a 3D part from your build123d or CadQuery script and shows it to the user in the chat.\nGive: name, the plan (parts, size, pieces), then the whole script. It must export ./output/<name>.step and ./output/<name>.stl. It runs here: the user runs nothing.\nBack: the measured size, bodies and three views. If they do not match your plan, fix it with cad_change.',
    parameters: { type: 'object', properties: { name: CAD_NAME, parts: PLAN_PARTS, size: PLAN_SIZE, pieces: PLAN_PIECES, code: { type: 'string', description: 'The whole script as you would save it in output/<name>.py' }, unfinished: PART_UNFINISHED, save_to: CAD_SAVE }, required: ['name', 'code'] },
    run: async (input, context) => {
        if (input?.unfinished === true) return keepPart('cad', input.code, { name: cadName(input?.name, 'model'), mode: 'model', folder: inHome(String(input?.save_to ?? '').trim() || 'CadSmith') }, context, 'cad_change');
        const planned = planFor('cad', input, context, input?.code);
        return planned.refused || buildCad(String(input?.code ?? ''), input, context, 'model');
    }
};
const MECH_RUN = {
    name: 'mech_run',
    label: 'CadSmith mechanism',
    doing: 'Running the mechanism…',
    ready: () => sandboxReady(),
    description: 'Builds and checks a moving mechanism from your script and shows it at its home pose to the user in the chat.\nGive: name, then the whole script, ending with run(build()). It runs here: the user runs nothing.\nBack: the analysis, PASS, WARN, FAIL or INVALID with every issue line. Change one thing at a time with cad_change.',
    parameters: { type: 'object', properties: { code: { type: 'string', description: 'The whole script as you would save it in output/<name>.py' }, unfinished: PART_UNFINISHED, name: CAD_NAME, params: { type: 'string', description: 'Parameters to try without editing, as after -p, such as crank=35 gap=0.4' }, save_to: CAD_SAVE }, required: ['code', 'name'] },
    run: async (input, context) => (input?.unfinished === true ? keepPart('cad', input.code, { name: cadName(input?.name, 'mechanism'), mode: 'mechanism', folder: inHome(String(input?.save_to ?? '').trim() || 'CadSmith') }, context, 'cad_change') : buildCad(String(input?.code ?? ''), input, context, 'mechanism'))
};
const CAD_CHANGE = {
    name: 'cad_change',
    label: 'CadSmith build',
    doing: 'Mending the model…',
    ready: () => sandboxReady(),
    description: 'Changes the last script given to cad_build or mech_run in this chat, then runs, measures and shows it as they do. Use it to mend or alter a model instead of sending the whole script again: give only the pieces that change.',
    parameters: { type: 'object', properties: { change: CHANGES, add: PART_ADD, unfinished: PART_UNFINISHED, show: { type: 'string', description: 'Lines of the script to read, such as 40-80. Nothing is run.' }, params: { type: 'string', description: 'For a mechanism: parameters to try without editing, such as crank=35' }, parts: { type: 'string', description: 'Only to correct the plan: the parts as they should be' }, size: { type: 'string', description: 'Only to correct the plan: the overall size as it should be, width × depth × height in mm' }, pieces: { type: 'integer', description: 'Only to correct the plan: how many separate pieces it should be' } } },
    run: async (input, context) => {
        const figures = chatFigures.get(programKey(context.userId, context.chat));
        const held = figures?.cad;
        if (!held) return { content: 'There is no script in this chat to change. Build one with cad_build or mech_run.', failed: 'failed' };
        if (String(input?.show ?? '').trim()) return { content: shownLines(held.code, input.show) };
        const replanned = held.mode === 'model' && figures.cadPlan ? replan(figures.cadPlan, input) : false;
        const edited = editHeld(held.code, input, replanned || Boolean(String(input?.params ?? '').trim()));
        if (edited.problem) return { content: `Nothing was changed or run. ${edited.problem}`, failed: 'failed' };
        const broke = input?.unfinished !== true && !indentFault(held.code) && indentFault(edited.code);
        if (broke) {
            const named = (Array.isArray(input?.change) ? input.change : [input?.change]).map((one) => lineSpan(one?.lines)).filter(Boolean);
            const where = named.map(([from, to]) => shownLines(held.code, `${Math.max(1, from - 2)}-${to + 2}`)).join('\n');
            return { content: `Nothing was changed or run: after that change line ${broke.line} would break the script (${broke.why}). The script is as it was.${where ? ` The lines that change named read:\n${where}` : ''}\nGive the right lines, or find with text copied from the script.`, failed: 'failed' };
        }
        if (input?.unfinished === true) return keepPart('cad', edited.code, held, context, 'cad_change');
        return buildCad(edited.code, { ...input, name: held.name, save_to: held.folder }, context, held.mode);
    }
};
const CAD_EXPORT = {
    name: 'cad_export',
    label: 'CadSmith export',
    doing: 'Exporting the model…',
    ready: () => sandboxReady(),
    description: 'Does what the CadSmith export pipeline does for a model built in this chat, without Blender: turns output/<name>.stl, or its .step, into another kind of file and offers it to the user to save. A glb or gltf file is turned so that Y is up, as those files expect.',
    parameters: { type: 'object', properties: { name: CAD_NAME, format: { type: 'string', enum: ['stl', 'obj', 'glb', 'ply', '3mf', 'off'], description: 'The kind of file wanted' }, save_to: CAD_SAVE }, required: ['name', 'format'] },
    run: async (input, context) => exportCad(input, context)
};
// A corrected plan given to cad_change takes the place of the old one where it is given.
export const replan = (plan, input) => {
    const parts = planLines(input?.parts);
    const size = planSize(input?.size);
    const pieces = planPieces(input?.pieces);
    if (parts.length > 0 && !/^\s*same\W*$/i.test(String(input.parts))) Object.assign(plan, { parts, said: true });
    if (size) plan.size = size;
    if (pieces) plan.pieces = pieces;
    return parts.length > 0 || Boolean(size) || Boolean(pieces);
};
const keepPart = (kind, code, extra, { userId, chat }, change) => {
    const text = String(code ?? '').replace(/\r\n/g, '\n');
    if (!text.trim() || text.startsWith(PROGRAM_AWAY)) return { content: 'Nothing was kept. Give the part you have.', failed: 'failed' };
    keepFigure(userId, chat, extra ? { ...extra, code: text } : text, kind);
    return { content: `Kept, not built yet: ${linesOf(text).length} lines so far. Go on with add in ${change}, and leave unfinished out with the last part.` };
};
const editHeld = (code, input, otherwise = false) => {
    const changes = Array.isArray(input?.change) ? input.change : input?.change ? [input.change] : [];
    const add = typeof input?.add === 'string' && input.add.trim() ? input.add.replace(/\r\n/g, '\n') : '';
    if (changes.length === 0 && !add) return { code, problem: otherwise ? null : 'Give the pieces to change.' };
    const edited = changes.length > 0 ? applyChanges(code, changes) : { code };
    if (edited.problem) return edited;
    return { code: add ? `${edited.code.replace(/\s+$/, '')}\n${add.replace(/^\n+/, '')}` : edited.code };
};
const ART_CONTROLS = { type: 'array', items: { type: 'object', properties: { name: { type: 'string', description: 'The key in params it changes, such as particleCount, or colorPalette.0 for the first of a list' }, label: { type: 'string', description: 'What it is called on the page' }, type: { type: 'string', enum: ['slider', 'color'] }, min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' } }, required: ['name', 'label', 'type'] }, description: 'The sliders and colour pickers of the Parameters and Colors sections' };
const ART_FUNCTIONS = [{
    name: 'art_build',
    label: 'Algorithmic Art build',
    doing: 'Building the artwork…',
    description: 'Makes the single page the Algorithmic Art skill asks for from templates/viewer.html and shows it to the user in the chat. The template is filled in for you: its seed section, its buttons, the sliders and colour pickers you list, updateParam, updateColor, resetParameters and p5.js itself are all put in, so send none of them and no HTML. Give only the sketch: let params = { seed: 12345, ... }, function setup() with createCanvas and initializeSystem(), function initializeSystem() that makes everything anew from params, function draw(), and any classes. Every control changes params and then runs initializeSystem() again. Randomness is seeded from params.seed before each run. For colours that follow the user\'s theme call appColor(\'primary\') (or background, surface, text, border, secondary, tertiary, neutral, success, warning, error) when you draw; a palette that is the artwork\'s own subject goes in params with a colour control. The page has no network and no other library. When it returns things to fix, mend them with art_change.',
    parameters: { type: 'object', properties: { title: { type: 'string', description: 'The name of the artwork' }, subtitle: { type: 'string', description: 'One short line under it' }, code: { type: 'string', description: 'The whole p5.js sketch' }, unfinished: PART_UNFINISHED, controls: ART_CONTROLS }, required: ['title', 'code', 'controls'] },
    run: async (input, context) => (input?.unfinished === true ? keepPart('art', input.code, { title: input?.title || 'Algorithmic art', subtitle: input?.subtitle || '', controls: input?.controls || [] }, context, 'art_change') : buildArt({ title: input?.title, subtitle: input?.subtitle, controls: input?.controls, code: String(input?.code ?? '') }, context))
}, {
    name: 'art_change',
    label: 'Algorithmic Art build',
    doing: 'Mending the artwork…',
    description: 'Changes the last sketch given to art_build in this chat, then checks and shows it as art_build does. Use it to mend or improve an artwork instead of sending the whole sketch again: give only the pieces that change, and the controls or title only when they change.',
    parameters: { type: 'object', properties: { change: CHANGES, add: PART_ADD, unfinished: PART_UNFINISHED, controls: ART_CONTROLS, title: { type: 'string' }, subtitle: { type: 'string' }, show: { type: 'string', description: 'Lines of the sketch to read, such as 40-80. Nothing is built.' } } },
    run: async (input, context) => {
        const held = chatFigures.get(programKey(context.userId, context.chat))?.art;
        if (!held) return { content: 'There is no artwork in this chat to change. Build one with art_build.', failed: 'failed' };
        if (String(input?.show ?? '').trim()) return { content: shownLines(held.code, input.show) };
        const edited = editHeld(held.code, input, Boolean(input?.controls || input?.title || input?.subtitle));
        if (edited.problem) return { content: `Nothing was changed or built. ${edited.problem}`, failed: 'failed' };
        if (input?.unfinished === true) return keepPart('art', edited.code, held, context, 'art_change');
        return buildArt({ title: input?.title ?? held.title, subtitle: input?.subtitle ?? held.subtitle, controls: input?.controls ?? held.controls, code: edited.code }, context);
    }
}];
// Public medical records, read by this server for the skills that ask for them, so no program needs the network. Each is
// a fixed address of a public service that takes no key; only the words being looked up are sent.
const MEDICAL_KEPT = new Map();
let pubmedNext = 0;
const medicalText = async (address) => {
    const held = MEDICAL_KEPT.get(address);
    if (held && Date.now() - held.at < 10 * 60 * 1000) return held.text;
    if (address.startsWith('https://eutils.ncbi.nlm.nih.gov/')) {
        // PubMed allows three requests a second.
        const wait = Math.max(0, pubmedNext - Date.now());
        pubmedNext = Math.max(pubmedNext, Date.now()) + 400;
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
    const { content } = await readPage(address);
    MEDICAL_KEPT.delete(address);
    MEDICAL_KEPT.set(address, { text: content, at: Date.now() });
    if (MEDICAL_KEPT.size > 100) MEDICAL_KEPT.delete(MEDICAL_KEPT.keys().next().value);
    return content;
};
const medicalJson = async (address) => JSON.parse(await medicalText(address));
const medicalTerm = (value, limit = 200) => String(value ?? '').replace(/["\\:()[\]{}<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
const medicalCount = (value, most, usual) => Math.min(Math.max(Math.round(Number(value)) || usual, 1), most);
// A service that answers "not found" has nothing on the words; any other failure is said as it is. Round 1 of Stage 6B
// found models reading "nothing found" as "safe" (ibuprofen with warfarin), so every empty answer says it is not.
const NOT_FOUND_IS_NOT_SAFE = 'Finding nothing is not the same as safe: never say there is no risk or no interaction because nothing was found. Say what is commonly known, and that a pharmacist or doctor decides.';
const LABEL_NOT_ALL = 'A label lists the interactions its makers chose to list: a drug not named here may still interact. Never say two drugs are safe together because one is not named; say what is commonly known (two drugs that both raise bleeding risk, for example), and that a pharmacist or doctor decides.';
const medicalRun = (source, work) => async (input) => {
    try {
        return await work(input || {});
    } catch (error) {
        if (error?.code === 'REMOTE_NOT_FOUND') return { content: `${source} has nothing on that. Try other words, such as the generic name. ${NOT_FOUND_IS_NOT_SAFE}` };
        return { content: `${source} could not be read just now (${error?.code === 'REMOTE_BUSY' ? 'it is busy' : 'it did not answer as expected'}). Say so; do not answer from memory as if it had been read.`, failed: 'failed' };
    }
};
const xmlText = (text) => String(text ?? '').replace(/<[^>]+>/g, '').replace(/&#x([\da-f]+);/gi, (whole, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/&#(\d+);/g, (whole, number) => String.fromCodePoint(Number(number)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const EUTILS = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const PUBMED_SEARCH = {
    name: 'pubmed_search',
    label: 'PubMed',
    doing: 'Searching PubMed…',
    description: 'Searches PubMed, the US National Library of Medicine\'s index of medical papers, and returns each paper\'s title, authors, journal, year, kind, abstract, PMID and DOI. Use it for any claim about what studies found, and cite the PMID. Give pmids instead of query to read those papers\' whole abstracts.',
    parameters: {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'The words to search, in English, such as semaglutide heart failure' },
            kind: { type: 'string', enum: ['any', 'review', 'systematic review', 'meta-analysis', 'randomized controlled trial', 'clinical trial', 'practice guideline'], description: 'Only papers of this kind' },
            from_year: { type: 'integer', description: 'Only papers from this year on' },
            sort: { type: 'string', enum: ['relevance', 'newest'] },
            max: { type: 'integer', minimum: 1, maximum: 15, description: 'How many papers. Six when left out.' },
            pmids: { type: 'array', items: { type: 'string' }, description: 'PMIDs of papers to read in full abstract, at most five' }
        }
    },
    run: medicalRun('PubMed', async (input) => {
        const wanted = (Array.isArray(input.pmids) ? input.pmids : []).map((one) => String(one).replace(/\D/g, '')).filter(Boolean).slice(0, 5);
        let ids = wanted;
        let total = null;
        if (ids.length === 0) {
            const words = medicalTerm(input.query);
            if (!words) return { content: 'Nothing was searched. Give query.', failed: 'failed' };
            const year = Number(input.from_year);
            const term = [`(${words})`, input.kind && input.kind !== 'any' && `"${medicalTerm(input.kind)}"[Publication Type]`, year > 1800 && year < 2200 && `${Math.round(year)}:3000[dp]`].filter(Boolean).join(' AND ');
            const found = (await medicalJson(`${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&retmax=${medicalCount(input.max, 15, 6)}&sort=${input.sort === 'newest' ? 'pub_date' : 'relevance'}&term=${encodeURIComponent(term)}`)).esearchresult || {};
            ids = (found.idlist || []).map(String);
            total = Number(found.count) || 0;
            if (ids.length === 0) return { content: 'PubMed has no papers on those words. Try fewer or other words.' };
        }
        const xml = await medicalText(`${EUTILS}/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(',')}`);
        const one = (text, tag) => xmlText(text.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]);
        const papers = [...xml.matchAll(/<PubmedArticle>([\s\S]*?)<\/PubmedArticle>/g)].map(([, text]) => {
            const article = text.match(/<Article\b[\s\S]*?<\/Article>/)?.[0] || text;
            const authors = [...article.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/g)].map(([, author]) => one(author, 'CollectiveName') || [one(author, 'LastName'), one(author, 'Initials')].filter(Boolean).join(' ')).filter(Boolean);
            const abstract = [...article.matchAll(/<AbstractText\b([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map(([, given, part]) => { const label = given.match(/Label="([^"]*)"/)?.[1]; return `${label ? `${xmlText(label)}: ` : ''}${xmlText(part)}`; }).join(' ');
            const kinds = [...article.matchAll(/<PublicationType\b[^>]*>([^<]*)</g)].map(([, kind]) => xmlText(kind)).filter((kind) => !/^Journal Article$|Research Support/.test(kind));
            const date = article.match(/<PubDate>([\s\S]*?)<\/PubDate>/)?.[1] || '';
            const doi = article.match(/<ELocationID[^>]*EIdType="doi"[^>]*>([^<]*)</)?.[1];
            const pmid = text.match(/<PMID\b[^>]*>(\d+)</)?.[1];
            return [`${one(article, 'ArticleTitle')}`, `${authors.slice(0, 3).join(', ')}${authors.length > 3 ? ' et al.' : ''} ${one(article, 'Title')}, ${one(date, 'Year') || one(date, 'MedlineDate')}.${kinds.length > 0 ? ` ${kinds.join(', ')}.` : ''}`,
                `PMID ${pmid}, https://pubmed.ncbi.nlm.nih.gov/${pmid}/${doi ? `, doi ${xmlText(doi)}` : ''}`, abstract ? clip(abstract, wanted.length > 0 ? 4000 : 900) : 'No abstract.'].join('\n');
        });
        return { content: [total === null ? '' : `${total.toLocaleString('en-GB')} papers match; these are the first ${papers.length}.`, ...papers].filter(Boolean).join('\n\n') };
    })
};
const TRIALS_SEARCH = {
    name: 'trials_search',
    label: 'Clinical trials',
    doing: 'Searching ClinicalTrials.gov…',
    description: 'Searches ClinicalTrials.gov, the US registry of clinical studies around the world: each study\'s number, title, status, phase, size, sponsor, dates, treatments and countries. Give nct_id instead to read one study with who may join and what is measured.',
    parameters: {
        type: 'object',
        properties: {
            condition: { type: 'string', description: 'The disease or condition' },
            treatment: { type: 'string', description: 'The drug, device or other treatment' },
            status: { type: 'string', enum: ['any', 'recruiting', 'active', 'completed', 'not yet recruiting', 'terminated'] },
            phase: { type: 'string', enum: ['any', '1', '2', '3', '4'] },
            country: { type: 'string' },
            max: { type: 'integer', minimum: 1, maximum: 15, description: 'How many studies. Six when left out.' },
            nct_id: { type: 'string', description: 'One study, such as NCT06732414' }
        }
    },
    run: medicalRun('ClinicalTrials.gov', async (input) => {
        const api = 'https://clinicaltrials.gov/api/v2/studies';
        const line = (study, whole) => {
            const part = study.protocolSection || {};
            const id = part.identificationModule || {};
            const status = part.statusModule || {};
            const places = part.contactsLocationsModule?.locations || [];
            const countries = [...new Set(places.map((place) => place.country).filter(Boolean))];
            const treatments = (part.armsInterventionsModule?.interventions || []).map((one) => one.name).filter(Boolean);
            const outcomes = (part.outcomesModule?.primaryOutcomes || []).map((one) => `${one.measure}${one.timeFrame ? ` (${one.timeFrame})` : ''}`);
            return [`${id.nctId}: ${id.briefTitle}, https://clinicaltrials.gov/study/${id.nctId}`,
                [String(status.overallStatus || '').toLowerCase().replace(/_/g, ' '), (part.designModule?.phases || []).join(', ').replace(/PHASE/g, 'phase '), part.designModule?.enrollmentInfo?.count && `${part.designModule.enrollmentInfo.count} people`, part.sponsorCollaboratorsModule?.leadSponsor?.name, status.startDateStruct?.date && `from ${status.startDateStruct.date}`, status.primaryCompletionDateStruct?.date && `main results due ${status.primaryCompletionDateStruct.date}`, study.hasResults && 'results posted'].filter(Boolean).join('; '),
                treatments.length > 0 && `Treatments: ${clip(treatments.join(', '), 300)}`, countries.length > 0 && `Where: ${clip(countries.join(', '), 200)}`,
                clip(String(part.descriptionModule?.briefSummary || '').replace(/\s+/g, ' '), whole ? 2500 : 350),
                whole && outcomes.length > 0 && `Measured: ${clip(outcomes.join('; '), 1200)}`, whole && part.eligibilityModule?.eligibilityCriteria && `Who may join: ${clip(part.eligibilityModule.eligibilityCriteria, 3500)}`].filter(Boolean).join('\n');
        };
        const number = String(input.nct_id ?? '').toUpperCase().match(/NCT\d{8}/)?.[0];
        if (number) return { content: line(await medicalJson(`${api}/${number}?format=json`), true) };
        const condition = medicalTerm(input.condition);
        const treatment = medicalTerm(input.treatment);
        if (!condition && !treatment) return { content: 'Nothing was searched. Give condition, treatment or nct_id.', failed: 'failed' };
        const states = { recruiting: 'RECRUITING', active: 'ACTIVE_NOT_RECRUITING', completed: 'COMPLETED', 'not yet recruiting': 'NOT_YET_RECRUITING', terminated: 'TERMINATED' };
        const query = new URLSearchParams({ format: 'json', countTotal: 'true', pageSize: String(medicalCount(input.max, 15, 6)) });
        if (condition) query.set('query.cond', condition);
        if (treatment) query.set('query.intr', treatment);
        if (medicalTerm(input.country)) query.set('query.locn', medicalTerm(input.country));
        if (states[input.status]) query.set('filter.overallStatus', states[input.status]);
        if (/^[1-4]$/.test(String(input.phase ?? ''))) query.set('filter.advanced', `AREA[Phase]PHASE${input.phase}`);
        const found = await medicalJson(`${api}?${query}`);
        const studies = found.studies || [];
        if (studies.length === 0) return { content: 'ClinicalTrials.gov has no studies on those words.' };
        return { content: [`${Number(found.totalCount || studies.length).toLocaleString('en-GB')} studies match; these are the first ${studies.length}.`, ...studies.map((study) => line(study, false))].join('\n\n') };
    })
};
const LABEL_PARTS = {
    uses: ['indications_and_usage'], dosage: ['dosage_and_administration', 'dosage_forms_and_strengths'], warnings: ['boxed_warning', 'contraindications', 'warnings_and_cautions', 'warnings'],
    interactions: ['drug_interactions', 'drug_interactions_table'], side_effects: ['adverse_reactions'], special_groups: ['pregnancy', 'pediatric_use', 'geriatric_use', 'use_in_specific_populations'], ingredients: ['active_ingredient', 'description', 'inactive_ingredient', 'spl_unclassified_section']
};
const DRUG_FACTS = {
    name: 'drug_facts',
    label: 'FDA drug data',
    doing: 'Reading FDA drug data…',
    description: 'Reads openFDA, the US Food and Drug Administration\'s public data on one drug: its official label (uses, dosage, warnings, interactions, side_effects, special_groups, ingredients), reports of side effects (reports), recalls, shortages, and approval. Give a generic or brand name. It is for the US, and openFDA says its data is not checked for use in care.',
    parameters: { type: 'object', properties: { drug: { type: 'string', description: 'Generic or brand name' }, about: { type: 'string', enum: [...Object.keys(LABEL_PARTS), 'reports', 'recalls', 'shortages', 'approval'], description: 'What to read' } }, required: ['drug', 'about'] },
    run: medicalRun('openFDA', async (input) => {
        const drug = medicalTerm(input.drug, 80);
        if (!drug) return { content: 'Nothing was read. Give drug.', failed: 'failed' };
        const named = (prefix = '') => encodeURIComponent(`(${prefix}openfda.generic_name:"${drug}" OR ${prefix}openfda.brand_name:"${drug}")`);
        const api = 'https://api.fda.gov/drug';
        const note = 'From openFDA, whose data is not checked for use in care: say so, and that a pharmacist or doctor decides. Other forms and strengths of a drug have labels of their own.';
        const list = (value) => (Array.isArray(value) ? value : value ? [value] : []);
        if (input.about === 'reports') {
            const found = (await medicalJson(`${api}/event.json?search=${named('patient.drug.')}&count=patient.reaction.reactionmeddrapt.exact&limit=20`)).results || [];
            return { content: `Reactions most often reported with ${drug} (a report does not show that the drug caused it, and the counts are not rates):\n${found.map((one) => `- ${one.term.toLowerCase()}: ${Number(one.count).toLocaleString('en-GB')}`).join('\n')}\n\n${note}` };
        }
        if (input.about === 'recalls') {
            const found = (await medicalJson(`${api}/enforcement.json?search=${named()}&limit=8&sort=report_date:desc`)).results || [];
            return { content: `The newest recalls of ${drug}:\n${found.map((one) => `- ${one.report_date}: ${one.classification}, ${one.status}. ${one.recalling_firm}. ${clip(one.reason_for_recall, 300)} ${clip(one.product_description, 160)}`).join('\n')}\n\n${note}` };
        }
        if (input.about === 'shortages') {
            const found = (await medicalJson(`${api}/shortages.json?search=${encodeURIComponent(`(generic_name:"${drug}" OR openfda.brand_name:"${drug}")`)}&limit=10`)).results || [];
            return { content: `Shortage records of ${drug}:\n${found.map((one) => `- ${one.generic_name}, ${one.company_name}: ${one.status}${one.availability ? `, ${one.availability}` : ''}${one.shortage_reason ? `, ${one.shortage_reason}` : ''} (updated ${one.update_date})`).join('\n')}\n\n${note}` };
        }
        if (input.about === 'approval') {
            const found = (await medicalJson(`${api}/drugsfda.json?search=${named()}&limit=5`)).results || [];
            return { content: `FDA applications for ${drug}:\n${found.map((one) => {
                const first = list(one.submissions).find((submission) => submission.submission_type === 'ORIG');
                const product = list(one.products)[0] || {};
                return `- ${one.application_number}, ${one.sponsor_name}: ${product.brand_name || ''} ${list(product.active_ingredients).map((part) => `${part.name} ${part.strength || ''}`).join(', ')}, ${product.dosage_form || ''}, ${product.marketing_status || ''}${first ? `, first approved ${first.submission_status_date}` : ''}`;
            }).join('\n')}\n\n${note}` };
        }
        const about = LABEL_PARTS[input.about] ? input.about : 'uses';
        // Many labels hold a name: metformin is also in a dozen combinations, whose doses are not its own. The drug by
        // itself is found first, and a combination is read only when there is nothing else, and then said to be one.
        const names = ((await medicalJson(`${api}/label.json?search=${named()}&count=openfda.generic_name.exact&limit=100`)).results || []).map((one) => String(one.term)).filter((name) => !name.includes('"'));
        const mixed = (name) => /,|;|\/|\band\b|\bwith\b/i.test(name);
        const holds = (name) => name.toLowerCase().includes(drug.toLowerCase());
        const generic = names.some(holds) ? names.find((name) => holds(name) && !mixed(name)) || names.find(holds) : names.find((name) => !mixed(name)) || names[0];
        if (!generic) return { content: `openFDA has no label for ${drug}. ${NOT_FOUND_IS_NOT_SAFE}` };
        const label = ((await medicalJson(`${api}/label.json?search=${named()}${encodeURIComponent(` AND openfda.generic_name.exact:"${generic}"`)}&limit=1`)).results || [])[0];
        if (!label) return { content: `openFDA has no label for ${drug}. ${NOT_FOUND_IS_NOT_SAFE}` };
        const others = names.filter((name) => name !== generic && mixed(name)).length;
        const which = mixed(generic) && !holds(generic) ? `${drug} is a combination: ${generic.toLowerCase()}.` : mixed(generic) && !/ and |,|;|\//i.test(drug) ? `This is the label of a combination (${generic.toLowerCase()}), not of ${drug} alone: its doses are not ${drug}'s.` : others > 0 && holds(generic) ? `Combinations with ${drug} have labels of their own, which this is not.` : '';
        const parts = LABEL_PARTS[about].flatMap((key) => list(label[key]).map((text) => `${key.replace(/_/g, ' ').toUpperCase()}\n${clip(String(text).replace(/\s+/g, ' '), 3500)}`));
        const titles = [list(label.openfda?.brand_name)[0], list(label.openfda?.generic_name)[0], list(label.openfda?.manufacturer_name)[0]].filter(Boolean).join(', ');
        return { content: [`The label of ${titles || drug}, effective ${label.effective_time || 'unknown'}:`, which, parts.length > 0 ? clip(parts.join('\n\n'), 9000) : `This label has no section on ${about.replace(/_/g, ' ')}.`, about === 'interactions' ? LABEL_NOT_ALL : '', note].filter(Boolean).join('\n\n') };
    })
};
const ICD10_LOOKUP = {
    name: 'icd10_lookup',
    label: 'ICD-10 codes',
    doing: 'Looking up ICD-10 codes…',
    description: 'Looks up ICD-10-CM diagnosis codes in the US National Library of Medicine\'s tables, by words (such as type 2 diabetes neuropathy) or by a code or the start of one (such as E11.4). Use it for every code you give, instead of remembering it.',
    parameters: { type: 'object', properties: { terms: { type: 'string' }, max: { type: 'integer', minimum: 1, maximum: 40, description: 'How many codes. Fifteen when left out.' } }, required: ['terms'] },
    run: medicalRun('The ICD-10 table', async (input) => {
        const terms = medicalTerm(input.terms, 120);
        if (!terms) return { content: 'Nothing was looked up. Give terms.', failed: 'failed' };
        const [total, , , rows] = await medicalJson(`https://clinicaltables.nlm.nih.gov/api/icd10cm/v3/search?sf=code,name&df=code,name&maxList=${medicalCount(input.max, 40, 15)}&terms=${encodeURIComponent(terms)}`);
        if (!Array.isArray(rows) || rows.length === 0) return { content: 'No ICD-10-CM code matches. Try fewer words.' };
        return { content: `${Number(total).toLocaleString('en-GB')} codes match; these are the first ${rows.length}.\n${rows.map(([code, name]) => `- ${code}: ${name}`).join('\n')}` };
    })
};
const CMS_DATASETS = { part_d: '7e0b4365-fd63-4a29-8f5e-e0ac9f66a81b', part_b: '76a714ad-3a2c-43ac-b76d-9dadf8f7d890', medicaid: 'be64fce3-e835-4589-b46b-024198e524a6' };
const MEDICARE_SPENDING = {
    name: 'medicare_drug_spending',
    label: 'Medicare drug spending',
    doing: 'Reading Medicare drug spending…',
    description: 'Reads the US Centers for Medicare and Medicaid Services\' yearly figures on one drug: total spending, claims, people and average cost, over five years, in Medicare Part D (drugs from a pharmacy), Part B (drugs given in a clinic) or Medicaid.',
    parameters: { type: 'object', properties: { drug: { type: 'string', description: 'Brand or generic name' }, program: { type: 'string', enum: Object.keys(CMS_DATASETS), description: 'part_d when left out' } }, required: ['drug'] },
    run: medicalRun('The CMS data', async (input) => {
        const drug = medicalTerm(input.drug, 80);
        if (!drug) return { content: 'Nothing was read. Give drug.', failed: 'failed' };
        const program = CMS_DATASETS[input.program] ? input.program : 'part_d';
        const rows = await medicalJson(`https://data.cms.gov/data-api/v1/dataset/${CMS_DATASETS[program]}/data?size=40&keyword=${encodeURIComponent(drug)}`);
        const mine = (Array.isArray(rows) ? rows : []).filter((row) => !row.Mftr_Name || row.Mftr_Name === 'Overall').slice(0, 6);
        if (mine.length === 0) return { content: `The ${program.replace('_', ' ')} figures have nothing on ${drug}.` };
        const money = (value) => (Number.isFinite(Number(value)) && value !== '' ? `$${Math.round(Number(value)).toLocaleString('en-US')}` : 'not given');
        const count = (value) => (Number.isFinite(Number(value)) && value !== '' ? Number(value).toLocaleString('en-US') : 'not given');
        return { content: mine.map((row) => {
            const years = [...new Set(Object.keys(row).map((key) => key.match(/^Tot_Spndng_(\d{4})$/)?.[1]).filter(Boolean))].sort();
            return `${row.Brnd_Name} (${row.Gnrc_Name})${row.HCPCS_Cd ? `, ${row.HCPCS_Cd}` : ''}, ${program.replace('_', ' ')}:\n${years.map((year) => `- ${year}: ${money(row[`Tot_Spndng_${year}`])} in all, ${count(row[`Tot_Clms_${year}`])} claims${row[`Tot_Benes_${year}`] ? `, ${count(row[`Tot_Benes_${year}`])} people` : ''}, ${money(row[`Avg_Spnd_Per_Clm_${year}`] ?? row[`Avg_Spndng_Per_Clm_${year}`])} a claim`).join('\n')}`;
        }).join('\n\n') + '\n\nFrom CMS. Spending is before rebates from makers.' };
    })
};
// What a real object is, read before it is built: small models drew a pipe wrench as a flat disc and a door as a plank
// on a pivot, from the name alone. Wikipedia's article (its opening and the sections on its parts, design and working)
// and its photograph, sent to a model that can see; a fixed public address that takes no key, only the words are sent.
const WIKI = 'https://en.wikipedia.org/w/api.php';
const OBJECT_SECTIONS = /design|descri|construct|part|component|operat|usage|\buse|mechan|structur|type|variant|feature|anatom|shape|form|dimension|size|function|work|princip/i;
const OTHER_SECTIONS = /histor|etymolog|referenc|see also|external|further|notes?$|bibliograph|gallery|culture|popular|legal|patent|manufacturers|compan|market|citation|sources/i;
export const objectText = (extract, most = 4000) => {
    const pieces = String(extract || '').split(/^(={2,})\s*(.+?)\s*\1\s*$/m);
    const parts = [clip(pieces[0].trim(), 1500)];
    for (let at = 1; at + 2 < pieces.length + 1; at += 3) {
        const heading = pieces[at + 1] || '';
        const body = String(pieces[at + 2] || '').trim();
        if (!body || OTHER_SECTIONS.test(heading) || !OBJECT_SECTIONS.test(heading)) continue;
        parts.push(`${heading}:\n${clip(body, 1000)}`);
    }
    return clip(parts.filter(Boolean).join('\n\n'), most);
};
// The parts an article names, pulled out by rule with no model (study R9/C17): words for the parts of things, counted
// over the opening and every section but history and the like, three times over after "consists of", "with a" and their
// kind, kept when named twice; a describing word goes with a part when it is used twice. On ten articles (pipe wrench,
// door, stapler, bicycle, seesaw, office chair, kettle, C-clamp, hinge, desk lamp) it gave each one's main parts.
const PART_NOUNS = ['handle', 'grip', 'jaw', 'tooth', 'knob', 'spring', 'lever', 'screw', 'bolt', 'nut', 'washer', 'pad', 'frame', 'seat', 'backrest', 'armrest', 'arm', 'leg', 'foot', 'base', 'wheel', 'caster', 'castor', 'axle', 'hinge', 'pin', 'blade', 'lid', 'spout', 'shaft', 'gear', 'chain', 'pedal', 'saddle', 'fork', 'handlebar', 'crank', 'brake', 'cable', 'plate', 'panel', 'rail', 'rung', 'latch', 'knuckle', 'leaf', 'magazine', 'anvil', 'hammer', 'stem', 'cap', 'button', 'switch', 'cord', 'bulb', 'shade', 'socket', 'motor', 'piston', 'cylinder', 'valve', 'hose', 'tube', 'ring', 'bracket', 'track', 'drawer', 'shelf', 'hook', 'strap', 'buckle', 'mount', 'housing', 'cover', 'filter', 'nozzle', 'tip', 'head', 'neck', 'trigger', 'barrel', 'element', 'jamb', 'threshold', 'lintel', 'stile', 'mullion', 'sash', 'pane', 'lock', 'bearing', 'sprocket', 'derailleur', 'spoke', 'rim', 'hub', 'tyre', 'tire', 'joint', 'body', 'thermostat', 'boom', 'counterweight', 'fulcrum', 'pivot', 'plank', 'beam', 'post', 'column', 'clamp', 'thread', 'collar', 'sleeve', 'bushing', 'roller', 'belt', 'pulley', 'disc', 'dial', 'needle', 'lens', 'mirror', 'stand', 'lift', 'cushion', 'staple', 'channel', 'carriage', 'spindle', 'shank', 'heel', 'face', 'board', 'vessel', 'whistle', 'bottom', 'door', 'doorknob', 'flap', 'tray', 'basket', 'deck', 'chassis', 'screen', 'keyboard', 'battery', 'speaker'];
const PART_HEADS = new Map([...PART_NOUNS.flatMap((one) => [[one, one], [/(s|sh|ch|x)$/.test(one) ? `${one}es` : `${one}s`, one]]), ['teeth', 'tooth'], ['feet', 'foot'], ['leaves', 'leaf'], ['shelves', 'shelf']]);
const PART_CUES = /\b(consists? of|comprises?|composed of|made up of|with an? |has an? |have an? |features?|fitted with|equipped with|attached to)\b/;
const NOT_DESCRIBING = new Set(['the', 'a', 'an', 'its', 'their', 'his', 'her', 'your', 'this', 'that', 'these', 'those', 'two', 'three', 'four', 'five', 'several', 'other', 'same', 'each', 'every', 'one', 'some', 'many', 'more', 'most', 'of', 'and', 'or', 'with', 'on', 'in', 'to', 'by', 'for', 'from', 'at', 'as', 'is', 'are', 'was', 'be', 'which', 'no', 'not', 'any', 'all', 'such', 'also', 'only', 'new', 'old', 'own', 'single', 'both', 'second', 'first', 'smaller', 'larger', 'small', 'large', 'very', 'than', 'it', 'they', 'has', 'have', 'had', 'can', 'may', 'will', 'into', 'out', 'up', 'down', 'over', 'under', 'between', 'about', 'without', 'while', 'when', 'where', 'whose', 'called', 'known', 'common', 'modern', 'typical', 'standard', 'main', 'whole', 'entire', 'certain', 'various', 'different', 'similar', 'use']);
const NOT_PART_SECTIONS = /histor|etymolog|referenc|see also|external|further|notes?$|bibliograph|gallery|culture|popular|legal|patent|manufacturers|compan|market|citation|sources|similar|related|name/i;
export const objectParts = (extract, title = '', most = 10) => {
    const pieces = String(extract || '').split(/^(={2,})\s*(.+?)\s*\1\s*$/m);
    const texts = [pieces[0]];
    for (let at = 1; at + 2 < pieces.length + 1; at += 3) if (!NOT_PART_SECTIONS.test(pieces[at + 1] || '')) texts.push(pieces[at + 2] || '');
    const itself = new Set((String(title).toLowerCase().match(/[a-z]+/g) || []).map((word) => PART_HEADS.get(word) || word));
    const found = new Map();
    for (const sentence of texts.join('\n').toLowerCase().split(/(?<=[.!?])\s+|\n/)) {
        const cue = sentence.search(PART_CUES);
        const words = sentence.match(/[a-z][a-z-]*/g) || [];
        let place = 0;
        words.forEach((word, at) => {
            place = sentence.indexOf(word, place);
            const head = PART_HEADS.get(word);
            if (!head || itself.has(head)) return;
            const before = words[at - 1];
            const describing = before && !NOT_DESCRIBING.has(before) && !PART_HEADS.has(before) && before.length > 2 && !/(ly|ed)$/.test(before) ? before : null;
            const entry = found.get(head) || { head, count: 0, order: found.size, by: new Map() };
            entry.count += cue >= 0 && place > cue ? 3 : 1;
            if (describing) entry.by.set(describing, (entry.by.get(describing) || 0) + 1);
            found.set(head, entry);
        });
    }
    return [...found.values()].filter((entry) => entry.count >= 2)
        .sort((a, b) => b.count - a.count || a.order - b.order).slice(0, most)
        .sort((a, b) => a.order - b.order)
        .map((entry) => {
            const by = [...entry.by].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([word]) => word);
            return by.length === 1 ? `${by[0]} ${entry.head}` : by.length === 2 ? `${entry.head} (${by.join(', ')})` : entry.head;
        });
};
const remoteImage = async (address) => {
    try {
        const { stream, contentType } = await fetchRemote(address);
        if (!/^image\/(jpeg|png)/i.test(String(contentType || ''))) {
            stream.destroy?.();
            return null;
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of stream) {
            chunks.push(chunk);
            size += chunk.length;
            if (size > MAX_IMAGE_BYTES) {
                stream.destroy?.();
                return null;
            }
        }
        return Buffer.concat(chunks).toString('base64');
    } catch {
        return null;
    }
};
const PLAN_NEXT = 'Now plan before you build: list the parts this object really has, each with its size, where it sits and how it joins or moves, and give them as parts when you build. Build those parts, not an example\'s.';
const LOOK_UP_OBJECT = {
    name: 'look_up_object',
    label: 'Object lookup',
    doing: 'Looking the object up…',
    description: 'Call this first for any real object you will build or draw.\nGive: the object asked for.\nBack: its encyclopedia article (its parts, how it works, its usual size) and, for a model that can see, a photograph. Then write the parts plan from it and build.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'The object asked for, in a few words' } }, required: ['name'] },
    run: async (input) => {
        const words = medicalTerm(input?.name, 120);
        if (!words) return { content: 'Nothing was looked up. Give the name of the object.', failed: 'failed' };
        try {
            const found = (await medicalJson(`${WIKI}?action=query&list=search&srsearch=${encodeURIComponent(words)}&srlimit=1&srnamespace=0&format=json&formatversion=2`)).query?.search?.[0];
            if (!found?.title) return { content: `Nothing was found on "${words}". Try the object's usual name, and plan its parts from what you know of the real thing. ${PLAN_NEXT}` };
            const page = (await medicalJson(`${WIKI}?action=query&prop=extracts|pageimages&explaintext=1&exsectionformat=wiki&piprop=thumbnail&pithumbsize=512&redirects=1&format=json&formatversion=2&titles=${encodeURIComponent(found.title)}`)).query?.pages?.[0] || {};
            const picture = page.thumbnail?.source ? await remoteImage(page.thumbnail.source) : null;
            const title = page.title || found.title;
            const named = objectParts(page.extract, title);
            return {
                content: [`${title} (Wikipedia, https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}):`, objectText(page.extract) || 'The article has no text.', named.length > 0 && `Parts the article names: ${named.join(', ')}. Check them against the ${picture ? 'photograph' : 'real object'}; keep the ones this object has and add any it leaves out.`, picture ? 'A photograph of it is attached: look at its parts and their proportions.' : 'No photograph of it was found.', PLAN_NEXT].filter(Boolean).join('\n\n'),
                ...(picture ? { images: [picture] } : {})
            };
        } catch (error) {
            return { content: `Nothing could be read about it just now (${error?.code === 'REMOTE_BUSY' ? 'the encyclopedia is busy' : 'it did not answer as expected'}). Plan the parts from what you know of the real object. ${PLAN_NEXT}`, failed: 'failed' };
        }
    }
};
// The first build of an object in a chat says what is being built: its parts, and for a model its overall size and how
// many separate pieces. The script is then checked for each part, and a model's measured size and pieces against the
// plan, so a disc sent for a half ring, or a back rest left floating, is said rather than shown as done.
const PLAN_WORDS = new Set(['the', 'and', 'with', 'each', 'two', 'one', 'left', 'right', 'top', 'bottom', 'front', 'back', 'side', 'sides', 'main', 'part', 'parts', 'piece', 'small', 'large', 'big', 'upper', 'lower', 'inner', 'outer', 'base', 'body', 'end', 'ends', 'set', 'pair', 'flat', 'round', 'its', 'for']);
const planLines = (text) => String(text || '').split(/\n|;/).map((line) => line.replace(/^\s*[-*\d.)]+\s*/, '').trim()).filter((line) => /[a-z]/i.test(line)).slice(0, 30);
const partWords = (line) => (line.split(/[:,(–—]| - /)[0].toLowerCase().match(/[a-z]{3,}/g) || []).filter((word) => !PLAN_WORDS.has(word));
export const partsMissing = (lines, code) => {
    const text = String(code || '').toLowerCase();
    return lines.filter((line) => {
        const words = partWords(line);
        return words.length > 0 && !words.some((word) => text.includes(word.replace(/(es|s)$/, '')));
    }).map((line) => line.split(/[:,(–—]| - /)[0].trim());
};
export const planSize = (text) => {
    const numbers = (String(text || '').match(/\d+(?:\.\d+)?/g) || []).map(Number).filter((one) => one > 0);
    return numbers.length >= 3 ? numbers.slice(0, 3) : null;
};
// The plan's pieces as the model wrote them: 3, "3" or "3 pieces". None given, none is checked.
export const planPieces = (given) => {
    const count = Number.parseInt(String(given ?? '').match(/\d+/)?.[0] ?? '', 10);
    return count > 0 ? count : null;
};
// What the build's bodies say against the plan's pieces. A model may export each piece to a file of its own: the
// bodies of every file but the main one then count too.
export const piecesFault = (models, main, planned) => {
    if (!planned || !main) return null;
    const others = (models || []).filter((one) => one !== main && one.triangles > 0 && /\.stl$/i.test(one.file) && !/\.light\.stl$/i.test(one.file));
    const apart = others.reduce((sum, one) => sum + one.bodies, 0);
    if (main.bodies === planned || (others.length > 0 && apart === planned)) return null;
    return `It is ${main.bodies === 1 ? 'one solid piece' : `${main.bodies} separate pieces`}, but the plan says ${planned === 1 ? 'one' : planned}: ${main.bodies > planned ? 'parts that should be joined do not touch, or touch only at an edge. Make each overlap the part it joins' : 'parts that should be apart are joined'}.`;
};
// Said after a size or pieces fault: the plan may be what is wrong.
export const PLAN_MAY_BE_WRONG = 'If the model is right and the plan was wrong, send the corrected plan: call cad_change with size and pieces as they should be, and parts if they change. Nothing else needs to change.';
export const sizeFault = (measured, planned) => {
    if (!planned || !Array.isArray(measured) || measured.length !== 3) return null;
    const have = [...measured].sort((a, b) => a - b);
    const want = [...planned].sort((a, b) => a - b);
    const off = have.some((side, at) => side / want[at] < 0.6 || side / want[at] > 1.6);
    const show = (sides) => sides.map((one) => Number(one).toLocaleString('en-GB', { maximumFractionDigits: 1 })).join(' × ');
    return off ? `It measures ${show(measured)} but the plan says about ${show(planned)}: at least one side is far from it, so a part is missing, the wrong size or turned the wrong way. Compare each part with the plan.` : null;
};
// Asked for once a chat when an object is built with no plan, and a plan whose parts are not in the script is said once.
// Off in the suite unless a test turns it on, as its builds are about other things and use the examples as stand-ins
// (the copy check in the reply loop follows the same switch).
let buildPlans = process.env.NODE_ENV !== 'test';
export const setBuildPlans = (on) => { buildPlans = on ?? process.env.NODE_ENV !== 'test'; };
const planFor = (kind, input, context, code) => {
    const { userId, chat } = context;
    if (!buildPlans) return { plan: null };
    const held = chatFigures.get(programKey(userId, chat)) || {};
    const given = /^\s*same\W*$/i.test(String(input?.parts ?? '')) ? [] : planLines(input?.parts);
    const plan = given.length > 0 ? { parts: given, size: planSize(input?.size), pieces: planPieces(input?.pieces), said: false } : held[`${kind}Plan`];
    if (!plan) {
        if (held[kind]) return { plan: null };
        return { refused: { content: `Nothing was built yet: first say what you are building. Call this again with parts (each part the real object has, one line each: name: size in mm, where it sits, how it joins or moves)${kind === 'cad' ? ', size (the whole object, width × depth × height in mm) and pieces' : ''}, and the same code. If you are not sure what the real object has, call look_up_object first.`, failed: 'failed' } };
    }
    if (given.length > 0) keepFigure(userId, chat, plan, `${kind}Plan`);
    const missing = plan.said ? [] : partsMissing(plan.parts, code);
    if (missing.length > 0) {
        plan.said = true;
        return { refused: { content: `Nothing was built: your plan names ${missing.map((one) => `"${one}"`).join(', ')}, but nothing in the script is named for ${missing.length === 1 ? 'it' : 'them'}. Build every part of the plan (name each in the code, as a variable or a comment), or give the plan again without the parts it does not need.`, failed: 'failed' } };
    }
    return { plan };
};
const SKILL_FUNCTIONS = {
    'medical-pubmed-literature-search': [PUBMED_SEARCH],
    'medical-evidence-synthesis-ai': [PUBMED_SEARCH, TRIALS_SEARCH],
    'medical-systematic-review-assistant': [PUBMED_SEARCH, TRIALS_SEARCH],
    'medical-clinical-guideline-navigator': [PUBMED_SEARCH],
    'medical-precision-medicine-therapeutics': [PUBMED_SEARCH, TRIALS_SEARCH, DRUG_FACTS],
    'medical-clinical-trials-search': [TRIALS_SEARCH],
    'medical-fda-drug-information': [DRUG_FACTS],
    'medical-drug-interaction-checker': [DRUG_FACTS],
    'medical-supplement-drug-interactions': [DRUG_FACTS, PUBMED_SEARCH],
    'medical-medication-administration-safety': [DRUG_FACTS],
    'medical-pediatric-drug-dosing': [DRUG_FACTS],
    'medical-icd10-code-lookup': [ICD10_LOOKUP],
    'medical-raf-score-calculator': [ICD10_LOOKUP],
    'medical-prior-authorization-review': [ICD10_LOOKUP, DRUG_FACTS],
    'medical-medicare-drug-stats': [MEDICARE_SPENDING],
    'anthropic-algorithmic-art': ART_FUNCTIONS,
    'cadsmith-make-model': [LOOK_UP_OBJECT, CAD_BUILD, CAD_CHANGE, CAD_EXPORT],
    'cadsmith-edit-model': [LOOK_UP_OBJECT, CAD_BUILD, CAD_CHANGE, CAD_EXPORT],
    'cadsmith-make-mechanism': [LOOK_UP_OBJECT, MECH_RUN, CAD_CHANGE],
    'cadsmith-export-model': [CAD_EXPORT],
    'hairline-hairline-create': [LOOK_UP_OBJECT, {
        name: 'hairline_build',
        label: 'Hairline build',
        doing: 'Building the figure…',
        description: 'Builds a Hairline figure from your figure file, checks it and shows it to the user in the chat.\nGive: the plan (parts), then the whole figure file, ending with its hairline({ ... }) call. It runs here: the user runs nothing.\nBack: what the checks found. Fix each with hairline_change. You cannot see the figure, so do not say how it looks.',
        parameters: { type: 'object', properties: { parts: PLAN_PARTS, code: { type: 'string', description: 'The whole figure file as you would save it in <name>.js, ending with its hairline({ ... }) call' }, unfinished: PART_UNFINISHED }, required: ['code'] },
        run: async (input, context) => {
            if (input?.unfinished === true) return keepPart('hairline', input.code, null, context, 'hairline_change');
            const planned = planFor('hairline', input, context, input?.code);
            return planned.refused || buildFigure(String(input?.code ?? ''), context);
        }
    }, {
        name: 'hairline_change',
        label: 'Hairline build',
        doing: 'Mending the figure…',
        description: 'Changes the last figure given to hairline_build in this chat, then checks and shows it as hairline_build does. Use it to mend or improve a figure instead of sending the whole of it again: give only the pieces that change.',
        parameters: { type: 'object', properties: { change: CHANGES, add: PART_ADD, unfinished: PART_UNFINISHED, show: { type: 'string', description: 'Lines of the figure to read, such as 40-80. Nothing is built.' } } },
        run: async (input, context) => {
            const key = programKey(context.userId, context.chat);
            const code = chatFigures.get(key)?.hairline;
            if (!code) return { content: 'There is no figure in this chat to change. Build one with hairline_build.', failed: 'failed' };
            if (String(input?.show ?? '').trim()) return { content: shownLines(code, input.show) };
            const edited = editHeld(code, input);
            if (edited.problem) return { content: `Nothing was changed or built. ${edited.problem}`, failed: 'failed' };
            if (input?.unfinished === true) return keepPart('hairline', edited.code, null, context, 'hairline_change');
            return buildFigure(edited.code, context);
        }
    }, {
        name: 'hairline_read',
        label: 'Hairline read',
        doing: 'Reading the drawing…',
        ready: () => sandboxReady(),
        changes: (input) => Boolean(String(input?.file ?? '').trim()),
        description: 'Does what `node read.mjs <file.svg>` does in step 0 of the Hairline skill, for a figure made from a drawing the user already has (an icon, a logo, an illustration): it draws the SVG and returns the card of what it measured, which source.md says how to read. Give the SVG as text, or the path of an .svg file in the user\'s FilesystemOne. A model that can see is given the picture too.',
        parameters: { type: 'object', properties: { svg: { type: 'string', description: 'The whole SVG, as text' }, file: { type: 'string', description: 'Or the FilesystemOne path of the .svg file, such as /docs/logo.svg' } } },
        run: async (input) => readDrawing(input)
    }],
    'anatomy-anatomy': [{
        name: 'anatomy_build',
        label: 'Anatomy build',
        doing: 'Building the figure…',
        ready: () => sandboxReady(),
        description: 'Builds an Anatomy figure from your build script, checks it in a browser and shows it to the user in the chat.\nGive: the whole build script. It runs in the skill\'s folder as examples/figure/build.mjs, imports the kit as the examples do ("../../kit/iso-kit.mjs", "../../scripts/inline-kit.mjs") and writes one .html page next to itself. Use the kit\'s tones only: the page follows the app\'s theme. It runs here: the user runs nothing.\nBack: what the checks found. Fix each with anatomy_change. You cannot see the page.',
        parameters: { type: 'object', properties: { code: { type: 'string', description: 'The whole build script as you would save it in examples/<name>/build.mjs' }, unfinished: PART_UNFINISHED }, required: ['code'] },
        run: async (input, context) => (input?.unfinished === true ? keepPart('anatomy', input.code, null, context, 'anatomy_change') : buildAnatomy(String(input?.code ?? ''), context))
    }, {
        name: 'anatomy_change',
        label: 'Anatomy build',
        doing: 'Mending the figure…',
        ready: () => sandboxReady(),
        description: 'Changes the last build script given to anatomy_build in this chat, then builds, checks and shows it as anatomy_build does. Use it to mend or add to a figure instead of sending the whole script again: give only the pieces that change.',
        parameters: { type: 'object', properties: { change: CHANGES, add: PART_ADD, unfinished: PART_UNFINISHED, show: { type: 'string', description: 'Lines of the build script to read, such as 40-80. Nothing is built.' } } },
        run: async (input, context) => {
            const code = chatFigures.get(programKey(context.userId, context.chat))?.anatomy;
            if (!code) return { content: 'There is no build script in this chat to change. Build one with anatomy_build.', failed: 'failed' };
            if (String(input?.show ?? '').trim()) return { content: shownLines(code, input.show) };
            const edited = editHeld(code, input);
            if (edited.problem) return { content: `Nothing was changed or built. ${edited.problem}`, failed: 'failed' };
            if (input?.unfinished === true) return keepPart('anatomy', edited.code, null, context, 'anatomy_change');
            return buildAnatomy(edited.code, context);
        }
    }],
    'explainer-visual-explainer': [{
        name: 'visual_explainer_render',
        label: 'Visual Explainer render',
        doing: 'Rendering the page…',
        ready: () => sandboxReady(),
        description: 'Does what `node kit/render.mjs <name>.src.html` does in the Visual Explainer skill, then shows the page to the user in the chat: it renders your page source with the skill\'s kit, looks at it in a browser, and gives you the report. Give the whole source page as you would write <name>.src.html, linking the kit with <link rel="stylesheet" data-ve-kit>. Every <svg> needs an aria-label saying what it shows (aria-hidden="true" when it is decoration). The page is shown in the app\'s own theme, which takes the place of the kit\'s colours and fonts, so pick no register or palette and add no theme picker. ' + APP_COLOURS + ' The kit\'s own variables (var(--bg), var(--surface), var(--border), var(--text), var(--text-dim), var(--accent), var(--success), var(--warn), var(--risk), var(--info)) follow the theme too. When the report lists a ✗, mend it with visual_explainer_change. Nothing is saved to the user\'s files.',
        parameters: { type: 'object', properties: { page: { type: 'string', description: 'The whole page source, as <name>.src.html' }, unfinished: PART_UNFINISHED, title: { type: 'string', description: 'A few words naming the page' } }, required: ['page'] },
        run: async (input, context) => (input?.unfinished === true ? keepPart('visual_explainer', input.page, { title: input?.title }, context, 'visual_explainer_change') : buildExplainer(String(input?.page ?? ''), input?.title, context))
    }, {
        name: 'visual_explainer_change',
        label: 'Visual Explainer render',
        doing: 'Mending the page…',
        ready: () => sandboxReady(),
        description: 'Changes the last page given to visual_explainer_render in this chat, then renders, checks and shows it as visual_explainer_render does. Use it to mend or improve a page instead of sending the whole of it again: give only the pieces that change.',
        parameters: { type: 'object', properties: { change: CHANGES, add: PART_ADD, unfinished: PART_UNFINISHED, title: { type: 'string', description: 'A new title, only when it changes' }, show: { type: 'string', description: 'Lines of the page to read, such as 120-150. Nothing is rendered.' } } },
        run: async (input, context) => {
            const held = chatFigures.get(programKey(context.userId, context.chat))?.visual_explainer;
            if (!held) return { content: 'There is no page in this chat to change. Render one with visual_explainer_render.', failed: 'failed' };
            if (String(input?.show ?? '').trim()) return { content: shownLines(held.code, input.show) };
            const edited = editHeld(held.code, input);
            if (edited.problem) return { content: `Nothing was changed or rendered. ${edited.problem}`, failed: 'failed' };
            if (input?.unfinished === true) return keepPart('visual_explainer', edited.code, held, context, 'visual_explainer_change');
            return buildExplainer(edited.code, input?.title ?? held.title, context);
        }
    }]
};
// What the Hairline kit's own validate.mjs says of a figure. With sandboxes set up, the kit's two commands run in one as
// the skill writes them: build.mjs puts the figure on the bench and validate.mjs checks that page. A figure should not
// wait long on a sandbox starting, so when sandboxes are not set up, the job takes longer than HAIRLINE_WAIT or it fails,
// the checks kept here (hairlineFaults) are made instead.
const HAIRLINE_WAIT = 75000;
// A figure that passes the checks may still not run, so the page is opened in the sandbox's browser as well: errors are
// collected while the pointer is taken across the stage and the slider is moved, and what was drawn is counted.
export const FIGURE_PROBE = String.raw`
const errors = [];
const say = (text) => { const line = String(text || '').split('\n')[0].slice(0, 200); if (line && !errors.includes(line)) errors.push(line); };
addEventListener('error', (event) => say(event.message));
addEventListener('unhandledrejection', (event) => say(event.reason && event.reason.message || event.reason));
addEventListener('load', async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  await wait(900);
  const stage = document.getElementById('stage') || document.querySelector('.iso-stage') || document.body;
  const shapes = [...stage.querySelectorAll('path,circle,ellipse,line,rect,polygon,polyline')];
  const drawn = shapes.filter((one) => one.tagName !== 'path' || (one.getAttribute('d') || '').length > 4).length;
  // Only what is drawn is read for bad values: a page's scripts may hold those words and be right.
  const lost = [];
  let bad = 0;
  for (const one of stage.querySelectorAll('svg, svg *')) {
    for (const given of one.attributes) {
      if (/^(aria-|class$|id$|data-)/.test(given.name) || !/NaN|undefined|Infinity/.test(given.value)) continue;
      bad += 1;
      const part = one.closest('[data-part]');
      if (lost.length < 3) lost.push('<' + one.tagName + (one.getAttribute('class') ? ' class="' + one.getAttribute('class') + '"' : '') + ' ' + given.name + '="' + given.value.slice(0, 70) + '">' + (part ? ' in part ' + part.getAttribute('data-part') : ''));
    }
  }
  const box = stage.getBoundingClientRect();
  for (let y = 1; y < 8; y += 1) {
    for (let x = 1; x < 8; x += 1) {
      const target = stage.querySelector('svg') || stage;
      target.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', pointerId: 1, bubbles: true, clientX: box.left + box.width * x / 8, clientY: box.top + box.height * y / 8 }));
    }
    await wait(60);
  }
  stage.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse', pointerId: 1, bubbles: true }));
  await wait(900);
  const slider = document.getElementById('intensity');
  if (slider) {
    slider.value = '1';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(900);
  }
  const shown = document.getElementById('error');
  if (shown && !shown.hidden) say(shown.textContent);
  const out = document.createElement('pre');
  out.id = 'figure-probe';
  out.textContent = JSON.stringify({ errors: errors.slice(0, 4), drawn, bad, lost });
  document.body.append(out);
});
`;
const HAIRLINE_JOB = String.raw`node /root/skills/hairline-create/build.mjs figure.js page.html >/dev/null 2>&1 || exit 3
node /root/skills/hairline-create/validate.mjs page.html
said=$?
node -e 'const fs=require("fs");const p=fs.readFileSync("page.html","utf8");fs.writeFileSync("check.html",p.replace("<script id=\"hl-kernel\">",()=>"<script>"+fs.readFileSync("probe.js","utf8")+"</script><script id=\"hl-kernel\">"))'
timeout 40 chromium --headless --no-sandbox --disable-gpu --window-size=900,900 --virtual-time-budget=9000 --dump-dom "file://$PWD/check.html" 2>/dev/null | node -e 'let t="";process.stdin.on("data",(d)=>t+=d).on("end",()=>{const m=t.match(/<pre id="figure-probe">([^<]*)<\/pre>/);console.log("PROBE "+(m?m[1].replace(/&quot;/g,"\"").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&"):"none"))})'
rm -f probe.js check.html page.html
exit $said`;
// What the browser found wrong, in the words the model is told.
export const probeFaults = (probe) => {
    if (!probe) return [];
    if (probe.errors?.length > 0) return [`run: the figure fails when it is opened in a browser: ${probe.errors.join('; ')}`];
    if (probe.drawn < 3) return ['run: the figure draws nothing on the stage when it is opened in a browser.'];
    return probe.bad ? [`run: ${Number(probe.bad) > 1 ? `${probe.bad} things are` : 'something is'} drawn at NaN, undefined or Infinity${(probe.lost || []).length > 0 ? `: ${probe.lost.join('; ')}` : ''}.`] : [];
};
const cannotShow = (faults) => faults.some((fault) => /^run: the figure (fails|draws nothing|cannot be read)/.test(fault));
let hairlineWait = HAIRLINE_WAIT;
export const setHairlineWait = (ms) => {
    hairlineWait = ms ?? HAIRLINE_WAIT;
};
const hairlineChecks = async (code) => {
    const local = () => ({ faults: hairlineFaults(code), ran: false });
    if (!sandboxReady()) return local();
    try {
        const job = runInSandbox({ language: 'bash', seconds: 90, files: [{ path: 'figure.js', buffer: Buffer.from(`${code}\n`) }, { path: 'probe.js', buffer: Buffer.from(FIGURE_PROBE) }], code: HAIRLINE_JOB });
        job.catch(() => {});
        const checked = await Promise.race([job, new Promise((resolve) => { setTimeout(() => resolve(null), hairlineWait).unref?.(); })]);
        if (!checked || checked.timedOut || ![0, 1].includes(checked.exitCode)) return local();
        // It prints one line for each thing to fix and then a count, as errors, or a single line starting "ok".
        const lines = `${checked.stderr || ''}\n${checked.stdout || ''}`.split('\n').map((line) => line.trim()).filter(Boolean);
        let probe = null;
        try {
            probe = JSON.parse(lines.find((line) => line.startsWith('PROBE {'))?.slice(6) || 'null');
        } catch {
            probe = null;
        }
        const said = lines.filter((line) => !line.startsWith('PROBE ') && !/^\d+ to fix in /.test(line));
        if (checked.exitCode === 1 && said.length === 0) return local();
        return { faults: [...probeFaults(probe), ...(checked.exitCode === 0 ? [] : said)], ran: Boolean(probe) };
    } catch {
        return local();
    }
};

// The last figure of each chat, so it is mended without being written again.
const chatFigures = new Map();
const keepFigure = (userId, chat, code, kind = 'hairline') => {
    const key = programKey(userId, chat);
    const held = { ...chatFigures.get(key), [kind]: code };
    chatFigures.delete(key);
    chatFigures.set(key, held);
    if (chatFigures.size > MAX_KEPT_PROGRAMS) chatFigures.delete(chatFigures.keys().next().value);
};
// What a figure may call, for a model that got its figure wrong without having read it.
const kernelIndex = (kept) => {
    if (kept?.has('file:hairline-hairline-create/kernel.js')) return '';
    const text = skillFileText(SKILL_BY_ID.get('hairline-hairline-create'), 'kernel.js') || '';
    const end = text.indexOf('var HL');
    if (end < 0) return '';
    kept?.set('file:hairline-hairline-create/kernel.js', true);
    return `\n\nWhat a figure may call, from kernel.js (nothing else exists):\n${text.slice(0, end).trim()}`;
};
// What a Hairline figure took from HL that HL does not have, with the nearest real name and how it is called.
export const kernelHelp = (code) => {
    const text = skillFileText(SKILL_BY_ID.get('hairline-hairline-create'), 'kernel.js') || '';
    const end = text.indexOf('var HL');
    const index = new Map([...(end > 0 ? text.slice(0, end) : '').matchAll(/^ \*   ([A-Za-z_$][\w$]*)(\([^)]*\))?\s{2,}(.+)$/gm)].map((found) => [found[1], `${found[1]}${found[2] || ''}: ${found[3].trim()}`]));
    if (index.size === 0) return '';
    const taken = [...code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*HL\b/g)].flatMap((found) => found[1].split(',').map((one) => one.split(':')[0].trim()).filter(Boolean));
    const called = [...code.matchAll(/\bHL\.([A-Za-z_$][\w$]*)/g)].map((found) => found[1]);
    const lines = [];
    for (const name of new Set([...taken, ...called])) {
        if (index.has(name)) continue;
        const mine = pairsOf(name);
        const near = [...index.keys()].map((one) => ({ one, share: 2 * [...pairsOf(one)].filter((pair) => mine.has(pair)).length / Math.max(1, mine.size + pairsOf(one).size) })).filter((one) => one.share >= 0.4).sort((a, b) => b.share - a.share).slice(0, 2).map((one) => one.one);
        lines.push(`${name} is not in HL.${near.length > 0 ? ` The nearest ${near.length === 1 ? 'is' : 'are'}:\n${near.map((one) => `- ${index.get(one)}`).join('\n')}` : ''}`);
    }
    return lines.length > 0 ? `\n\n${lines.slice(0, 8).join('\n')}` : '';
};
// The names kernel.js lists in its index, which a figure takes from HL.
const kernelNames = () => {
    const text = skillFileText(SKILL_BY_ID.get('hairline-hairline-create'), 'kernel.js') || '';
    const end = text.indexOf('var HL');
    return new Set([...(end > 0 ? text.slice(0, end) : '').matchAll(/^ \*   ([A-Za-z_$][\w$]*)(?:\([^)]*\))?\s{2,}/gm)].map((found) => found[1]));
};
// A kernel name a figure uses but forgot to take from HL is taken for it, in its own HL line when it has one (so no
// line moves), or in a new first line. The commonest slip of a small model, and never what it meant.
export const takeFromHL = (code) => {
    const names = kernelNames();
    const declared = new Set([...code.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)/g)].map((found) => found[1]));
    for (const found of code.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}/g)) found[1].split(',').map((one) => one.split(':').at(-1).trim()).filter(Boolean).forEach((name) => declared.add(name));
    for (const found of code.matchAll(/(?:function\s*[\w$]*\s*|\b)\(([^()]*)\)\s*(?:=>|\{)/g)) found[1].replace(/[{}[\]=]/g, ',').split(',').map((one) => one.split(':').at(-1).trim()).filter((one) => /^[A-Za-z_$][\w$]*$/.test(one)).forEach((name) => declared.add(name));
    const used = [...new Set([...code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?![\w$]*\s*:(?!:))/g)].map((found) => found[1]))].filter((name) => names.has(name) && !declared.has(name));
    if (used.length === 0) return { code, added: [] };
    const line = /(\b(?:const|let|var)\s*\{)([^}]*)(\}\s*=\s*HL\b)/.exec(code);
    const next = line ? code.replace(line[0], `${line[1]}${line[2].replace(/\s*$/, '')}, ${used.join(', ')} ${line[3]}`) : `const { ${used.join(', ')} } = HL;\n${code}`;
    return { code: next, added: used, moved: !line };
};
// A figure that cannot be read at all says where, before any browser is asked: the browser only says what is missing.
export const writingFault = (code) => {
    try {
        new vm.Script(code, { filename: 'figure.js' });
        return null;
    } catch (error) {
        const at = Number((String(error.stack || '').match(/^figure\.js:(\d+)/) || [])[1]) || 0;
        const lines = code.split('\n');
        const near = at > 0 ? `\n${lines.slice(Math.max(0, at - 3), at + 2).map((text, index) => `${String(Math.max(1, at - 2) + index).padStart(4)}: ${clip(text, 200)}`).join('\n')}` : '';
        return `run: the figure cannot be read: ${error.message}${at > 0 ? ` (line ${at}; the mistake may be on a line just above it)` : ''}.${near}`;
    }
};
const buildFigure = async (given, { show, kept, chat, userId }) => {
    const taken = takeFromHL(given.replace(/\r\n/g, '\n').trim());
    const code = taken.code;
    const tookNote = taken.added.length > 0 ? `\n\n(${taken.added.join(', ')} ${taken.added.length === 1 ? 'was' : 'were'} taken from HL for you${taken.moved ? ', in a new first line' : ' in your HL line'}.)` : '';
    const call = [...code.matchAll(/\bhairline\s*\(\s*\{/g)].at(-1);
    if (code.startsWith(PROGRAM_AWAY)) return { content: 'Nothing was built. Give the whole figure, or mend the last one with hairline_change.', failed: 'failed' };
    if (!call) return { content: 'Nothing was built. A figure file ends with hairline({ name, means, rules, range, tour, mount }).', failed: 'failed' };
    if (code.includes('```')) return { content: 'Nothing was built. The figure must not contain three backticks in a row.', failed: 'failed' };
    if (code.length > MAX_PROGRAM_CHARS) return { content: 'Nothing was built. The figure is too long.', failed: 'failed' };
    const name = /\bname:\s*["'`]([a-z][a-z0-9-]*)["'`]/.exec(code.slice(call.index))?.[1] || 'figure';
    keepFigure(userId, chat, code);
    // A figure with something to fix is sent back once before it is shown, as the skill has it fixed before the
    // look. A second build is shown whatever is left, so the person is never left with nothing; one that does not run
    // or draws nothing is never shown.
    const written = writingFault(code);
    const { faults, ran } = written ? { faults: [written], ran: false } : await hairlineChecks(code);
    const before = kept?.get('hairline_build') || 0;
    kept?.set('hairline_build', before + 1);
    const block = ['```component', `<Frame template="hairline-hairline-create/bench.html" height="640px" title="Hairline ${name}" palette="ground:background, ink:text, muted:text 65%, line:border, hairline-plate:background, hairline-hi:text, hairline-edge:text 55%, hairline-mid:text 32%, hairline-lo:border">`, '<Part name="KERNEL" file="hairline-hairline-create/kernel.js" />', '<Part name="FIGURE">', code, '</Part>', '</Frame>', '```'].join('\n');
    const broken = cannotShow(faults);
    const showing = `Hairline ${name}`;
    if (faults.length > 0 && (before === 0 || broken)) {
        kept?.set('unshown', broken ? { block: `_The figure “${name}” is not shown: it did not work when it was opened._`, key: showing } : { block, key: showing });
        // A figure still broken after three builds is not mended a fourth time: the model is sent back to its own plan
        // (sent to an example, a small model renamed it: a door that was a lever).
        const plan = chatFigures.get(programKey(userId, chat))?.hairlinePlan;
        const restart = broken && before >= 2 ? `This is build ${before + 1} that does not work. Stop mending it: call hairline_build again with the whole figure written fresh from your plan${plan?.parts?.length > 0 ? ` (${plan.parts.map((line) => line.split(/[:,(–—]| - /)[0].trim()).join(', ')})` : ''}, every part of it.` : '';
        return { content: `${[`Not shown yet. ${faults.length} to fix in hairline-${name}.html:`, ...faults, `Mend these with hairline_change, sending only the lines that change.${kernelHelp(code)}${kernelIndex(kept)}`].join('\n')}${tookNote}`, failed: 'failed', faults, ...(restart ? { next: restart } : {}) };
    }
    kept?.delete('unshown');
    show(block, showing);
    const seen = ran ? 'It was opened in a browser, the pointer and the slider were moved, and it ran without errors.' : 'It was not opened in a browser here.';
    return { content: `${faults.length > 0
        ? [`Built hairline-${name}.html and showed it to the user in the chat, with ${faults.length} still to fix:`, ...faults, `Tell the user what is still wrong, or mend it with hairline_change. You cannot see the page from here.${kernelIndex(kept)}`].join('\n')
        : `Built hairline-${name}.html and showed it to the user in the chat. validate: ok, the figure passes the static checks. ${seen} You cannot see the page from here, so the look has not been done.`}${tookNote}\n\n${HAIRLINE_GROUND}` };
};
// Nothing measures a figure against its plan: the reply says what the checks found and no more.
export const HAIRLINE_GROUND = 'Tell the user what was built from these checks. Nothing measured it against your plan, so do not say it matches the plan or is correct.';
// The Hairline example already given in this chat, by open_skill (READ BEFORE YOU BUILD) or open_skill_file.
export const exampleGiven = (kept, chat) => {
    const named = [...(kept?.keys() || [])].map((key) => /^file:hairline-hairline-create\/(examples\/[\w-]+\.js)$/.exec(key)?.[1]).filter(Boolean);
    if (named.length > 0) return named.at(-1);
    const steps = (chat?.messages || []).flatMap((message) => message.steps || []).filter((step) => !step.failed);
    const read = steps.map((step) => (step.tool === SKILL_FILE_STEP ? /^(examples\/[\w-]+\.js)\b/.exec(String(step.input))?.[1] : null)).filter(Boolean);
    if (read.length > 0) return read.at(-1);
    return steps.some((step) => step.tool === SKILL_STEP && String(step.input).startsWith('Hairline Create')) ? 'examples/spring-button.js' : null;
};

// The Hairline skill's own reading of a drawing the person has, run from the skill's folder in a sandbox.
const readDrawing = async (input) => {
    const nothing = (why) => ({ content: `Nothing was read. ${why}`, failed: 'failed' });
    let svg = String(input?.svg ?? '').trim();
    const file = String(input?.file ?? '').trim();
    if (!svg && file) {
        try {
            svg = (await readPersonFiles(personFiles(), [file]))[0].buffer.toString('utf8').trim();
        } catch {
            return nothing(`${file} could not be read from the user's FilesystemOne. Check the path with them.`);
        }
    }
    if (!/<svg[\s>]/i.test(svg)) return nothing('Give the SVG as text in svg, or the path of an .svg file in file.');
    if (svg.length > 400000) return nothing('The SVG is too long.');
    let answer;
    try {
        answer = await runInSandbox({ language: 'bash', seconds: 120, files: [{ path: 'source.svg', buffer: Buffer.from(svg) }], code: 'node /root/skills/hairline-create/read.mjs source.svg --name source 2>&1' });
    } catch (error) {
        return nothing(error.message);
    }
    const said = String(answer.stdout || '').replace(/\/root\/work\//g, '').trim();
    if (answer.exitCode !== 0 || !said) return { content: `The drawing could not be read.\n${clip(said || answer.stderr, 3000)}`, failed: 'failed' };
    const picture = (answer.files || []).find((one) => /-source\.png$/.test(one.path) && one.buffer.length <= MAX_LOOK_BYTES);
    return { content: `${clip(said, 6000)}\n\n${picture ? 'The picture of the drawing is attached.' : 'No picture is attached.'} source.md says how to read the card.`, ...(picture ? { images: [picture.buffer.toString('base64')] } : {}) };
};

// An Anatomy figure is a build script the model writes, run as the skill's examples are: in the skill's own folder in a
// sandbox, beside the kit it imports. The page it writes is opened in the sandbox's browser as a Hairline figure is, and
// the skill's own line check is run on it. Nothing is run on this server, so without sandboxes there is no such function.
const ANATOMY_JOB = String.raw`home=/root/skills/anatomy
there=$home/examples/figure
work=$PWD
rm -rf $there && mkdir -p $there && cp build.mjs $there/build.mjs && ln -s ../../kit $there/kit && ln -s ../../scripts $there/scripts
cd $there
timeout 150 node build.mjs > $work/build.txt 2>&1
built=$?
page=$(ls -t *.html 2>/dev/null | head -1)
cd $work
rm -f build.mjs
if [ $built -ne 0 ] || [ -z "$page" ]; then echo "BUILD $built"; tail -c 3000 build.txt; rm -f build.txt probe.js; exit 3; fi
cp "$there/$page" page.html
echo "PAGE $page"
# A value that is not a number is found where it is drawn: the kit of this computer, which is thrown away, is made to
# stop at the first one, and the script is run once more to see its line.
if node -e 'const t=require("fs").readFileSync("page.html","utf8").replace(/<(script|style)[\s\S]*?<\/\1>/g,"");process.exit(/(NaN|Infinity)/.test((t.match(/ (d|cx|cy|x|y|points|transform)="[^"]*"/g)||[]).join(" "))?0:1)'; then
  sed -i 's/^const tenth = (value) => {/&if (!Number.isFinite(value)) throw new Error("drawn at " + value);/' $home/kit/iso-kit.mjs
  (cd $there && timeout 60 node build.mjs 2>&1) | grep -v "const tenth" | grep -E "drawn at|build\.mjs:[0-9]+" | sed -E 's#(file://)?/root/skills/anatomy/(examples/figure/)?##g' | head -6 | tr '\n' ' ' | sed 's/^/WHERE /'
  echo
fi
node -e 'const fs=require("fs");const p=fs.readFileSync("page.html","utf8");fs.writeFileSync("check.html",p.replace("</head>",()=>"<script>"+fs.readFileSync("probe.js","utf8")+"</script></head>"))'
timeout 40 chromium --headless --no-sandbox --disable-gpu --window-size=1000,900 --virtual-time-budget=9000 --dump-dom "file://$PWD/check.html" 2>/dev/null | node -e 'let t="";process.stdin.on("data",(d)=>t+=d).on("end",()=>{const m=t.match(/<pre id="figure-probe">([^<]*)<\/pre>/);console.log("PROBE "+(m?m[1].replace(/&quot;/g,"\"").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&"):"none"))})'
CHROME_PATH=$(command -v chromium) timeout 90 node $home/scripts/lines.mjs page.html 2>&1 | grep -A 8 "^line ends:"
rm -f probe.js check.html build.txt
exit 0`;
// The page is drawn in the app's colours: the kit's tones are worked out from the theme's surface and text, light or
// dark as the app is, and are the kit's own wherever the page is opened outside the app.
const ANATOMY_THEME = (() => {
    const surface = 'var(--app-surface,light-dark(#fbfbfa,#131313))';
    const text = 'var(--app-text,light-dark(#18181a,#e6e6e6))';
    const to = (colour, share) => `color-mix(in srgb,${colour} ${share}%,${surface})`;
    const tone = (light, dark) => `light-dark(${light},${dark})`;
    const tones = {
        page: 'var(--app-background,light-dark(#f2f2ef,#0b0b0b))', card: surface, paper: surface, strong: text, text: to(text, 70), muted: to(text, 46),
        face: tone(to('#fff', 80), to('#fff', 4)), top: tone(to('#fff', 80), to('#fff', 4.5)),
        'shade-0': tone(to('#000', 12), to('#000', 22)), 'shade-1': tone(to('#000', 9), to('#000', 6)), 'shade-2': tone(to('#000', 6), to('#fff', 1)), 'shade-3': tone(to('#000', 3), to('#fff', 2.5)),
        'lit-top': tone('#fff', to('#fff', 9)), 'lit-shade': tone(to('#000', 5), to('#fff', 5)),
        hi: to(text, 92), mid: to(text, 45), lo: to(text, 24), faint: to(text, 13), lit: tone('#000', '#fff'), dot: to(text, 95),
        halo: tone(to('#000', 16), to('#000', 75)), red: tone('#e5484d', '#ff6b6b'), green: tone('#30a46c', '#6be0a0'), blue: tone('#3e63dd', '#6b9bff')
    };
    return `<style>@supports (color:light-dark(#000,#fff)){.iso,.iso[data-theme]{${Object.entries(tones).map(([name, value]) => `--anatomy-${name}:${value};`).join('')}}}.iso-page{margin:0 auto;padding:20px 0 24px}</style>`;
})();
const MAX_SHOWN_PAGE = 1500000;
// What the kit gives, read from its own files: each export with its arguments, as references/kit.md writes them where it
// does, and what that page says the function is for.
const KIT_MODULES = ['iso-kit', 'lathe', 'tube', 'audit', 'gl', 'turn-build'];
let kitRead = null;
const anatomyKit = () => {
    if (kitRead) return kitRead;
    const skill = SKILL_BY_ID.get('anatomy-anatomy');
    const pageRows = new Map();
    for (const row of (skillFileText(skill, 'references/kit.md') || '').split(/\r?\n/)) {
        const cells = row.startsWith('|') ? row.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim()) : [];
        if (cells.length < 4) continue;
        const about = cells[2].replace(/`/g, '').match(/^[\s\S]{0,180}?(?:[.:](?=\s|$)|$)/)?.[0] || '';
        for (const [, name, args] of cells[1].matchAll(/`([A-Za-z_$][\w$]*)(\([^`]*\))`/g)) {
            if (!pageRows.has(name)) pageRows.set(name, { call: `${name}${args}`, about });
        }
    }
    kitRead = new Map();
    for (const part of KIT_MODULES) {
        const text = (skillFileText(skill, `kit/${part}.mjs`) || '').replace(/\r\n/g, '\n');
        const names = new Map();
        for (const found of text.matchAll(/^export (?:async )?(?:function|const|let|class) ([A-Za-z_$][\w$]*)/gm)) {
            const open = text.slice(found.index + found[0].length).match(/^\s*(?:=\s*)?\(/);
            let call = found[1];
            if (open) {
                const start = found.index + found[0].length + open[0].length;
                let end = start;
                for (let deep = 1; end < text.length && deep > 0; end += 1) deep += '([{'.includes(text[end]) ? 1 : ')]}'.includes(text[end]) ? -1 : 0;
                call = `${found[1]}(${text.slice(start, end - 1).replace(/\s+/g, ' ')})`;
            }
            names.set(found[1], { call, about: '', ...(open ? pageRows.get(found[1]) : {}) });
        }
        if (names.size > 0) kitRead.set(part, names);
    }
    return kitRead;
};
// What a made-up name most often stands for; the rest are matched by how alike the names are.
const KIT_MEANT = [
    [/box|cube|cuboid|prism|block|plate|slab|rect|panel|base/i, ['slabOf', 'extrude']],
    [/cyl|disc|disk|circle|round|post|knob/i, ['cylinder', 'circleRing']],
    [/poly|shape|outline/i, ['extrude', 'planOutline']],
    [/build|render|page|html|export|save|write|create|main|scene|live/i, ['pageHtml', 'plateHtml', 'figureSvg']],
    [/svg|figure|canvas|card/i, ['figureSvg', 'plateHtml']],
    [/solid|draw|fill|mesh/i, ['solidSvg']],
    [/text|label/i, ['faceTextSvg']],
    [/line|stroke|path/i, ['lineSvg', 'segment', 'lineOnTop']],
    [/tick|ruler|scale|gauge/i, ['topTicks', 'radialTicks']],
    [/camera|project|view|fit/i, ['fitProjection']],
    [/move|translate|shift/i, ['translateAlong', 'groupSvg']],
    [/spring/i, ['coil']],
    [/screw|dot|bolt|rivet/i, ['dotsSvg', 'pointsAt']],
    [/wire|cable|connect/i, ['wireSvg']],
    [/group|layer/i, ['groupSvg']]
];
const pairsOf = (word) => new Set([...word.toLowerCase()].slice(0, -1).map((letter, at) => letter + word.toLowerCase()[at + 1]));
const kitMeant = (name, part) => {
    const mine = pairsOf(name);
    const alike = [...anatomyKit().get(part)].filter(([, { call }]) => call.includes('(')).map(([one]) => one).map((one) => {
        const theirs = pairsOf(one);
        return { one, share: 2 * [...mine].filter((pair) => theirs.has(pair)).length / Math.max(1, mine.size + theirs.size) };
    }).filter((one) => one.share >= 0.5).sort((a, b) => b.share - a.share).map((one) => one.one);
    const meant = part === 'iso-kit' ? KIT_MEANT.filter(([words]) => words.test(name)).flatMap(([, ones]) => ones) : [];
    return [...new Set(meant.length > 0 ? meant : alike)].slice(0, 3);
};
// For a script that failed: every name in it the kit does not have, what was probably meant, and how to call that and
// the kit functions on the line that failed. The script is read for them, so all of them come back at once.
export const kitHelp = (code, said = '', kept = null) => {
    const kit = anatomyKit();
    if (!kit.has('iso-kit')) return '';
    const lines = [];
    const uses = new Set();
    const aliases = new Map();
    const bare = new Map();
    let wrong = false;
    const missing = (shown, name, part) => {
        wrong = true;
        const other = ['lathe', 'tube', 'gl'].find((one) => one !== part && kit.get(one)?.has(name));
        const meant = other ? [] : kitMeant(name, part);
        meant.forEach((one) => uses.add(`${part}/${one}`));
        if (other) uses.add(`${other}/${name}`);
        lines.push(`${shown} does not exist.${other ? ` ${name} is in kit/${other}.mjs.` : meant.length > 0 ? ` Use ${meant.join(' or ')}.` : ''}`);
    };
    const script = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
    for (const [, what, part] of script.matchAll(/\bimport\s+([^;'"]+?)\s+from\s*["'][^"']*\/kit\/([\w-]+)\.mjs["']/g)) {
        if (!kit.has(part)) continue;
        const all = what.match(/\*\s*as\s+([\w$]+)/);
        if (all) aliases.set(all[1], part);
        for (const one of (what.match(/\{([\s\S]*)\}/)?.[1] || '').split(',').map((each) => each.trim()).filter(Boolean)) {
            const [name, as] = one.split(/\s+as\s+/);
            if (kit.get(part).has(name)) bare.set(as || name, [part, name]);
            else missing(name, name, part);
        }
    }
    const seen = new Set();
    for (const [, owner, name] of [...script.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g), ...said.matchAll(/TypeError: ([\w$]+)\.([\w$]+) is not a function/g)]) {
        if (seen.has(`${owner}.${name}`)) continue;
        seen.add(`${owner}.${name}`);
        if (aliases.has(owner)) {
            if (!kit.get(aliases.get(owner)).has(name)) missing(`${owner}.${name}`, name, aliases.get(owner));
        } else if (bare.has(owner) && said.includes(`${owner}.${name} is not a function`)) {
            missing(`${owner}.${name}`, name, bare.get(owner)[0]);
            lines.push(`${owner} is one function of the kit, not the kit: import it whole with import * as k from "../../kit/${bare.get(owner)[0]}.mjs".`);
        }
    }
    const unknown = said.match(/ReferenceError: ([A-Za-z_$][\w$]*) is not defined/)?.[1];
    const holder = unknown && [...kit].find(([, names]) => names.has(unknown))?.[0];
    if (holder) {
        uses.add(`${holder}/${unknown}`);
        const alias = [...aliases].find(([, part]) => part === holder)?.[0];
        lines.push(`${unknown} is in kit/${holder}.mjs: ${alias ? `write ${alias}.${unknown}` : 'import it'}.`);
    }
    // What was called where it failed: on the lines of the script that are named, and the kit's own functions on the way.
    const whole = code.split('\n');
    for (const [, at] of said.matchAll(/(?<![\w/])build\.mjs:(\d+)/g)) {
        for (const [, owner, name] of (whole[Number(at) - 1] || '').matchAll(/(?:(?<![\w$.])([A-Za-z_$][\w$]*)\.)?([A-Za-z_$][\w$]*)\s*\(/g)) {
            if (owner ? aliases.has(owner) && kit.get(aliases.get(owner)).has(name) : bare.has(name)) uses.add(owner ? `${aliases.get(owner)}/${name}` : bare.get(name).join('/'));
        }
    }
    for (const [, name, part] of said.matchAll(/at (?:Module\.|Object\.)?([\w$]+) \((?:file:\/\/)?(?:\S*\/)?kit\/([\w-]+)\.mjs:/g)) {
        if (kit.get(part)?.has(name)) uses.add(`${part}/${name}`);
    }
    const out = [];
    if (lines.length > 0) out.push([...new Set(lines)].slice(0, 12).join('\n'));
    if (uses.size > 0) {
        out.push(`How to call ${uses.size === 1 ? 'it' : 'them'}:\n${[...uses].slice(0, 10).map((one) => {
            const [part, name] = one.split('/');
            const { call, about } = kit.get(part).get(name);
            return `- ${part === 'iso-kit' ? '' : `(kit/${part}.mjs) `}${call}${about ? `: ${about}` : ''}`;
        }).join('\n')}\nA plan is { x, y, w, d, r }, a point is [x, y, z], a floor point is [x, y] and P is what fitProjection returns.`);
    }
    if (wrong && !kept?.has('anatomy:kit')) {
        kept?.set('anatomy:kit', true);
        out.push('A solid is drawn in two steps, k.solidSvg(k.slabOf(plan, 0, 12, P)), with P = k.fitProjection(k.boxCorners(plan, 0, 12), 650, 420). The page is k.pageHtml({ title, body: k.plateHtml({ fig: "Fig 1", title, hint, body: k.figureSvg({ width: 650, height: 420, label, body }) }) }), written beside the script with writeFileSync.');
        for (const part of new Set(['iso-kit', ...aliases.values(), ...[...bare.values()].map(([one]) => one)])) {
            out.push(`All that kit/${part}.mjs exports (nothing else is in it): ${[...kit.get(part)].map(([name, { call }]) => (part === 'iso-kit' ? call : name)).join('; ')}`);
        }
    }
    return out.length > 0 ? `\n\n${out.join('\n\n')}` : '';
};
// A page that fails in the browser fails in the script the build writes into it, which is another place from the build
// script. What each mistake of that kind means, in the kit's own terms.
const pageHelp = (code, said) => {
    const kit = anatomyKit().get('iso-kit');
    if (!kit || !said) return '';
    const out = [];
    for (const [, name] of said.matchAll(/Identifier '([\w$]+)' has already been declared/g)) {
        out.push(kit.has(name) && /kitScript\s*\(/.test(code)
            ? `${name} is one of the kit's functions, and kitScript() already puts every one of them into the page under its own name. Take your own ${name} out of the page's script and call the kit's.`
            : `${name} is written twice in the page's script, perhaps once as a function and once as a const. Give one of them another name.`);
    }
    for (const [, name] of said.matchAll(/\b([\w$]+) is not defined/g)) {
        if (name === 'k') out.push('The page has no k. With kitScript() the kit\'s functions are in the page under their own names: write slabOf(...) there, not k.slabOf(...).');
        else if (kit.has(name)) out.push(`${name} is a kit function. The page has it only when its script begins with kitScript(), as in pageHtml({ script: kitScript() + live }).`);
        else if (new RegExp(`(?:function\\s+|(?:const|let|var)\\s+)${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(code)) out.push(`${name} is written in the build script, which has finished before the page opens, so the page cannot call it. The page can use only what is inside its own script and the kit's functions. Either write ${name} inside the page's script, or draw that part once in the build script inside <g id="..."> and move it in the page with translateAlong.`);
    }
    for (const [, name, method] of said.matchAll(/\b([\w$]+)\(\.\.\.\)\.([\w$]+) is not a function/g)) {
        if (kit.has(name)) out.push(`${kit.get(name).call} does not return a list, so .${method}() fails on it.${/^(slabOf|cylinder|extrude)$/.test(name) ? ' It returns the paths of a solid: solidSvg(...) turns them into markup.' : ''}`);
    }
    return out.length > 0 ? `\n\n${[...new Set(out)].join('\n')}` : '';
};
const buildAnatomy = async (given, { show, kept, chat, userId }) => {
    const code = given.replace(/\r\n/g, '\n').trim();
    const nothing = (why) => ({ content: `Nothing was built. ${why}`, failed: 'failed' });
    if (code.startsWith(PROGRAM_AWAY)) return nothing('Give the whole build script, or mend the last one with anatomy_change.');
    if (!/kit\/iso-kit\.mjs/.test(code)) return nothing('An Anatomy figure is drawn with the skill\'s kit. The build script imports it as examples/dial-indicator/build.mjs does, with import * as k from "../../kit/iso-kit.mjs", and writes its page with k.pageHtml.');
    if (code.includes('```')) return nothing('The build script must not contain three backticks in a row.');
    if (code.length > MAX_PROGRAM_CHARS) return nothing('The build script is too long.');
    keepFigure(userId, chat, code, 'anatomy');
    let answer;
    try {
        answer = await runInSandbox({ language: 'bash', seconds: 300, files: [{ path: 'build.mjs', buffer: Buffer.from(`${code}\n`) }, { path: 'probe.js', buffer: Buffer.from(FIGURE_PROBE) }], code: ANATOMY_JOB });
    } catch (error) {
        return nothing(error.message);
    }
    const lines = String(answer.stdout || '').replace(/\r/g, '').split('\n');
    const built = (answer.files || []).find((one) => one.path === 'page.html');
    const mend = 'Mend it with anatomy_change, sending only the lines that change.';
    if (answer.timedOut || !built) {
        const said = lines.filter((line) => !/^(BUILD|PAGE|PROBE|WHERE) |^\s+at .*\(?node:internal|^\s+at (async )?ModuleJob|^Node\.js v/.test(line)).join('\n').replace(/(file:\/\/)?\/root\/skills\/anatomy\/(examples\/figure\/)?/g, '').trim();
        const why = answer.timedOut || lines.includes('BUILD 124') ? 'the build script ran for too long'
            : lines.includes('BUILD 0') ? 'the build script wrote no page. It must write one .html file next to itself, as the examples do with writeFileSync and k.pageHtml'
                : 'the build script failed';
        return { content: `Nothing was shown: ${why}.${said ? `\n${clip(said, 3000)}` : ''}\n${mend}${kitHelp(code, said, kept)}`, failed: 'failed', faults: [errorLine(said) || `Nothing was shown: ${why}.`], log: said };
    }
    const name = (lines.find((line) => line.startsWith('PAGE ')) || '').slice(5).replace(/\.html$/, '').replace(/[^\w -]/g, '').slice(0, 60) || 'figure';
    const page = built.buffer.toString('utf8');
    let probe = null;
    try {
        probe = JSON.parse(lines.find((line) => line.startsWith('PROBE {'))?.slice(6) || 'null');
    } catch {
        probe = null;
    }
    const where = clip((lines.find((line) => line.startsWith('WHERE ')) || '').slice(6).replace(/\s+/g, ' ').trim(), 500);
    const at = lines.findIndex((line) => /^line ends: \d+/.test(line));
    const floating = at < 0 ? null : Number(lines[at].match(/\d+/)[0]);
    const solids = (page.match(/class="iso-solid/g) || []).length;
    const strokes = (page.match(/class="iso-line/g) || []).length;
    const faults = [
        ...probeFaults(probe),
        ...(where ? [`where: ${where}`] : []),
        ...colourFaults(page.replace(/<style\b[\s\S]*?<\/style>/gi, '')),
        ...(page.length > MAX_SHOWN_PAGE || page.includes('```') ? [`run: the figure fails to fit in the chat: its page is ${page.length.toLocaleString('en-GB')} characters${page.includes('```') ? ' and holds three backticks in a row' : ''}.`] : []),
        ...(solids < 3 ? ['kit: the page draws no solids with the kit (k.solidSvg of k.slabOf, k.cylinder or k.extrude), so it is a flat drawing.'] : []),
        ...(floating > 0 ? [`lines: ${[lines[at], ...lines.slice(at + 1, at + 8).filter((line) => /^\s+\S/.test(line))].join('\n')}\nEvery line ends on a stroke, a dot or an outline, or is marked free, as scripts/lines.mjs says.`] : [])
    ];
    const before = kept?.get('anatomy_build') || 0;
    kept?.set('anatomy_build', before + 1);
    const showing = `Anatomy ${name}`;
    const block = ['```component', `<Frame height="560px" title="${showing}">`, page.replace(/<\/head>/i, () => `${ANATOMY_THEME}</head>`), '</Frame>', '```'].join('\n');
    const broken = cannotShow(faults);
    const counts = `It draws ${solids} solids and ${strokes} lines.`;
    // As with a Hairline figure: one with something to fix goes back once, a second build is shown whatever is left, and
    // one that does not run or draws nothing is never shown.
    if (faults.length > 0 && (before === 0 || broken)) {
        kept?.set('unshown', broken ? { block: `_The figure “${name}” is not shown: it did not work when it was opened._`, key: showing } : { block, key: showing });
        return { content: `${[`Not shown yet. ${faults.length} to fix in ${name}.html:`, ...faults, mend].join('\n')}${kitHelp(code, where, kept)}${pageHelp(code, faults.join('\n'))}`, failed: 'failed', faults };
    }
    kept?.delete('unshown');
    show(block, showing);
    const seen = probe ? 'It was opened in a browser, the pointer was moved across it, and it ran without errors.' : 'It was not opened in a browser here.';
    const ends = floating === 0 ? ' The line check found no floating ends.' : floating === null ? ' The line check did not run.' : '';
    return { content: faults.length > 0
        ? [`Built ${name}.html and showed it to the user in the chat, with ${faults.length} still to fix:`, ...faults, `Tell the user what is still wrong, or mend it with anatomy_change. ${counts} You cannot see the page from here.`].join('\n')
        : `Built ${name}.html and showed it to the user in the chat, in the app's colours. ${counts} ${seen}${ends} You cannot see the page from here, so the close-ups the skill asks for have not been done.` };
};

// An Algorithmic Art page is the skill's viewer template with its variable parts filled: the model gives the sketch and a
// list of controls, and what the template says to always keep is taken from it word for word. The page names p5.js at
// the template's own address; the chat puts its local copy there, since a sealed page has no network.
const ART = 'anthropic-algorithmic-art';
const ART_STYLE = '<style>body{background:var(--app-background,#faf9f5)!important}.container{min-height:0!important}.sidebar{width:260px;box-shadow:none!important;background:var(--app-surface,#fff)!important;border:1px solid var(--anthropic-light-gray)}.seed-input,.seed-input:focus{background:var(--anthropic-light)!important;color:var(--anthropic-dark)}#canvas-container{background:var(--app-surface,#fff)!important;box-shadow:none!important}@media (max-width:820px){.container{flex-direction:column-reverse}.canvas-area{padding:0!important}.sidebar{width:100%;display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:0 24px}.sidebar h1,.sidebar .subtitle{grid-column:1/-1}.sidebar .subtitle{margin-bottom:20px}}</style>';
const ART_PALETTE = 'anthropic-dark:text, anthropic-light:background, anthropic-mid-gray:text 60%, anthropic-light-gray:border, anthropic-orange:primary, anthropic-blue:secondary, anthropic-green:tertiary';
const ART_HELP = String.raw`
// A colour of the app's theme, as it is now.
function appColor(name) {
  const kit = { background: 'anthropic-light', text: 'anthropic-dark', border: 'anthropic-light-gray', primary: 'anthropic-orange', secondary: 'anthropic-blue', tertiary: 'anthropic-green' };
  const style = getComputedStyle(document.documentElement);
  return (style.getPropertyValue('--app-' + name) || style.getPropertyValue('--' + (kit[name] || 'anthropic-mid-gray'))).trim() || '#888888';
}
// Controls: every slider and colour picker changes params and makes the artwork anew.
const artControls = __CONTROLS__;
const artDefaults = JSON.parse(JSON.stringify(params));
const artGet = (name) => name.split('.').reduce((at, key) => (at === undefined || at === null ? undefined : at[key]), params);
const artMake = initializeSystem;
initializeSystem = function () {
  randomSeed(params.seed);
  noiseSeed(params.seed);
  artMake();
  if (!isLooping()) redraw();
};
function artSet(name, value) {
  const keys = name.split('.');
  const last = keys.pop();
  keys.reduce((at, key) => at[key], params)[last] = value;
}
function artShow() {
  for (const one of artControls) {
    const value = artGet(one.name);
    const input = document.getElementById(one.name);
    if (value === undefined || !input) continue;
    input.value = value;
    document.getElementById(one.name + '-value').textContent = value;
  }
  updateSeedDisplay();
}
function updateParam(name, value) {
  artSet(name, Number(value));
  artShow();
  initializeSystem();
}
function updateColor(name, value) {
  artSet(name, value);
  artShow();
  initializeSystem();
}
function resetParameters() {
  Object.assign(params, JSON.parse(JSON.stringify(artDefaults)));
  artShow();
  initializeSystem();
}
window.addEventListener('load', function () {
  const loading = document.querySelector('.loading');
  if (loading) loading.style.display = 'none';
  const canvas = document.querySelector('canvas.p5Canvas');
  const holder = document.getElementById('canvas-container');
  if (canvas && !holder.contains(canvas)) holder.append(canvas);
  artShow();
  const missing = artControls.filter((one) => artGet(one.name) === undefined).map((one) => one.name);
  if (missing.length > 0) throw new Error('params has no ' + missing.join(', ') + ', which a control changes');
});
`;
const ART_PROBE = String.raw`
const errors = [];
const say = (text) => { const line = String(text || '').split('\n')[0].slice(0, 200); if (line && !errors.includes(line)) errors.push(line); };
addEventListener('error', (event) => say(event.message));
addEventListener('unhandledrejection', (event) => say(event.reason && event.reason.message || event.reason));
addEventListener('load', async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const colours = () => {
    const canvas = document.querySelector('canvas');
    if (!canvas || !canvas.width || !canvas.height) return 0;
    const small = document.createElement('canvas');
    small.width = small.height = 96;
    const pen = small.getContext('2d');
    pen.drawImage(canvas, 0, 0, 96, 96);
    const data = pen.getImageData(0, 0, 96, 96).data;
    const seen = new Set();
    for (let at = 0; at < data.length; at += 4) seen.add((data[at] >> 2) + ',' + (data[at + 1] >> 2) + ',' + (data[at + 2] >> 2) + ',' + (data[at + 3] >> 2));
    return seen.size;
  };
  // Frames are asked for here: a browser with no screen may not run any by itself.
  const frames = (count) => {
    const until = Date.now() + 4000;
    try { for (let at = 0; at < count && Date.now() < until; at += 1) redraw(); } catch (error) { say(error.message); }
  };
  await wait(1500);
  frames(40);
  let most = colours();
  for (const input of document.querySelectorAll('.sidebar input[type="range"], .sidebar input[type="color"]')) {
    input.value = input.type === 'color' ? '#336699' : input.max;
    input.dispatchEvent(new Event(input.type === 'color' ? 'change' : 'input', { bubbles: true }));
    frames(2);
    await wait(150);
  }
  for (const button of document.querySelectorAll('.sidebar button')) {
    button.click();
    frames(2);
    await wait(150);
  }
  frames(20);
  most = Math.max(most, colours());
  const out = document.createElement('pre');
  out.id = 'figure-probe';
  out.textContent = JSON.stringify({ errors: errors.slice(0, 4), colours: most, canvas: Boolean(document.querySelector('canvas')) });
  document.body.append(out);
});
`;
const ART_JOB = String.raw`p5=/root/node/node_modules/p5/lib/p5.min.js
if [ ! -f "$p5" ]; then echo NOP5; exit 0; fi
P5="$p5" node -e 'const fs=require("fs");const p=fs.readFileSync("page.html","utf8");const lib=fs.readFileSync(process.env.P5,"utf8");fs.writeFileSync("check.html",p.replace(/<script\b[^>]*\bp5(?:\.min)?\.js["\x27][^>]*>\s*<\/script>/i,()=>"<script>"+fs.readFileSync("probe.js","utf8")+"</script><script>"+lib+"</script>"))'
timeout 70 chromium --headless --no-sandbox --disable-gpu --enable-unsafe-swiftshader --window-size=1000,900 --virtual-time-budget=12000 --dump-dom "file://$PWD/check.html" 2>/dev/null | node -e 'let t="";process.stdin.on("data",(d)=>t+=d).on("end",()=>{const m=t.match(/<pre id="figure-probe">([^<]*)<\/pre>/);console.log("PROBE "+(m?m[1].replace(/&quot;/g,"\"").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&"):"none"))})'
rm -f probe.js check.html page.html`;
const inHtml = (text) => String(text ?? '').replace(/[&<>"]/g, (one) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[one]));
const artControls = (given) => (Array.isArray(given) ? given : []).filter((one) => one && /^[A-Za-z_$][\w$]*(\.[\w$]+)*$/.test(String(one.name ?? ''))).slice(0, 16).map((one) => {
    const number = (value, otherwise) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : otherwise);
    const color = one.type === 'color';
    return { name: String(one.name), label: clip(String(one.label || one.name), 60), type: color ? 'color' : 'slider', ...(color ? {} : { min: number(one.min, 0), max: number(one.max, 100), step: number(one.step, 1) }) };
});
const artPage = ({ title, subtitle, controls, code }) => {
    const template = skillFileText(SKILL_BY_ID.get(ART), 'templates/viewer.html');
    if (!template) return null;
    const between = (text, from, to) => { const start = text.indexOf(from); const end = text.indexOf(to, start + from.length); return start < 0 || end < 0 ? null : [start, end]; };
    const keep = between(template, 'function updateSeedDisplay()', 'function resetParameters()');
    const sides = between(template, '<!-- Parameters Section', '<!-- Actions Section');
    const script = between(template, '<script>\n', '</script>\n</body>');
    if (!keep || !sides || !script) return null;
    const row = (one) => (one.type === 'color'
        ? `<div class="color-group"><label>${inHtml(one.label)}</label><div class="color-picker-container"><input type="color" id="${one.name}" onchange="updateColor('${one.name}', this.value)"><span class="color-value" id="${one.name}-value"></span></div></div>`
        : `<div class="control-group"><label>${inHtml(one.label)}</label><div class="slider-container"><input type="range" id="${one.name}" min="${one.min}" max="${one.max}" step="${one.step}" oninput="updateParam('${one.name}', this.value)"><span class="value-display" id="${one.name}-value"></span></div></div>`);
    const section = (name, rows) => (rows.length > 0 ? `<div class="control-section">\n<h3>${name}</h3>\n${rows.map(row).join('\n')}\n</div>\n` : '');
    const body = `${code}\n\n${template.slice(...keep).trim()}\n${ART_HELP.replace('__CONTROLS__', () => JSON.stringify(controls.map(({ name }) => ({ name }))))}`;
    const page = template.slice(0, sides[0]) + section('Parameters', controls.filter((one) => one.type === 'slider')) + section('Colors', controls.filter((one) => one.type === 'color'))
        + template.slice(sides[1], script[0]) + `<script>\n${body}\n` + template.slice(script[1]);
    return {
        body,
        page: page.replace(/<!--[\s\S]*?-->\s*/g, '').replace(/<link\b[^>]*>\s*/g, '').replace(/<title>[^<]*<\/title>/, () => `<title>${inHtml(title)}</title>`)
            .replace('<h1>TITLE - EDIT</h1>', () => `<h1>${inHtml(title)}</h1>`).replace('<div class="subtitle">SUBHEADER - EDIT</div>', () => `<div class="subtitle">${inHtml(subtitle)}</div>`)
            .replace('</head>', () => `${ART_STYLE}\n</head>`)
    };
};
const artFaults = (probe) => {
    if (!probe) return [];
    if (probe.errors?.length > 0) return [`run: the figure fails when it is opened in a browser: ${probe.errors.join('; ')}`];
    if (!probe.canvas) return ['run: the figure draws nothing: setup() made no canvas.'];
    return probe.colours < 2 ? ['run: the figure draws nothing: its canvas is one flat colour after forty frames.'] : [];
};
const buildArt = async (given, { show, kept, chat, userId }) => {
    const code = given.code.replace(/\r\n/g, '\n').trim();
    const title = clip(String(given.title || 'Algorithmic art').replace(/["<>]/g, ''), 80);
    const subtitle = clip(String(given.subtitle || ''), 160);
    const nothing = (why) => ({ content: `Nothing was built. ${why}`, failed: 'failed' });
    if (code.startsWith(PROGRAM_AWAY)) return nothing('Give the whole sketch, or mend the last one with art_change.');
    if (code.includes('```') || /<\/script/i.test(code)) return nothing('The sketch must not contain three backticks in a row or a closing script tag. Send only JavaScript, no HTML.');
    if (code.length > MAX_PROGRAM_CHARS) return nothing('The sketch is too long.');
    const lacks = [[/\b(?:let|var|const)\s+params\s*=/, 'let params = { seed: 12345, ... }'], [/\bfunction\s+setup\s*\(/, 'function setup()'], [/\bfunction\s+initializeSystem\s*\(/, 'function initializeSystem()'], [/\bfunction\s+draw\s*\(/, 'function draw()']].filter(([pattern]) => !pattern.test(code)).map(([, name]) => name);
    if (lacks.length > 0) return nothing(`The sketch has no ${lacks.join(', no ')}. Each is needed, written just so.`);
    const controls = artControls(given.controls);
    const made = artPage({ title, subtitle, controls, code });
    if (!made) return nothing('The skill\'s viewer template could not be read.');
    keepFigure(userId, chat, { code, title, subtitle, controls }, 'art');
    const faults = [];
    let probe = null;
    try {
        // Only read through for mistakes in the writing: nothing of it is run on this server.
        new vm.Script(made.body, { filename: 'sketch.js' });
    } catch (error) {
        faults.push(`run: the figure fails when it is opened in a browser: ${error.message} (${String(error.stack || '').split('\n')[0]})`);
    }
    if (faults.length === 0 && sandboxReady()) {
        try {
            const answer = await runInSandbox({ language: 'bash', seconds: 120, files: [{ path: 'page.html', buffer: Buffer.from(made.page) }, { path: 'probe.js', buffer: Buffer.from(ART_PROBE) }], code: ART_JOB });
            probe = JSON.parse(String(answer.stdout || '').split('\n').find((line) => line.startsWith('PROBE {'))?.slice(6) || 'null');
        } catch {
            probe = null;
        }
        faults.push(...artFaults(probe));
    }
    const showing = `Artwork ${title}`;
    const block = ['```component', `<Frame height="640px" title="${title}" palette="${ART_PALETTE}">`, made.page, '</Frame>', '```'].join('\n');
    if (faults.length > 0) {
        kept?.set('unshown', { block: `_The artwork “${title}” is not shown: it did not work when it was opened._`, key: showing });
        return { content: [`Not shown yet. ${faults.length} to fix in the sketch:`, ...faults, 'Mend it with art_change, sending only the lines that change.'].join('\n'), failed: 'failed', faults };
    }
    kept?.delete('unshown');
    show(block, showing);
    return { content: `Built "${title}" from the skill's viewer template and showed it to the user in the chat, with ${controls.length} ${controls.length === 1 ? 'control' : 'controls'}. ${probe ? 'It was opened in a browser, every control and button was used, and it ran without errors.' : 'It was not opened in a browser here.'} You cannot see the page from here. The page cannot download files; the user saves it with "Save to my files".` };
};

// A CadSmith model or mechanism is a Python script the model writes, run on the chat's own computer as the skill has it
// run: saved in output/, with what it exports left there for the next call. This goes with it and does what the skill's
// previewer and reviewer would: it measures what was exported and writes a light copy the chat's 3D viewer can draw
// (from the STEP file when there is one, so a curved part is not sent as a hundred thousand triangles).
const CAD_DRIVER = String.raw`import glob, json, os, runpy, shutil, subprocess, sys, time
NAME = __NAME__
MODE = __MODE__
PARAMS = __PARAMS__
RUN = ['uv', 'run', 'mech', 'run']
LIMIT = 900000
os.makedirs('output', exist_ok=True)
src = os.path.join('output', NAME + '.py')
if os.path.exists(NAME + '.py'):
    shutil.copyfile(NAME + '.py', src)
    os.remove(NAME + '.py')
began = time.time() - 2

def fresh(*patterns):
    found = []
    for pattern in patterns:
        found += [f for f in glob.glob(pattern, recursive=True) if os.path.getmtime(f) >= began]
    return sorted(set(found))

status = None
if MODE == 'mechanism':
    done = subprocess.run(RUN + [src, '--output-dir', 'output', '--step'] + (['-p'] + PARAMS if PARAMS else []), capture_output=True, text=True)
    sys.stdout.write(done.stdout)
    sys.stderr.write(done.stderr[-4000:])
    status = done.returncode
else:
    sys.argv = [src]
    try:
        runpy.run_path(src, run_name='__main__')
    except SystemExit as stop:
        if stop.code not in (None, 0):
            print('The script ended itself with', stop.code, file=sys.stderr)
            sys.exit(1)
    except BaseException:
        kind, error, trace = sys.exc_info()
        own = trace
        while own is not None and os.path.abspath(own.tb_frame.f_code.co_filename) != os.path.abspath(src):
            own = own.tb_next
        sys.argv = [src]
        sys.excepthook(kind, error.with_traceback(own or trace), own or trace)
        sys.exit(1)
sys.stdout.flush()

facts = {'status': status, 'models': [], 'parts': 0, 'preview': None, 'note': '', 'views': None}

def views(mesh, width=36):
    import numpy as np
    import trimesh
    pts = np.vstack([mesh.vertices, trimesh.sample.sample_surface(mesh, 60000)[0]])
    lo, hi = pts.min(0), pts.max(0)
    span = np.maximum(hi - lo, 1e-9)
    scale = (width - 1) / span.max()
    text, grids = [], []
    for title, a, b, d, near_high in (('Front, seen from -y (x across, z up)', 0, 2, 1, False), ('Side, seen from +x (y across, z up)', 1, 2, 0, True), ('Top, seen from above (x across, y up)', 0, 1, 2, True)):
        cols = int(round(span[a] * scale)) + 1
        rows = int(round(span[b] * scale / 2)) + 1
        ci = np.clip(np.round((pts[:, a] - lo[a]) * scale).astype(int), 0, cols - 1)
        ri = np.clip(np.round((hi[b] - pts[:, b]) * scale / 2).astype(int), 0, rows - 1)
        depth = (pts[:, d] - lo[d]) / span[d]
        nearness = depth if near_high else 1 - depth
        grid = np.full((rows, cols), -1.0)
        np.maximum.at(grid, (ri, ci), nearness)
        lines = [''.join(' ' if v < 0 else '#' if v > 0.66 else '+' if v > 0.33 else '.' for v in row).rstrip() for row in grid]
        text.append(title + ':\n' + '\n'.join(lines))
    return '\n\n'.join(text)

def picture(mesh, path, width=220):
    import numpy as np
    import trimesh
    from PIL import Image
    pts = np.vstack([mesh.vertices, trimesh.sample.sample_surface(mesh, 400000)[0]])
    lo, hi = pts.min(0), pts.max(0)
    span = np.maximum(hi - lo, 1e-9)
    scale = (width - 1) / span.max()
    panels = []
    for a, b, d, near_high in ((0, 2, 1, False), (1, 2, 0, True), (0, 1, 2, True)):
        cols = int(round(span[a] * scale)) + 1
        rows = int(round(span[b] * scale)) + 1
        ci = np.clip(np.round((pts[:, a] - lo[a]) * scale).astype(int), 0, cols - 1)
        ri = np.clip(np.round((hi[b] - pts[:, b]) * scale).astype(int), 0, rows - 1)
        depth = (pts[:, d] - lo[d]) / span[d]
        nearness = depth if near_high else 1 - depth
        grid = np.full((rows, cols), -1.0)
        np.maximum.at(grid, (ri, ci), nearness)
        shade = np.where(grid < 0, 255, 200 - 150 * grid).astype('uint8')
        panels.append(shade)
    gap = 16
    height = max(p.shape[0] for p in panels)
    sheet = np.full((height + 2 * gap, sum(p.shape[1] for p in panels) + gap * (len(panels) + 1)), 255, 'uint8')
    x = gap
    for p in panels:
        sheet[gap:gap + p.shape[0], x:x + p.shape[1]] = p
        x += p.shape[1] + gap
    Image.fromarray(sheet).save(path)

PALETTE = [(0.74, 0.76, 0.80), (0.36, 0.55, 0.82), (0.86, 0.56, 0.30), (0.42, 0.72, 0.52), (0.80, 0.42, 0.45), (0.62, 0.52, 0.80), (0.82, 0.74, 0.38), (0.35, 0.70, 0.74)]
try:
    import trimesh
    coarse = []
    if MODE == 'mechanism':
        stls = fresh('output/*.mech/parts/*.stl')
        facts['parts'] = len(stls)
        shown = stls[:80]
    else:
        stls = fresh('output/**/*.stl')
        steps = fresh('output/**/*.step', 'output/**/*.stp')
        try:
            if steps:
                from build123d import import_step, export_stl
            for step in steps[:3]:
                shape = import_step(step)
                size = shape.bounding_box().size
                light = step + '.light.stl'
                export_stl(shape, light, tolerance=max(size.X, size.Y, size.Z, 1e-6) / 300, angular_tolerance=0.4)
                coarse.append(light)
                fine = os.path.splitext(step)[0] + '.stl'
                if not os.path.exists(fine):
                    export_stl(shape, fine)
                    stls.append(fine)
        except Exception as problem:
            facts['note'] = 'The STEP file could not be read back (%s). ' % str(problem)[:160]
        shown = coarse or stls[:3]

    def bodies(mesh):
        if len(mesh.faces) > 400000:
            return [mesh]
        split = list(mesh.split(only_watertight=False))
        return split or [mesh]

    if MODE != 'mechanism' and not stls:
        facts['elsewhere'] = [f for f in fresh('**/*.stl', '**/*.step', '**/*.stp', '/tmp/**/*.stl', '/tmp/**/*.step', '/tmp/**/*.stp') if not f.replace(os.sep, '/').startswith('output/')][:4]
    if MODE != 'mechanism':
        for stl in stls[:4]:
            mesh = trimesh.load(stl, force='mesh')
            facts['models'].append({
                'file': os.path.relpath(stl, 'output').replace(os.sep, '/'), 'triangles': int(len(mesh.faces)), 'bodies': len(bodies(mesh)),
                'size': [round(float(side), 3) for side in mesh.extents] if len(mesh.faces) else [0, 0, 0],
                'watertight': bool(mesh.is_watertight), 'volume': round(abs(float(mesh.volume)), 3) if mesh.is_watertight else None
            })
        named = [stl for stl in stls if os.path.basename(stl) == NAME + '.stl'] or stls[:1]
        if named:
            looked = trimesh.load(named[0], force='mesh')
            if 0 < len(looked.faces) <= 400000:
                try:
                    facts['views'] = views(looked)
                    picture(looked, 'cad-views.png')
                except Exception as problem:
                    facts['note'] += 'Its views could not be drawn (%s). ' % str(problem)[:120]
    pieces = []
    for stl in shown:
        mesh = trimesh.load(stl, force='mesh')
        pieces += [mesh] if MODE == 'mechanism' else bodies(mesh)[:24]
    lines, offset = [], 0
    for index, mesh in enumerate(pieces):
        tint = ' %.2f %.2f %.2f' % PALETTE[index % len(PALETTE)] if len(pieces) > 1 else ''
        lines += ['v %.3f %.3f %.3f%s' % (v[0], v[1], v[2], tint) for v in mesh.vertices]
        lines += ['f %d %d %d' % (f[0] + offset + 1, f[1] + offset + 1, f[2] + offset + 1) for f in mesh.faces]
        offset += len(mesh.vertices)
    text = '\n'.join(lines)
    if not lines:
        pass
    elif len(text) > LIMIT:
        facts['note'] += 'It is too detailed to draw in the chat (%d triangles). ' % sum(len(mesh.faces) for mesh in pieces)
    else:
        with open('cad-preview.obj', 'w') as out:
            out.write(text)
        facts['preview'] = 'cad-preview.obj'
    for light in coarse:
        os.remove(light)
except Exception as problem:
    facts['note'] += 'It could not be measured (%s: %s). ' % (type(problem).__name__, str(problem)[:200])
print('CAD ' + json.dumps(facts))
`;
const CAD_EXPORTER = String.raw`import os, runpy, sys
NAME = __NAME__
FORMAT = __FORMAT__
stl = os.path.join('output', NAME + '.stl')
step = os.path.join('output', NAME + '.step')
src = os.path.join('output', NAME + '.py')
if os.path.exists(NAME + '.py'):
    os.makedirs('output', exist_ok=True)
    if not os.path.exists(src):
        os.replace(NAME + '.py', src)
    else:
        os.remove(NAME + '.py')
if not os.path.exists(stl) and not os.path.exists(step) and os.path.exists(src):
    sys.argv = [src]
    runpy.run_path(src, run_name='__main__')
if not os.path.exists(stl) and os.path.exists(step):
    from build123d import import_step, export_stl
    export_stl(import_step(step), stl)
if not os.path.exists(stl):
    print('NOTHING')
    sys.exit(0)
import numpy, trimesh
mesh = trimesh.load(stl, force='mesh')
if FORMAT in ('glb', 'gltf'):
    mesh.apply_transform(trimesh.transformations.rotation_matrix(-numpy.pi / 2, [1, 0, 0]))
out = os.path.join('output', NAME + '.' + FORMAT)
mesh.export(out)
os.utime(out, None)
print('EXPORTED %s %d %d' % (out, os.path.getsize(out), len(mesh.faces)))
`;
const cadName = (given, fallback) => String(given ?? '').trim().toLowerCase().replace(/\.py$/, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || fallback;
const MAX_CAD_BLOCK = 950000;
// A model's export that names a file outside ./output/, or a script that makes result and exports nothing, is put right
// before it runs: it is the one thing the skill's examples all end with, and small models miss it most.
export const tidyExports = (code, name) => {
    let out = code.replace(/\b(export_(step|stl))\(\s*([^,()]+?)\s*,\s*(['"])([^'"\n]*)\4/g, (all, call, kind, shape, quote, path) => (/^(\.\/)?output\//.test(path) ? all
        : `${call}(${shape}, "./output/${cadName(path.split('/').pop().replace(/\.(step|stp|stl)$/i, ''), name)}.${kind}"`));
    if (!/\bexport_(step|stl)\(|exporters\.export\(|\.export\(/.test(out) && /^result\s*=/m.test(out)) out = `${out.replace(/\s+$/, '')}\n\nexport_step(result, "./output/${name}.step")\nexport_stl(result, "./output/${name}.stl")`;
    return out;
};
const buildCad = async (given, input, context, mode) => {
    const { show, kept, chat, userId } = context;
    const name0 = cadName(input?.name, mode === 'model' ? 'model' : 'mechanism');
    const code = mode === 'model' ? tidyExports(given.replace(/\r\n/g, '\n').trim(), name0) : given.replace(/\r\n/g, '\n').trim();
    const change = 'cad_change';
    const nothing = (why) => ({ content: `Nothing was run. ${why}`, failed: 'failed' });
    if (!code || code.startsWith(PROGRAM_AWAY)) return nothing(`Give the whole script, or mend the last one with ${change}.`);
    if (code.length > MAX_PROGRAM_CHARS) return nothing('The script is too long.');
    if (mode === 'model' && !/\b(build123d|cadquery)\b/.test(code)) return nothing('A CadSmith model is a build123d or CadQuery script, as references/build123d-guide.md shows: it starts with from build123d import * and ends by exporting to ./output/<name>.step and ./output/<name>.stl.');
    if (mode === 'mechanism' && !/\bmech\b/.test(code)) return nothing('A CadSmith mechanism is written with the skill\'s mech library, as its examples are: def build(...) -> Assembly, ending with run(build()).');
    const name = name0;
    const folder = inHome(String(input?.save_to ?? '').trim() || 'CadSmith');
    keepFigure(userId, chat, { code, name, mode, folder }, 'cad');
    const params = String(input?.params ?? '').split(/[\s,]+/).filter((one) => /^[\w.]+=[\w.:+-]+$/.test(one)).slice(0, 12);
    const driver = CAD_DRIVER.replace('__NAME__', () => JSON.stringify(name)).replace('__MODE__', () => JSON.stringify(mode)).replace('__PARAMS__', () => JSON.stringify(params));
    let answer;
    try {
        answer = await runInSandbox({ language: 'python', code: driver, files: [{ path: `${name}.py`, buffer: Buffer.from(`${code}\n`) }], seconds: 600, keep: chat ? `${userId}:${chat.id}` : null });
    } catch (error) {
        return nothing(error.message);
    }
    const lines = String(answer.stdout || '').replace(/\r/g, '').split('\n');
    let facts = null;
    try {
        facts = JSON.parse(lines.find((line) => line.startsWith('CAD {'))?.slice(4) || 'null');
    } catch {
        facts = null;
    }
    // The summary's last line points at the skill's own viewer and `mech shot`, which are not here.
    const printed = lines.filter((line) => !line.startsWith('CAD {') && !(mode === 'mechanism' && /^view\b/.test(line))).join('\n').trim();
    const mend = `The script is kept. Mend it with ${change}, sending only the lines that change.`;
    if (answer.timedOut || answer.killed || (answer.exitCode !== 0 && !facts)) {
        const why = answer.killed ? 'the script was ended by the computer it ran on, most likely for using too much memory' : answer.timedOut ? 'the script ran for longer than ten minutes' : 'the script failed';
        return { content: [`Nothing was shown: ${why}.`, answer.stderr && `Errors:\n${bothEnds(answer.stderr, 3500)}`, printed && `It printed:\n${bothEnds(printed, 2500)}`, `${mend}${guideLine(chat, code, answer.stderr, kept)}`].filter(Boolean).join('\n\n'), failed: 'failed', faults: [errorLine(answer.stderr) || `Nothing was shown: ${why}.`], log: answer.stderr };
    }
    const preview = (answer.files || []).find((file) => file.path === 'cad-preview.obj');
    const made = (answer.files || []).filter((file) => /^output\//.test(file.path) && /\.(py|step|stp|stl)$/i.test(file.path) && (mode === 'model' || !/\/parts\//.test(file.path)))
        .map((file) => ({ path: file.path.replace(/^output\//, ''), buffer: file.buffer }));
    const invalid = mode === 'mechanism' && facts?.status === 3;
    if (!preview && (invalid || (facts?.models || []).length === 0) && !(facts?.note || '').includes('too detailed')) {
        const why = mode === 'mechanism' ? 'the mechanism is not valid or its analysis failed, so there is nothing to draw'
            : noModelWhy(name, code, facts?.elsewhere);
        return { content: [`Nothing was shown: ${why}.`, printed && (mode === 'mechanism' ? printed : `It printed:\n${bothEnds(printed, 2500)}`), answer.stderr && `Errors:\n${bothEnds(answer.stderr, 2500)}`, facts?.note, mend].filter(Boolean).join('\n\n'), failed: 'failed', faults: [`Nothing was shown: ${why}.`] };
    }
    const number = (value) => Number(value).toLocaleString('en-GB', { maximumFractionDigits: 2 });
    const measured = (facts?.models || []).map((one) => `${one.file}: ${one.bodies === 1 ? '1 body' : `${one.bodies} separate bodies`}, ${one.size.map(number).join(' × ')} (x × y × z), ${one.volume === null ? 'no volume, because it is NOT watertight' : `volume ${number(one.volume)}, watertight`}, ${number(one.triangles)} triangles.`);
    const plan = mode === 'model' ? chatFigures.get(programKey(userId, chat))?.cadPlan : null;
    const main = (facts?.models || []).find((one) => one.file === `${name}.stl`) || facts?.models?.[0];
    const faults = (facts?.models || []).flatMap((one) => [
        one.triangles === 0 && `${one.file} is empty: nothing was exported into it.`,
        one.triangles > 0 && !one.watertight && `${one.file} is not watertight: it has open edges, so it cannot be printed or measured. A fillet or a cut that failed, or faces that only touch, leave it so.`,
        one.triangles > 0 && one.watertight && one.volume === 0 && `${one.file} has no volume: it is a flat face, not a solid.`
    ].filter(Boolean)).concat(plan && main?.triangles > 0 ? [
        sizeFault(main.size, plan.size),
        piecesFault(facts?.models, main, plan.pieces)
    ].filter(Boolean) : []);
    // The plan's own faults, kept on the result so the reply can be held to them.
    const planFault = plan && main?.triangles > 0 ? [sizeFault(main.size, plan.size), piecesFault(facts?.models, main, plan.pieces)].filter(Boolean).join(' ') || null : null;
    const replan = planFault ? PLAN_MAY_BE_WRONG : '';
    // What it looks like, for every model: text views anyone can read, and a picture for a model that can see.
    const viewsText = facts?.views ? `What it looks like (# nearest, + middle, . farthest; one character is about ${number(Math.max(...(main?.size || [1])) / 35)} mm across and twice that down):\n${facts.views}\nCompare these outlines with the real object: does each part show, the right shape and the right way round?` : '';
    const viewsPicture = (answer.files || []).find((file) => file.path === 'cad-views.png');
    const pictured = viewsPicture ? { images: [viewsPicture.buffer.toString('base64')] } : {};
    const before = kept?.get('cad_build') || 0;
    kept?.set('cad_build', before + 1);
    const showing = `Model ${name}`;
    const text = preview ? preview.buffer.toString('utf8') : '';
    const block = text && text.length <= MAX_CAD_BLOCK ? ['```component', `<Model3D format="obj" fileName="${name}.obj">`, text, '</Model3D>', '```'].join('\n') : null;
    if (faults.length > 0 && before === 0) {
        if (block) kept?.set('unshown', { block, key: showing });
        return { content: [`Not shown yet. ${faults.length} to fix in ${name}:`, ...faults, ...measured, viewsText, mend, replan].filter(Boolean).join('\n'), failed: 'failed', faults, planFault, ...pictured };
    }
    kept?.delete('unshown');
    if (block) show(block, showing);
    const saved = await saveOrOffer({ fn: mode === 'model' ? 'cad_build' : 'mech_run', folder, made, context });
    const drawn = block ? `showed it to the user in the chat's 3D viewer${mode === 'mechanism' ? `, ${facts.parts} parts at the home pose` : ''}` : 'could not draw it in the chat';
    const head = mode === 'mechanism' ? `Ran ${name} and ${drawn}. The summary:` : `Built ${name} and ${drawn}${faults.length > 0 ? `, with ${faults.length} still to fix` : ''}.`;
    // The result ends with what was measured and how to speak of it, so the reply is grounded in the numbers.
    const grounded = mode === 'mechanism' ? null : [`Measured:\n${measured.join('\n')}`, groundLine(plan, planFault, faults.length)].join('\n');
    return { content: [head, mode === 'mechanism' ? printed : faults.join('\n'), viewsText, mode === 'model' && printed && `It printed:\n${bothEnds(printed, 2000)}`, mode === 'mechanism' && answer.stderr && `Errors:\n${bothEnds(answer.stderr, 2000)}`, facts?.note, saved, viewsPicture ? 'The three views are attached as a picture too.' : 'You cannot see the viewer from here.', replan, grounded].filter(Boolean).join('\n\n'), planFault, ...pictured };
};
// How to speak of a model that was shown: from its numbers, and as matching the plan only when the size check passed.
export const groundLine = (plan, planFault, faults = 0) => {
    const told = 'Tell the user what was built from these numbers.';
    if (planFault) return `${told} It does not match the plan: do not say it matches, is as specified or is correct.`;
    if (!plan) return `${told} Nothing checked it against a plan, so do not say it matches one.`;
    if (!plan.size) return `${told} The plan gave no size, so its size was not checked: do not say it matches the plan's size.`;
    return `${told} The size check passed${plan.pieces ? ' and so did the pieces' : ''}, so you may say it matches the plan${faults > 0 ? ', but say what is still to fix' : ''}.`;
};
// The export paths a script names that are not the ones wanted, read from its text.
export const exportsElsewhere = (code, name) => [...new Set([...String(code || '').matchAll(/["'`]([^"'`\n]*\.(?:step|stp|stl))["'`]/gi)].map((found) => found[1]))]
    .filter((path) => path.replace(/^\.\//, '') !== `output/${name}.step` && path.replace(/^\.\//, '') !== `output/${name}.stl`).slice(0, 4);
export const noModelWhy = (name, code, found = []) => {
    const wanted = `./output/${name}.step and ./output/${name}.stl`;
    const used = [...new Set([...(found || []), ...exportsElsewhere(code, name)])].slice(0, 4);
    if (used.length > 0) return `the script exported to ${used.join(', ')}, which is not where a model is read from. Export to ${wanted} instead: export_step(result, "./output/${name}.step") and export_stl(result, "./output/${name}.stl")`;
    return `the script ran but exported no model. End it with export_step(result, "./output/${name}.step") and export_stl(result, "./output/${name}.stl")`;
};
const exportCad = async (input, context) => {
    const { chat, userId } = context;
    const held = chatFigures.get(programKey(userId, chat))?.cad;
    const name = cadName(input?.name, held?.name || 'model');
    const format = ['stl', 'obj', 'glb', 'ply', '3mf', 'off'].includes(input?.format) ? input.format : null;
    if (!format) return { content: 'Nothing was exported. Say which kind of file: stl, obj, glb, ply, 3mf or off.', failed: 'failed' };
    const script = held?.name === name && held.mode === 'model' ? [{ path: `${name}.py`, buffer: Buffer.from(`${held.code}\n`) }] : [];
    let answer;
    try {
        answer = await runInSandbox({ language: 'python', code: CAD_EXPORTER.replace('__NAME__', () => JSON.stringify(name)).replace('__FORMAT__', () => JSON.stringify(format)), files: script, seconds: 600, keep: chat ? `${userId}:${chat.id}` : null });
    } catch (error) {
        return { content: `Nothing was exported. ${error.message}`, failed: 'failed' };
    }
    const done = String(answer.stdout || '').match(/^EXPORTED (\S+) (\d+) (\d+)$/m);
    const file = done && (answer.files || []).find((one) => one.path === done[1]);
    if (!file) {
        const why = /^NOTHING$/m.test(answer.stdout || '') ? `there is no output/${name}.stl or output/${name}.step on this chat's computer. Build the model first with cad_build` : 'the export failed';
        return { content: [`Nothing was exported: ${why}.`, answer.stderr && `Errors:\n${bothEnds(answer.stderr, 2500)}`].filter(Boolean).join('\n\n'), failed: 'failed' };
    }
    const folder = inHome(String(input?.save_to ?? '').trim() || held?.folder || 'CadSmith');
    const saved = await saveOrOffer({ fn: 'cad_export', folder, made: [{ path: file.path.replace(/^output\//, ''), buffer: file.buffer }], context });
    return { content: `Exported ${name}.${format}: ${Number(done[3]).toLocaleString('en-GB')} triangles, ${Number(done[2]).toLocaleString('en-GB')} bytes.\n\n${saved}` };
};

// The render refuses a page for small things that were only left out, and a page takes a small model many minutes to
// write: the kit's link and a label on a drawing are put in for it, and it is told, so it can say them better.
const tidyExplainer = (given, title) => {
    const added = [];
    let page = given;
    if (!/data-ve-kit/.test(page)) {
        const link = '<link rel="stylesheet" href="kit.css" data-ve-kit>';
        page = /<head\b[^>]*>/i.test(page) ? page.replace(/<head\b[^>]*>/i, (head) => `${head}\n${link}`) : /<html\b[^>]*>/i.test(page) ? page.replace(/<html\b[^>]*>/i, (root) => `${root}\n<head>${link}</head>`) : `<!doctype html>\n<html lang="en">\n<head><title>${inHtml(title)}</title>${link}</head>\n<body><main>\n${page}\n</main></body>\n</html>`;
        added.push('the kit\'s link in <head>');
    }
    const heads = page.match(/<link\b[^>]*data-ve-kit[^>]*>/gi) || [];
    if (heads.length > 1) {
        let kept = false;
        page = page.replace(/<link\b[^>]*data-ve-kit[^>]*>/gi, (link) => { if (kept) return ''; kept = true; return link; });
    }
    let labels = 0;
    // Scripts are left as they are: what looks like a drawing in one is text.
    page = page.split(/(<script\b[\s\S]*?<\/script>)/i).map((part) => (/^<script\b/i.test(part) ? part : part.replace(/<(svg|pre)\b([^>]*)>(?=([\s\S]{0,400}))/gi, (tag, name, attributes, after) => {
        if (/^pre$/i.test(name) && !/\bmermaid\b/i.test(attributes)) return tag;
        if (/\baria-(label|labelledby|hidden)\b/i.test(attributes) || /^\s*<title\b/i.test(after)) return tag;
        labels += 1;
        const closed = /\/\s*$/.test(attributes);
        return `<${name}${attributes.replace(/\/\s*$/, '')} aria-label="${inHtml(title)}"${closed ? ' /' : ''}>`;
    }))).join('');
    if (labels > 0) added.push(`aria-label="${title}" on ${labels === 1 ? 'a drawing' : `${labels} drawings`} that had none`);
    return { page, added };
};
// The report says a label is too small and not how much larger it must be: a model that guesses asks again and again.
const labelSizes = (report) => {
    const least = new Map();
    for (const [, size, label] of report.matchAll(/label renders at ([0-9.]+)px at [0-9]+px \("([^"]*)"\)/g)) least.set(label, Math.min(least.get(label) ?? Infinity, Number(size)));
    const lines = [...least].filter(([, size]) => size > 0).map(([label, size]) => `“${label}”: make its font-size ${(Math.ceil((12.2 / size) * 100) / 100).toFixed(2)} times what it is`);
    return lines.length > 0 ? `\nEnough, in one change: ${lines.join('; ')}, for every label of that size, and move any that would then lie on the drawing.` : '';
};
const buildExplainer = async (given, named, { show, kept, chat, userId }) => {
    const title = clip(String(named || 'Visual explainer').replace(/["<>]/g, ''), 80);
    const source = given.replace(/\r\n/g, '\n').trim();
    if (!source || source.startsWith(PROGRAM_AWAY)) return { content: 'Nothing was rendered. Give the whole page, or mend the last one with visual_explainer_change.', failed: 'failed' };
    if (source.length > MAX_PROGRAM_CHARS) return { content: `Nothing was rendered. A page may be at most ${MAX_PROGRAM_CHARS.toLocaleString('en-GB')} characters.`, failed: 'failed' };
    const { page, added } = tidyExplainer(source, title);
    keepFigure(userId, chat, { code: page, title }, 'visual_explainer');
    const put = added.length > 0 ? `\nPut in for you: ${added.join('; ')}. Say it better with visual_explainer_change if the drawing needs it.` : '';
    const mend = 'Mend it with visual_explainer_change, sending only the lines that change.';
    let answer;
    try {
        // The rendered page asks Google for its fonts, and the check in the browser waits for the page to load, so
        // this one job may reach those two addresses and nothing else.
        answer = await runInSandbox({ language: 'bash', seconds: 120, allow: ['fonts.googleapis.com', 'fonts.gstatic.com'], files: [{ path: 'page.src.html', buffer: Buffer.from(page) }], code: 'node /root/skills/visual-explainer/kit/render.mjs page.src.html -o page.html 2>&1' });
    } catch (error) {
        return { content: `Nothing was rendered. ${error.message} The page is kept: visual_explainer_change renders it again.`, failed: 'failed' };
    }
    const report = String(answer.stdout || '').replace(/\/root\/work\//g, '').trim();
    const built = (answer.files || []).find((one) => one.path === 'page.html');
    if (!built) return { content: `Nothing was shown: the render wrote no page.\n${clip(report || answer.stderr, 4000)}${put}\n${mend}`, failed: 'failed', faults: [errorLine(report || answer.stderr) || 'Nothing was shown: the render wrote no page.'] };
    const tinted = colourFaults(page);
    const problems = answer.exitCode !== 0 || tinted.length > 0;
    const colourLine = tinted.length > 0 ? `\n✗ ${tinted[0]}` : '';
    // A page with something to fix goes back once before it is shown, as the skill has it fixed first; a second
    // render is shown whatever is left, so the person is never left with nothing.
    const before = kept?.get('visual_explainer_render') || 0;
    kept?.set('visual_explainer_render', before + 1);
    const block = explainerBlock(built.buffer.toString('utf8'), title);
    const showing = `Visual explainer ${title}`;
    if (problems && before === 0) {
        kept?.set('unshown', { block, key: showing });
        return { content: `Not shown yet. The render found something to fix:\n${clip(report, 4000)}${colourLine}${labelSizes(report)}${put}\n${mend}`, failed: 'failed', faults: [errorLine(report) || (tinted.length > 0 ? `✗ ${tinted[0]}` : 'The render found something to fix.')] };
    }
    kept?.delete('unshown');
    show(block, showing);
    return { content: `Rendered and showed "${title}" to the user in the chat, in the app's theme.${problems ? ' Still to fix:' : ' Report:'}\n${clip(report, 3000)}${colourLine}${problems ? labelSizes(report) : ''}${put}\n${problems ? 'The user has the page. Mend it once with visual_explainer_change if it is worth it, then go on. ' : ''}You cannot see the page from here.` };
};

// A built Visual Explainer page holds the kit's styles and scripts word for word. In the reply they are named, as Parts
// the chat fills from the skill's own files, so the chat keeps only the page's own text. A page whose kit does not
// match the files here is kept whole. The kit's colours and fonts give way to the app's theme.
const EXPLAINER = 'explainer-visual-explainer';
const EXPLAINER_PALETTE = 'bg:background, surface:surface, node-top:surface, border:border, border-bright:text 45%, text:text, text-dim:text 65%, accent:primary, accent-dim:primary 14%, ok:success, warn:warning, risk:error, info:secondary';
const explainerKit = (page) => {
    const skill = SKILLS.find((one) => one.id === EXPLAINER);
    const read = (name) => skillFileText(skill, `kit/${name}`);
    const parts = [];
    let text = page;
    const swapBlock = (tag, choices, join, prefix) => {
        const found = text.match(new RegExp(`(<${tag} data-ve-kit[^>]*>)([\\s\\S]*?)(</${tag}>)`));
        if (!found) return;
        for (const names of choices) {
            const files = names.map(read);
            if (files.some((one) => one === null)) continue;
            const whole = join(files);
            if (found[2].replace(/\r\n/g, '\n').trim() !== whole.trim()) continue;
            const markers = names.map((name, at) => `/*${prefix}_${at + 1}*/`).join('');
            names.forEach((name, at) => parts.push(`<Part name="${prefix}_${at + 1}" file="${EXPLAINER}/kit/${name}" />`));
            text = text.replace(found[0], () => `${found[1]}${markers}${found[3]}`);
            return;
        }
    };
    swapBlock('style', [['kit.css'], ['kit.css', 'ask.css'], ['kit.css', 'mermaid.css'], ['kit.css', 'ask.css', 'mermaid.css']], (files) => files.join(''), 'VE_CSS');
    swapBlock('script', [['reply.js', 'kit.js'], ['reply.js', 'ask.js', 'kit.js']], (files) => files.join('\n').replace(/<\/script/gi, '<\\/script'), 'VE_JS');
    return { text, parts };
};
const explainerBlock = (page, title) => {
    const { text, parts } = explainerKit(page);
    return ['```component', `<Frame height="720px" title="${title}" palette="${EXPLAINER_PALETTE}">`, text, ...parts, '</Frame>', '```'].join('\n');
};

// The skills whose own files are in the sandbox snapshot, by their folder there (/root/skills/<folder>). With sandboxes
// set up, these lack nothing: their commands run, as programs a model writes, beside their files.
const SANDBOX_SKILLS = { 'anthropic-docx': 'docx', 'anthropic-pptx': 'pptx', 'anthropic-xlsx': 'xlsx', 'anthropic-pdf': 'pdf', 'hairline-hairline-create': 'hairline-create', 'marketing-conversion-tracking': 'conversion-tracking', 'taste-taste-skill': 'taste', 'anatomy-anatomy': 'anatomy', 'explainer-visual-explainer': 'visual-explainer', 'cadsmith-make-model': 'cadsmith', 'cadsmith-make-mechanism': 'cadsmith', 'cadsmith-edit-model': 'cadsmith', 'cadsmith-export-model': 'cadsmith', 'anthropic-canvas-design': 'canvas-design', 'anthropic-slack-gif-creator': 'slack-gif-creator' };
// Whose files a reply may reach: the sign-in of the person who sent the message, and their home folder.
const filesScope = new AsyncLocalStorage();
const personFiles = () => createFilesClient({ baseUrl: process.env.FILESYSTEM_ONE_URL, accessToken: filesScope.getStore()?.token });
// A person's files live in /<username>; a folder made anywhere else is one they never see. A folder a model names is put
// inside their home folder unless it is already there or holds one of the files it was given (such as a shared one).
const inHome = (folder, given = []) => {
    const home = filesScope.getStore()?.home;
    const clean = `/${String(folder || '').split('/').filter((part) => part && part !== '.' && part !== '..').join('/')}`;
    if (!home || clean === home || clean.startsWith(`${home}/`)) return clean;
    if (given.some((one) => path.posix.dirname(String(one)) === clean)) return clean;
    return clean === '/' ? home : `${home}${clean}`;
};
const readPersonFiles = async (files, paths) => {
    const read = [];
    for (const one of paths) {
        const file = await files.bytes(one);
        read.push({ path: file.name, buffer: file.buffer });
    }
    return read;
};
// What a script or program made is saved beside the person's files, never over one of them.
// Files a model made and wants saved wait here for the person, who is asked without the reply being held up. They are
// kept in memory for two hours, up to SAVES_BYTES in all.
const SAVES_MS = 2 * 60 * 60 * 1000;
const SAVES_BYTES = 300 * 1024 * 1024;
const pendingSaves = new Map();
const tidySaves = () => {
    for (const [id, one] of pendingSaves) if (Date.now() - one.at > SAVES_MS) pendingSaves.delete(id);
    let bytes = [...pendingSaves.values()].reduce((sum, one) => sum + one.bytes, 0);
    for (const [id, one] of pendingSaves) {
        if (bytes <= SAVES_BYTES) break;
        bytes -= one.bytes;
        pendingSaves.delete(id);
    }
};
// What has the person's word already in this chat is saved at once; the rest is offered to them on the step.
const saveOrOffer = async ({ fn, folder, made, context }) => {
    const { chat, userId, offer } = context;
    if (made.length === 0) return '';
    if (!folder || !chat || !offer || (chat.allowedTools || []).includes(fn)) return savePersonFiles(personFiles(), folder, made);
    const id = crypto.randomBytes(8).toString('hex');
    const save = { id, folder, names: made.map((file) => file.path).slice(0, 40), state: 'waiting' };
    pendingSaves.set(id, { userId: String(userId), chatId: String(chat.id), chat, fn, folder, files: made, at: Date.now(), bytes: made.reduce((sum, file) => sum + file.buffer.length, 0), step: offer(save) });
    tidySaves();
    return `It made ${made.map((file) => file.path).join(', ')}. The user is being asked whether to save them in ${folder}; you need not wait. Go on, and do not say they are saved.`;
};
export const answerSave = asyncHandler(async (req, res) => {
    const chat = await Chat.exists({ _id: req.params.id, service: SERVICE, owner: req.user.id });
    const held = pendingSaves.get(req.params.saveId);
    if (!chat || !held || held.chatId !== req.params.id || held.userId !== String(req.user.id)) return res.status(404).json({ success: false, message: 'These files are no longer kept. Ask for them again.' });
    const { answer } = req.body;
    let message = 'Not saved.';
    if (answer !== 'no') {
        try {
            await createFilesClient({ baseUrl: process.env.FILESYSTEM_ONE_URL, accessToken: req.cookies?.accessToken }).upload(held.folder, held.files);
        } catch (error) {
            return sendOllamaError(res, error instanceof OllamaError ? error : new OllamaError('FILE_NOT_SAVED', error.message));
        }
        message = `Saved in ${held.folder}.`;
    }
    const state = answer === 'no' ? 'dropped' : 'saved';
    pendingSaves.delete(req.params.saveId);
    if (held.step?.save) held.step.save.state = state;
    const allow = answer === 'always' ? (PROGRAM_CALLS.has(held.fn) ? [...PROGRAM_CALLS] : [held.fn]) : [];
    if (allow.length > 0) held.chat.allowedTools = [...new Set([...(held.chat.allowedTools || []), ...allow])];
    await Chat.updateOne({ _id: req.params.id }, {
        $set: { 'messages.$[message].steps.$[step].save.state': state },
        ...(allow.length > 0 ? { $addToSet: { allowedTools: { $each: allow } } } : {})
    }, { arrayFilters: [{ 'message.steps.save.id': req.params.saveId }, { 'step.save.id': req.params.saveId }] });
    getNotificationService().sendToUser(String(req.user.id), { type: 'chat:changed', data: { id: req.params.id, removed: false } });
    res.status(200).json({ success: true, state, message });
});
const savePersonFiles = async (files, folder, made) => {
    if (made.length === 0) return '';
    const names = made.map((file) => file.path).join(', ');
    if (!folder || folder === '/') return `It made ${names}, but nothing was saved. To save any of it, call change_program with save listing the files and save_to, a folder in the user's FilesystemOne: nothing is run again.`;
    try {
        await files.upload(folder, made);
        return `Saved in ${folder}: ${names}. A name already taken there was not overwritten; that file was given a new name.`;
    } catch {
        return `It made ${names}, but they could not be saved in ${folder}.`;
    }
};
// What a program printed, kept to a length with its start and its end: the end is where an error says what it is.
const bothEnds = (text, limit) => (text.length <= limit ? text : `${text.slice(0, Math.floor(limit / 3))}\n[... ${(text.length - limit).toLocaleString('en-GB')} characters left out ...]\n${text.slice(text.length - Math.ceil((limit * 2) / 3))}`);
const reportRun = (title, answer, saved) => {
    const ended = answer.killed ? `was ended by the computer it ran on after ${Math.round(answer.ranMs / 1000)} seconds, most likely for using too much memory`
        : answer.timedOut ? `was stopped because it ran longer than ${answer.seconds ? `${answer.seconds} seconds` : 'it may'}. Errors shows where it was, when that is known` : `finished with exit code ${answer.exitCode}`;
    const left = (answer.skipped || []).length > 0 ? `Not returned, being past the limit on files: ${answer.skipped.join(', ')}.` : '';
    const content = [`${title} ${ended}.`, answer.stdout && `It printed:\n${bothEnds(answer.stdout, 6000)}`, answer.stderr && `Errors:\n${bothEnds(answer.stderr, 3500)}`, saved, left].filter(Boolean).join('\n\n');
    return { content, ...(answer.timedOut || answer.exitCode !== 0 ? { failed: 'failed' } : {}) };
};
// A call touches the person's files only when it names files to send or a folder to save into: with neither, nothing
// of theirs is read and what it makes is not saved, so it runs without asking.
const saveFolder = (input, paths) => {
    const named = String(input?.save_to ?? '').trim();
    if (named) return inHome(named, paths);
    return paths[0] ? path.posix.dirname(paths[0]) : '';
};
// Only reading the person's files needs their word before a program runs; what it makes is offered to them afterwards.
const touchesFiles = (input) => Array.isArray(input?.files) && input.files.some((one) => String(one).trim());
const filesParameter = { type: 'array', items: { type: 'string' }, description: 'FilesystemOne paths of the files it works on, such as /docs/report.docx' };
const saveParameter = { type: 'string', description: 'The FilesystemOne folder for the files it makes. Left out, the folder of the first file.' };
// A program the model writes, run in a sandbox: what most skills' commands come to, and what a skill that has the model
// write its own build or check needs. One that reads or writes the person's files asks first.
const MAX_PROGRAM_CHARS = 100000;
const LOOK_TYPES = /\.(png|jpe?g|webp|gif)$/i;
const MAX_LOOKS = 6;
const MAX_LOOK_BYTES = 3 * 1024 * 1024;
const programFunction = () => ({
    name: 'run_program',
    label: 'Program',
    doing: 'Running the program…',
    changes: touchesFiles,
    description: `Runs a program you write in a computer of its own that has no network, and saves the files it makes to the user's FilesystemOne. It has Python 3 with python-docx, python-pptx, openpyxl, pandas, markitdown, pypdf, pdfplumber, pdf2image, pytesseract, reportlab, imageio and Pillow; Node with docx, pptxgenjs, react, react-dom, react-icons and sharp; and soffice (LibreOffice), chromium, pdftoppm, qpdf, pandoc and tesseract. A skill's own files are there: ${Object.entries(SANDBOX_SKILLS).map(([id, folder]) => `${SKILLS.find((skill) => skill.id === id)?.name || id} in /root/skills/${folder}`).join(', ')}. The program starts in an empty folder holding the files named in files, each under its own file name. Every file it makes or changes in that folder can be saved to save_to, or beside the first file. The user is asked first only when it is given files to read; what it makes is offered to the user to save, without holding you up. To see what you built, have the program take screenshots (chromium --headless --screenshot, or Playwright) and name them in look: they come back to you as pictures. The computer is kept for this chat between calls for ten minutes, so files a run leaves in its folder are there for the next run (you are told when a run had to start on a fresh one); only files made or changed in a run are saved or returned. A program runs for up to five minutes, or up to thirty when you set minutes.`,
    parameters: {
        type: 'object',
        properties: {
            language: { type: 'string', enum: ['python', 'node', 'bash'], description: 'What the program is written in' },
            code: { type: 'string', description: 'The whole program, or its first part when unfinished is set' },
            unfinished: { type: 'boolean', description: 'True when change_program will add the rest of a long program, so it is kept and not run yet' },
            files: filesParameter,
            save_to: saveParameter,
            minutes: { type: 'integer', minimum: 1, maximum: 30, description: 'How long the program may run, in minutes. Five when left out.' },
            look: { type: 'array', items: { type: 'string' }, description: 'Pictures the program makes that you want to see, as paths in its folder, such as shots/front.png. They come back to you as images and are not saved to the user\'s files.' }
        },
        required: ['language', 'code']
    },
    run: async (input, { chat, userId, kept, offer } = {}) => {
        const language = languageOf(input);
        const code = String(input?.code ?? '');
        if (!language) return { content: 'Nothing was run. Say what the program is written in: python, node or bash.', failed: 'failed' };
        if (!code.trim() || code.startsWith(PROGRAM_AWAY)) return { content: 'Nothing was run. Give the whole program in code.', failed: 'failed' };
        if (code.length > MAX_PROGRAM_CHARS) return { content: TOO_LONG, failed: 'failed' };
        keepProgram(userId, chat, { language, code });
        if (input?.unfinished === true) return { content: keptSoFar(code) };
        return runProgram({ fn: 'run_program', language, code, input, context: { chat, userId, kept, offer } });
    }
});
const keptSoFar = (code) => `Kept, not run yet. The program has ${linesOf(code).length} lines so far. Go on with add in change_program, and leave unfinished out with the last part.`;
const languageOf = (input) => (['python', 'node', 'bash'].includes(input?.language) ? input.language : null);
const TOO_LONG = `Nothing was run. A program may be at most ${MAX_PROGRAM_CHARS.toLocaleString('en-GB')} characters.`;
const PROGRAM_AWAY = '[An earlier version of this program';
// The libraries a failed program was using: the ones its error passed through, or else the ones it asks for.
const librariesOf = (code, errors) => {
    const through = [...String(errors || '').matchAll(/(?:site-packages|node_modules)\/([A-Za-z][\w.-]*)/g)].map((match) => match[1].replace(/\.py$/, ''));
    const asked = [...String(code || '').matchAll(/^\s*(?:from|import)\s+([A-Za-z_]\w*)|require\(['"]([\w@/.-]+)['"]\)|from\s+['"]([\w@/.-]+)['"]/gm)].map((match) => match[1] || match[2] || match[3]);
    return [...new Set(through.length > 0 ? through : asked)].filter((name) => name.length > 3);
};
// A skill's own page about a library the program failed in, when the model has not read it in this reply.
const guideLine = (chat, code, errors, kept) => {
    const pages = skillsOf(chat).flatMap((skill) => (skill.files || []).filter((file) => /\.md$/i.test(file.path) && !kept?.has(`file:${skill.id}/${file.path}`)).map((file) => ({ skill, path: file.path })));
    const found = librariesOf(code, errors).flatMap((library) => pages.map((page) => {
        const named = page.path.toLowerCase().includes(library.toLowerCase());
        const mentions = (skillFileText(page.skill, page.path) || '').split(library).length - 1;
        return { ...page, library, score: (named ? 100 : 0) + mentions };
    })).filter((page) => page.score >= 5).sort((a, b) => b.score - a.score)[0];
    return found ? ` The skill ${found.skill.name} has a page on ${found.library} that you have not read in this reply: call open_skill_file with skill "${found.skill.id}" and file "${found.path}" before trying again.` : '';
};
// A Word, PowerPoint or Excel file a program made is checked at once with its skill's own script, on the same computer,
// when that skill is on: the skills say to run it after every build, and a small model seldom does. Excel's also
// works the formulas out, so the file that is saved holds their values. A Word or PowerPoint file is compared with an
// empty one from python-docx or python-pptx, whose own templates have a fault or two that no program made.
const OFFICE_CHECKS = [
    { ending: /\.(docx|docm|dotx)$/i, skill: 'anthropic-docx', script: 'scripts/office/validate.py', run: (file) => `python /root/skills/docx/scripts/office/validate.py ${file} --original /tmp/blank.docx` },
    { ending: /\.(pptx|pptm|potx)$/i, skill: 'anthropic-pptx', script: 'scripts/office/validate.py', run: (file) => `python /root/skills/pptx/scripts/office/validate.py ${file} --original /tmp/blank.pptx` },
    { ending: /\.(xlsx|xlsm|xltx)$/i, skill: 'anthropic-xlsx', script: 'scripts/recalc.py', run: (file) => `python /root/skills/xlsx/scripts/recalc.py ${file} 60` }
];
const checkOffice = async (chat, userId, made) => {
    if (!chat) return null;
    const on = new Set(skillsOf(chat).map((skill) => skill.id));
    const found = made.map((file) => ({ file, check: OFFICE_CHECKS.find((one) => one.ending.test(file.path) && on.has(one.skill)) })).filter((one) => one.check).slice(0, 3);
    if (found.length === 0) return null;
    const quoted = (text) => `'${String(text).replace(/'/g, '\'\\\'\'')}'`;
    const blanks = `python -c "import docx; docx.Document().save('/tmp/blank.docx')" 2>/dev/null; python -c "import pptx; pptx.Presentation().save('/tmp/blank.pptx')" 2>/dev/null\n`;
    const code = blanks + found.map(({ file, check }, at) => `out=$(${check.run(quoted(file.path))} 2>&1); echo "=== ${at} $?"; echo "$out" | tail -c 2500`).join('\n');
    let answer;
    try {
        answer = await runInSandbox({ language: 'bash', code, seconds: 240, keep: `${userId}:${chat.id}` });
    } catch {
        return null;
    }
    if (answer.fresh || answer.timedOut) return null;
    const parts = String(answer.stdout || '').split(/^=== (\d+) (\d+)$/m);
    const lines = [];
    let failed = false;
    for (let at = 1; at < parts.length; at += 3) {
        const one = found[Number(parts[at])];
        if (!one) continue;
        const said = (parts[at + 2] || '').trim();
        const wrong = parts[at + 1] !== '0' || /"status":\s*"errors_found"/.test(said);
        failed = failed || wrong;
        lines.push(`${one.file.path}, checked with ${SKILL_BY_ID.get(one.check.skill)?.name || one.check.skill}'s ${one.check.script}:${wrong ? ' it has faults to fix.' : ''}\n${said || 'It printed nothing.'}`);
        // A check that changed the file (Excel's values) is what gets saved.
        const changed = (answer.files || []).find((file) => file.path === one.file.path);
        if (changed) one.file.buffer = changed.buffer;
    }
    return lines.length > 0 ? { text: lines.join('\n\n'), failed } : null;
};
const runProgram = async ({ fn, language, code, input, context }) => {
    const { chat, userId, kept } = context;
    const minutes = Number.isFinite(Number(input?.minutes)) ? Math.min(Math.max(Math.round(Number(input.minutes)), 1), MAX_PROGRAM_SECONDS / 60) : 5;
    const paths = (Array.isArray(input?.files) ? input.files.map(String) : []).slice(0, 10);
    const folder = saveFolder(input, paths);
    const files = personFiles();
    let given;
    try {
        given = await readPersonFiles(files, paths);
    } catch {
        return { content: `Nothing was run. A file could not be read from the user's FilesystemOne: ${paths.join(', ')}. Check the path with them.`, failed: 'failed' };
    }
    let answer;
    try {
        answer = await runInSandbox({ language, code, files: given, seconds: minutes * 60, keep: chat ? `${userId}:${chat.id}` : null });
    } catch (error) {
        return { content: `Nothing was run. ${error.message}`, failed: 'failed' };
    }
    // Pictures named in look come back to the model to see; the rest is saved as usual.
    const look = (Array.isArray(input?.look) ? input.look.map((one) => String(one).trim().replace(/^\.?\//, '')) : []).filter(Boolean);
    const shots = (answer.files || []).filter((file) => look.includes(file.path) && LOOK_TYPES.test(file.path) && file.buffer.length <= MAX_LOOK_BYTES).slice(0, MAX_LOOKS);
    const toSave = (answer.files || []).filter((file) => !look.includes(file.path));
    const checked = !answer.timedOut && answer.exitCode === 0 ? await checkOffice(chat, userId, toSave) : null;
    const report = reportRun(`The ${language} program`, answer, await (paths.length > 0 ? savePersonFiles(files, folder, toSave) : saveOrOffer({ fn, folder, made: toSave, context })));
    if (checked) {
        report.content += `\n\n${checked.text}`;
        if (checked.failed) report.failed = 'failed';
    }
    if (answer.fresh) report.content = `This run started on a fresh computer: the files earlier runs left are gone.\n\n${report.content}`;
    if (report.failed && chat) report.content += `\n\nThe program is kept. To mend it, send only what changes with change_program.${guideLine(chat, code, answer.stderr, kept)}`;
    if (look.length === 0) return report;
    const missing = look.filter((one) => !shots.some((file) => file.path === one));
    const seen = [shots.length > 0 && `The pictures you asked to see are attached: ${shots.map((file) => file.path).join(', ')}.`, missing.length > 0 && `Not attached (not made, not a PNG, JPEG, WebP or GIF picture, over ${MAX_LOOK_BYTES / 1024 / 1024} MB, or past ${MAX_LOOKS} pictures): ${missing.join(', ')}.`].filter(Boolean).join(' ');
    return { ...report, content: `${report.content}\n\n${seen}`, ...(shots.length > 0 ? { images: shots.map((file) => file.buffer.toString('base64')) } : {}) };
};
// The last program of each chat, kept in memory, so a model mends or continues it without writing it all again. One
// that ran out of room in the middle of a program goes on from what is kept here.
const MAX_KEPT_PROGRAMS = 300;
const chatPrograms = new Map();
const programKey = (userId, chat) => `${userId}:${chat?.id}`;
const keepProgram = (userId, chat, program) => {
    if (!chat) return;
    chatPrograms.delete(programKey(userId, chat));
    chatPrograms.set(programKey(userId, chat), program);
    if (chatPrograms.size > MAX_KEPT_PROGRAMS) chatPrograms.delete(chatPrograms.keys().next().value);
};
const linesOf = (code) => code.replace(/\n$/, '').split('\n');
const SHOWN_LINES = 120;
const shownLines = (code, wanted) => {
    const lines = linesOf(code);
    const [first, last = first] = String(wanted).match(/\d+/g)?.map(Number) || [1, SHOWN_LINES];
    const from = Math.min(Math.max(first, 1), lines.length);
    const to = Math.min(Math.max(last, from), from + SHOWN_LINES - 1, lines.length);
    return `Lines ${from} to ${to} of ${lines.length} (line: text):\n${lines.slice(from - 1, to).map((line, at) => `${String(from + at).padStart(4)}: ${line}`).join('\n')}`;
};
// Where a Python script's blocks stop lining up, found without Python: a block opener with nothing indented under it, a
// line indented with no opener above, or a line outdented to no level it had. Lines inside open brackets are skipped.
export const indentFault = (code) => {
    const lines = String(code ?? '').replace(/\r\n/g, '\n').split('\n');
    const levels = [0];
    let depth = 0;
    let opener = null;
    let joined = false;
    for (const [at, raw] of lines.entries()) {
        const text = raw.replace(/("""|''')[\s\S]*?\1|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""').replace(/#.*$/, '');
        const starts = depth === 0 && !joined && text.trim() !== '';
        if (starts) {
            const indent = raw.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
            if (opener && indent <= levels.at(-1)) return { line: at + 1, why: `nothing is indented under line ${opener}, which ends with a colon` };
            if (opener) levels.push(indent);
            else if (indent > levels.at(-1)) return { line: at + 1, why: 'it is indented with no block above it' };
            while (indent < levels.at(-1)) levels.pop();
            if (indent !== levels.at(-1)) return { line: at + 1, why: 'its indent matches no block above it' };
            opener = null;
        }
        for (const char of text) depth += '([{'.includes(char) ? 1 : ')]}'.includes(char) ? -1 : 0;
        depth = Math.max(depth, 0);
        joined = /\\\s*$/.test(text);
        if (depth === 0 && !joined && text.trim().endsWith(':') && (starts || opener === null)) opener = at + 1;
    }
    return opener ? { line: opener, why: 'the script ends before anything is indented under this line' } : null;
};
// What a script that failed is told besides the error, whatever skill it is for: the lines the error names and the lines
// that hold a name it complains of. A model's own script is put away to save room, and without this it asks for it back
// piece by piece.
const NAMED_FAULTS = /Identifier '([\w$]+)' has already been declared|\b([\w$]+) is not defined|\b([\w$.]+)(\(\.\.\.\))?(?:\.[\w$]+)? is not a (?:function|constructor)|NameError: name '([\w$]+)'|Cannot access '([\w$]+)' before initialization/g;
const whereIn = (code, said, skip = new Set()) => {
    const lines = String(code || '').split('\n');
    const text = String(said || '');
    if (lines.length < 3 || !text) return { out: [], absent: [], shown: new Set() };
    const shown = new Set();
    // A Python error names every file it passed through: only the lines of the model's own file are its lines.
    const own = text.replace(/File "([^"]+)", line \d+/g, (frame, file) => (/(^|\/)main\.py$|(^|\/)output\/[^/]+\.py$|^[\w.-]+\.py$/.test(file) ? frame : ''));
    for (const found of [...own.matchAll(/(?:\b[\w-]+\.(?:mjs|js|py):|\bline )(\d+)\b/g)].slice(0, 3)) {
        const at = Number(found[1]);
        if (at >= 1 && at <= lines.length) for (let line = Math.max(1, at - 2); line <= Math.min(lines.length, at + 2); line += 1) shown.add(line);
    }
    const absent = [];
    const names = new Set([...text.matchAll(NAMED_FAULTS)].map((found) => (found[1] || found[2] || (found[3] || '').split('.').filter(Boolean).pop() || found[5] || found[6] || '')).filter((name) => name.length > 1));
    for (const name of [...names].slice(0, 3)) {
        const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`);
        const held = lines.flatMap((line, at) => (word.test(line) ? [at + 1] : []));
        if (held.length === 0) absent.push(name);
        held.slice(0, 8).forEach((line) => shown.add(line));
    }
    for (const line of skip) shown.delete(line);
    return { out: numberedLines(lines, shown), absent, shown };
};
const numberedLines = (lines, shown) => {
    const out = [];
    let last = 0;
    for (const line of [...shown].sort((a, b) => a - b).slice(0, 26)) {
        if (last && line > last + 1) out.push('   …');
        out.push(`${String(line).padStart(4)}: ${clip(lines[line - 1], 170)}`);
        last = line;
    }
    return out;
};
export const scriptHelp = (code, said, skip) => {
    const { out, absent } = whereIn(code, said, skip);
    return `${out.length > 0 ? `\n\nWhere that is in what you sent (line: text):\n${out.join('\n')}` : ''}${absent.length > 0 ? `\n\n${absent.join(', ')} ${absent.length === 1 ? 'is' : 'are'} nowhere in what you sent.` : ''}`;
};
// The mend loop (the study's R4). A failed build or change of a figure, page or script comes back in one shape, so each
// round brings new information and one next action: FAILED (the first error only, with the attempt), WHERE (the lines
// it names, as they are now), NEXT (one action), then everything else after "Also:". Failed steps are counted per
// figure in a reply: after MEND_SAME failures with the same first error the change function is refused and the model
// writes the script again from its plan; at MEND_MOST the figure is not built again in that reply.
export const MEND_SAME = 5;
export const MEND_MOST = 8;
const MEND_BUILDS = { hairline: 'hairline_build', anatomy: 'anatomy_build', cad: 'cad_build', art: 'art_build', visual_explainer: 'visual_explainer_render' };
const MEND_CHANGES = { hairline: 'hairline_change', anatomy: 'anatomy_change', cad: 'cad_change', art: 'art_change', visual_explainer: 'visual_explainer_change' };
// The line of a log that says what went wrong: a Python or Node error, else a line a check marked as failing.
export const errorLine = (log) => {
    const lines = String(log || '').split('\n').map((line) => line.trim()).filter(Boolean);
    return clip(lines.filter((line) => /^[\w.]*(?:Error|Exception)\b.*:/.test(line)).at(-1) || lines.find((line) => /^(?:✗|FAIL\b|ERROR\b)/.test(line)) || '', 400);
};
const MEND_LINE = /^(?:The script is kept\. )?Mend (?:it|these) with \w+_change, sending only the lines that change\.\s*/;
const errorKey = (text) => String(text || '').toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 200);
const sentencesOf = (line) => line.split(/(?<=[.!?])\s+(?=[A-Z"(])/).filter(Boolean);
// The first error of what came back, and what else it said. A builder may give its faults itself (and its error output
// as `log`, which also says where); otherwise the first line is read: "Nothing was built. <why>. <what to do>." gives
// the why as the error and the rest as the next step.
export const firstFault = (outcome) => {
    const text = String(outcome?.content ?? '').trim();
    if (Array.isArray(outcome?.faults) && outcome.faults.length > 0) {
        const first = String(outcome.faults[0]).trim();
        const rest = text.replace(text.includes(`${first}\n`) ? `${first}\n` : first, '').replace(/^(?:Not shown yet\. .*:|Nothing was shown: .*\.)\n+/, '').replace(/\n{3,}/g, '\n\n').trim();
        return { error: first.split('\n')[0], body: first.split('\n').slice(1).join('\n'), next: outcome.next || '', rest };
    }
    const [head, ...others] = text.split('\n');
    const said = sentencesOf(head);
    const lead = /^(?:Nothing was [\w ,]+|Not shown yet)[.:]$/.test(said[0] || '') ? said.shift() : '';
    const doing = (line) => /^(?:Give|Call|Build|Say|Mend|End|Put|Write|Send|Plan|Copy|Use)\b/.test(line || '');
    const error = doing(said[0]) || said.length === 0 ? lead || head : said.shift();
    const told = doing(said[0]);
    return { error, body: told ? '' : said.join(' '), next: outcome?.next || (told ? said.join(' ') : ''), rest: others.join('\n').trim() };
};
// The lines a change made, as they are now: what differs between the script before and after it.
const changedLines = (before, after) => {
    const old = String(before || '').split('\n');
    const now = String(after || '').split('\n');
    let start = 0;
    while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
    let end = 0;
    while (end < old.length - start && end < now.length - start && old[old.length - 1 - end] === now[now.length - 1 - end]) end += 1;
    const shown = new Set();
    for (let line = start + 1; line <= now.length - end && shown.size < 15; line += 1) shown.add(line);
    return numberedLines(now, shown);
};
// One mend record per figure kind in a reply.
const mendOf = (mends, kind) => {
    if (!mends.has(kind)) mends.set(kind, { attempts: 0, errors: new Map(), last: '', lastError: '', stuck: false, stopped: false });
    return mends.get(kind);
};
const buildFor = (kind, held) => (kind === 'cad' && held?.mode === 'mechanism' ? 'mech_run' : MEND_BUILDS[kind]);
const planText = (plan) => (plan?.parts?.length > 0 ? plan.parts.map((line) => `- ${line}`).join('\n') : '');
// A call refused before it runs: the figure has failed too often in this reply, or keeps failing the same way.
export const mendRefusal = (fn, mend, { build, plan } = {}) => {
    if (!mend) return null;
    if (mend.stopped) return { content: `FAILED: not run. Building this has failed ${mend.attempts} times in this reply, the most it is tried.\nWHERE: the last error was: ${mend.lastError}\nNEXT: Stop building it. Tell the user plainly what failed and that it is not built.`, failed: 'failed' };
    if (mend.stuck && /_change$/.test(fn)) {
        const parts = planText(plan);
        return { content: `FAILED: not run. Your changes have not fixed this error in ${mend.errors.get(mend.last)} tries: ${mend.lastError}\nWHERE: the whole script, which mending is not fixing.\nNEXT: Call ${build} again with the whole script written fresh from your plan, every part of it. Do not mend it with ${fn}.${parts ? `\n\nYour plan's parts:\n${parts}` : ''}`, failed: 'failed' };
    }
    return null;
};
// Counts a step of a figure that ran, and gives a failed one its shape.
export const mendStep = (fn, outcome, mend, { kind, before, after, build, plan }) => {
    if (outcome.failed !== 'failed') {
        if (!outcome.failed) Object.assign(mend, { attempts: 0, errors: new Map(), last: '', lastError: '', stuck: false });
        return outcome.content;
    }
    const { error, body, next, rest } = firstFault(outcome);
    const key = errorKey(error);
    const change = MEND_CHANGES[kind];
    const isChange = /_change$/.test(fn);
    const again = isChange && mend.last === key;
    mend.attempts += 1;
    mend.errors.set(key, (mend.errors.get(key) || 0) + 1);
    mend.last = key;
    mend.lastError = error;
    const same = mend.errors.get(key);
    if (isChange && same >= MEND_SAME) mend.stuck = true;
    if (!isChange) mend.stuck = false;
    if (mend.attempts >= MEND_MOST) mend.stopped = true;
    const code = after || before;
    const where = whereIn(code, `${error}\n${body}\n${outcome.log || ''}`);
    const whereAll = where.out.length > 0 || where.absent.length > 0 ? where : whereIn(code, rest);
    const parts = [];
    if (whereAll.out.length > 0) parts.push(`the lines it names, as they are now:\n${whereAll.out.join('\n')}`);
    if (whereAll.absent.length > 0) parts.push(`${whereAll.absent.join(', ')} ${whereAll.absent.length === 1 ? 'is' : 'are'} nowhere in what you sent.`);
    if (again) {
        const moved = changedLines(before, after);
        parts.unshift(`your change did not fix it: the same error came back. ${moved.length > 0 ? `The lines you changed now read:\n${moved.join('\n')}` : 'Nothing in the script changed.'}`);
    }
    const action = mend.stopped ? `Stop building it. Tell the user plainly what failed (${clip(error, 200)}) and that it is not built.`
        : mend.stuck ? `Call ${build} again with the whole script written fresh from your plan, every part of it. Do not mend it with ${change}: it has failed this way ${same} times.`
            : next || (!code ? `Call ${build} again with the whole script.` : whereAll.out.length > 0 ? `Mend it with ${change}: change only the lines named above, giving their numbers in lines.` : `Mend it with ${change}: send only the lines that change, giving their numbers in lines.`);
    const plain = planText(plan);
    const also = [body, rest.replace(MEND_LINE, '').split('\n').filter((line) => !MEND_LINE.test(line)).join('\n').trim()].filter(Boolean).join('\n');
    const extra = also ? scriptHelp(code, also, whereAll.shown) : '';
    return [
        `FAILED (attempt ${mend.attempts} of ${MEND_MOST}): ${error}`,
        `WHERE: ${parts.length > 0 ? parts.join('\n') : 'the error names no line.'}`,
        `NEXT: ${action}`,
        ...(mend.stuck && plain ? [`\nYour plan's parts:\n${plain}`] : []),
        ...(also || extra ? [`\nAlso:\n${also}${extra}`] : [])
    ].join('\n');
};
// The lines nearest a find text that was not found, so the right text can be copied without asking for it.
const nearLines = (code, find) => {
    const lines = code.split('\n');
    const wanted = find.split('\n').map((line) => line.trim()).filter(Boolean);
    if (wanted.length === 0 || lines.length < 2) return '';
    const words = (line) => new Set(line.match(/[\w$]+/g) || []);
    const mine = words(wanted[0]);
    let at = lines.findIndex((line) => line.trim() === wanted[0]);
    if (at < 0 && mine.size > 0) {
        const scored = lines.map((line, index) => ({ index, share: [...words(line)].filter((word) => mine.has(word)).length / Math.max(mine.size, words(line).size) })).sort((a, b) => b.share - a.share)[0];
        at = scored.share >= 0.5 ? scored.index : -1;
    }
    if (at < 0) return ' Nothing like its first line is there.';
    const from = Math.max(0, at - 1);
    const to = Math.min(lines.length, at + Math.min(wanted.length, 6) + 1);
    return `\nThe nearest lines are ${from + 1} to ${to}:\n${lines.slice(from, to).map((line) => clip(line, 200)).join('\n')}`;
};
// A change may name lines instead of quoting them ("40-55", as show numbers them, from 1): small models seldom copy text
// exactly. Line changes refer to the text as it was before the call and are made from the bottom up, so they do not
// move each other; changes by find text come after them.
// Replacement text written on one line with \n marks where its lines break, as small models write it.
const unescaped = (text) => {
    const given = String(text ?? '');
    return !given.includes('\n') && (given.match(/\\n/g) || []).length >= 2 && /\\n(?:[ \t]{2,}|(?=[A-Za-z_#@}\])]))/.test(given) ? given.replace(/(?:\\r)?\\n/g, '\n').replace(/\\t/g, '\t') : given;
};
const lineSpan = (text) => {
    const match = String(text ?? '').match(/^\s*(\d+)\s*(?:(?:-|–|to)\s*(\d+))?\s*$/);
    return match ? [Number(match[1]), Number(match[2] || match[1])] : null;
};
export const applyChanges = (given, change) => {
    let code = given;
    const all = (Array.isArray(change) ? change : change ? [change] : []).filter((one) => one && typeof one === 'object');
    const byLines = all.map((one, at) => ({ one, at, span: one.lines !== undefined && one.lines !== null && String(one.lines).trim() ? lineSpan(one.lines) : null, named: one.lines !== undefined && one.lines !== null && String(one.lines).trim() !== '' }));
    const rows = code.split('\n');
    for (const { at, span, named } of byLines.filter((edit) => edit.named)) {
        if (!span || span[0] < 1 || span[1] < span[0] || span[1] > rows.length) return { problem: `The lines of change ${at + 1} (${String(byLines[at].one.lines).slice(0, 40)}) are not lines of it: it has lines 1 to ${rows.length}. Give the first and last line of the part to replace, joined by a dash.` };
    }
    const spans = byLines.filter((edit) => edit.span).sort((a, b) => b.span[0] - a.span[0]);
    for (const [index, edit] of spans.entries()) {
        if (index > 0 && edit.span[1] >= spans[index - 1].span[0]) return { problem: `Changes ${edit.at + 1} and ${spans[index - 1].at + 1} name the same lines. Give each line once.` };
    }
    for (const { one, span } of spans) rows.splice(span[0] - 1, span[1] - span[0] + 1, ...unescaped(one.replace).split('\n'));
    if (spans.length > 0) code = rows.join('\n');
    const edits = byLines.filter((edit) => !edit.named).map((edit) => edit.one);
    for (const [at, one] of edits.entries()) {
        const find = String(one.find ?? '');
        if (!find) return { problem: `Change ${at + 1} has neither lines nor find text, so nothing was changed. Give the lines it replaces (the script has lines 1 to ${code.split('\n').length}), or text copied exactly from it.` };
        const times = code.split(find).length - 1;
        if (one.all === true && times > 0) {
            code = code.split(find).join(unescaped(one.replace));
            continue;
        }
        if (times !== 1) return { problem: times === 0 ? `The find text of change ${at + 1} is not in it. Give the lines it replaces instead (the script has lines 1 to ${code.split('\n').length}), or copy the text exactly.${nearLines(code, find)}` : `The find text of change ${at + 1} occurs ${times} times. Give more of the lines around it, so it occurs once, or give lines instead of find.` };
        code = code.replace(find, () => unescaped(one.replace));
    }
    return { code };
};
const changeFunction = () => ({
    name: 'change_program',
    label: 'Program',
    doing: 'Changing the program…',
    changes: touchesFiles,
    description: 'Changes the last program of this chat and runs it again, in the same computer as run_program. Use it to mend or improve a program instead of sending the whole of it again, and to write a long program in parts: each call sends only what is new. change replaces pieces of it, add puts text after its last line, show returns lines of it, and save keeps files an earlier run made, both without running it.',
    parameters: {
        type: 'object',
        properties: {
            change: CHANGES,
            add: { type: 'string', description: 'Text put after the last line of the program' },
            unfinished: { type: 'boolean', description: 'True when more is still to come, so the program is kept and not run yet' },
            show: { type: 'string', description: 'Lines to read, such as 150-190. Nothing is run.' },
            save: { type: 'array', items: { type: 'string' }, description: 'Files an earlier run made, to save in save_to. Nothing is run.' },
            language: { type: 'string', enum: ['python', 'node', 'bash'], description: 'Only when the program was cut off before it said' },
            files: filesParameter,
            save_to: saveParameter,
            minutes: { type: 'integer', minimum: 1, maximum: 30, description: 'How long the program may run, in minutes. Five when left out.' },
            look: { type: 'array', items: { type: 'string' }, description: 'Pictures the program makes that you want to see, as in run_program' }
        }
    },
    run: async (input, { chat, userId, kept, offer } = {}) => {
        const wanted = (Array.isArray(input?.save) ? input.save : []).map((one) => String(one).trim().replace(/^(\.\/|\/root\/work\/)/, '')).filter((one) => one && !one.startsWith('/') && !one.split('/').includes('..')).slice(0, 40);
        if (wanted.length > 0) {
            const folder = String(input?.save_to ?? '').trim();
            if (!folder) return { content: 'Nothing was saved. Say which folder of the user\'s FilesystemOne in save_to.', failed: 'failed' };
            const taken = await takeFromSandbox(programKey(userId, chat), wanted);
            if (!taken) return { content: 'Nothing was saved: the computer those files were on is gone. Run the program again with save_to.', failed: 'failed' };
            const saved = await saveOrOffer({ fn: 'change_program', folder: inHome(folder), made: taken.files, context: { chat, userId, offer } });
            const lost = taken.missing.length > 0 ? `Not there: ${taken.missing.join(', ')}.` : '';
            return { content: [saved, lost].filter(Boolean).join(' '), ...(taken.files.length === 0 ? { failed: 'failed' } : {}) };
        }
        const program = chatPrograms.get(programKey(userId, chat));
        if (!program) return { content: 'There is no program in this chat to change. Write one with run_program.', failed: 'failed' };
        let { code } = program;
        if (String(input?.show ?? '').trim()) return { content: shownLines(code, input.show) };
        const edited = applyChanges(code, input?.change);
        if (edited.problem) return { content: `Nothing was changed or run. ${edited.problem}`, failed: 'failed' };
        code = edited.code;
        const add = String(input?.add ?? '');
        if (add.trim()) code = `${code}${!code || code.endsWith('\n') ? '' : '\n'}${add}`;
        if (code.length > MAX_PROGRAM_CHARS) return { content: TOO_LONG, failed: 'failed' };
        const language = languageOf(input) || program.language;
        keepProgram(userId, chat, { language, code });
        if (input?.unfinished === true) return { content: keptSoFar(code) };
        if (!language) return { content: 'The change is kept, and nothing was run. Say what the program is written in: call change_program with language.', failed: 'failed' };
        if (!code.trim()) return { content: 'Nothing was run: the program is empty.', failed: 'failed' };
        return runProgram({ fn: 'change_program', language, code, input, context: { chat, userId, kept, offer } });
    }
});
// The text of one input of a call that was cut off before its end, as far as it got.
export const cutInput = (text, name) => {
    const found = String(text ?? '').match(new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\[\\s\\S])*)`));
    if (!found) return null;
    const whole = found[1].replace(/(^|[^\\])((?:\\\\)*)\\u[0-9a-fA-F]{0,3}$/, '$1$2').replace(/[\u0000-\u001f]/g, (char) => JSON.stringify(char).slice(1, -1));
    try {
        return JSON.parse(`"${whole}"`);
    } catch {
        return null;
    }
};
const PROGRAM_CALLS = new Set(['run_program', 'change_program']);
const FIGURE_KINDS = { hairline_build: 'hairline', hairline_change: 'hairline', anatomy_build: 'anatomy', anatomy_change: 'anatomy', cad_build: 'cad', mech_run: 'cad', cad_change: 'cad', art_build: 'art', art_change: 'art', visual_explainer_render: 'visual_explainer', visual_explainer_change: 'visual_explainer' };
const FIGURE_CALLS = new Set(Object.keys(FIGURE_KINDS));
// The functions that are sent a whole figure, page or script, with what else is kept of it.
const FIGURE_BUILDS = {
    hairline_build: { field: 'code' }, anatomy_build: { field: 'code' }, visual_explainer_render: { field: 'page', extra: (text) => ({ title: cutInput(text, 'title') || undefined }) },
    art_build: { field: 'code', extra: (text) => ({ title: cutInput(text, 'title') || 'Algorithmic art', subtitle: cutInput(text, 'subtitle') || '', controls: [] }) },
    cad_build: { field: 'code', extra: (text) => ({ name: cadName(cutInput(text, 'name'), 'model'), mode: 'model', folder: inHome('CadSmith') }) },
    mech_run: { field: 'code', extra: (text) => ({ name: cadName(cutInput(text, 'name'), 'mechanism'), mode: 'mechanism', folder: inHome('CadSmith') }) }
};
// The text of the last figure or script of a kind kept for a chat.
const keptFigure = (userId, chat, kind) => {
    const held = chatFigures.get(programKey(userId, chat))?.[kind];
    return typeof held === 'string' ? held : held?.code ?? '';
};
// A call cut off before its end was not run. What there is of a program is kept, up to its last whole line, and the
// model is told where to go on; any other call has to be written again, shorter.
const keepCut = (cut, { chat, userId, ranOut }) => {
    const what = `Your call to ${clip(cut.name, 60)} was ${ranOut ? 'cut off because you ran out of room' : 'not complete, so it could not be read'}, and it was not run.`;
    const part = !ranOut ? null : cut.name === 'run_program' ? cutInput(cut.text, 'code') : cut.name === 'change_program' ? cutInput(cut.text, 'add') : null;
    const whole = part?.includes('\n') ? part.slice(0, part.lastIndexOf('\n') + 1) : '';
    if (whole.trim() && !whole.startsWith(PROGRAM_AWAY)) {
        const before = cut.name === 'change_program' ? chatPrograms.get(programKey(userId, chat)) : null;
        // Changes sent with a cut-off add were not made, so nothing of that call is kept.
        if (cut.name === 'run_program' || (before && !/"change"\s*:/.test(cut.text))) {
            const code = before ? `${before.code}${before.code.endsWith('\n') ? '' : '\n'}${whole}` : whole;
            const language = before?.language || languageOf({ language: cutInput(cut.text, 'language') });
            keepProgram(userId, chat, { language, code });
            const lines = linesOf(code);
            return {
                kept: lines.length,
                note: `${what} The program is kept as far as you got: ${lines.length} lines, ending with\n\n${lines.slice(-6).join('\n')}\n\nDo not write it again. Go on with change_program: put only the lines after these in add${language ? '' : ', and say its language'}. Send at most about 60 lines in one call, with unfinished set to true while more is to come.`
            };
        }
    }
    // A figure, page or script cut off is kept as far as its last whole line, like a program.
    const build = FIGURE_BUILDS[cut.name];
    const kind = FIGURE_KINDS[cut.name];
    const written = !ranOut ? null : build ? cutInput(cut.text, build.field) : kind && /_change$/.test(cut.name) && !/"change"\s*:/.test(cut.text) ? cutInput(cut.text, 'add') : null;
    const wholeLines = written?.includes('\n') ? written.slice(0, written.lastIndexOf('\n') + 1) : '';
    if (wholeLines.trim() && !wholeLines.startsWith(PROGRAM_AWAY)) {
        const earlier = build ? null : chatFigures.get(programKey(userId, chat))?.[kind];
        if (build || earlier) {
            const before = typeof earlier === 'string' ? earlier : earlier?.code;
            const code = before ? `${before.replace(/\s+$/, '')}\n${wholeLines}` : wholeLines;
            const extra = build?.extra ? build.extra(cut.text) : earlier && typeof earlier !== 'string' ? earlier : null;
            keepFigure(userId, chat, extra ? { ...extra, code } : code, kind);
            const lines = linesOf(code);
            return { kept: lines.length, note: `${what} It is kept as far as you got: ${lines.length} lines, ending with\n\n${lines.slice(-6).join('\n')}\n\nDo not write it again. Go on with ${kind}_change: put what comes next in add, with unfinished set until the last part.` };
        }
    }
    const advice = cut.name === 'run_program' ? 'Write the program in parts: the first part with run_program, then change_program with add.' : cut.name === 'change_program' ? 'Send less in one call.' : 'Call it again with less in it, or leave out what it can do without.';
    return { kept: 0, note: `${what} ${advice}` };
};
// Functions in words: how a model whose template has no place for functions is told of them, calls them, and is given
// back what they returned. What a call sends is written between marks as it is, because a small model seldom writes a
// long program as valid JSON.
const learnedWordy = new Set();
export const forgetWordy = () => learnedWordy.clear();
const functionWords = (tools) => ['FUNCTIONS', 'You can call the functions listed below. To call one, write it exactly like this and then stop; what it returns is given to you in the next message:',
    '<call name="open_skill">\n<arg name="skill">Anatomy</arg>\n</call>',
    'What is between the arg marks is taken as it is: write code and text there without quoting or escaping. A list of changes is written as <arg name="change"><change><find>old text</find><replace>new text</replace></change></arg>, or by line numbers as <change><lines>FIRST-LAST</lines><replace>new text</replace></change>; any other list or object as JSON. Never write what a function returns yourself. Do not describe a call: make it.',
    ...tools.map(({ function: one }) => {
        const given = one.parameters?.properties || {};
        const needed = new Set(one.parameters?.required || []);
        return `- ${one.name}(${Object.entries(given).map(([name, part]) => `${name}${needed.has(name) ? '' : '?'}${part.enum ? `: ${clip(part.enum.join(' | '), 400)}` : part.type && part.type !== 'string' ? `: ${part.type}` : ''}${part.description ? ` (${clip(part.description, 140)})` : ''}`).join(', ')}): ${one.description}`;
    })].join('\n');
const callWords = (call) => {
    const given = toolArguments(call.function?.arguments) || {};
    const value = (name, one) => (name === 'change' && Array.isArray(one) ? one.map((part) => `<change>${part?.lines ? `<lines>${part.lines}</lines>` : `<find>${part?.find ?? ''}</find>`}<replace>${part?.replace ?? ''}</replace></change>`).join('\n') : typeof one === 'string' ? one : JSON.stringify(one));
    return `<call name="${call.function?.name}">\n${Object.entries(given).map(([name, one]) => `<arg name="${name}">${value(name, one)}</arg>`).join('\n')}\n</call>`;
};
// Where a reply in words has to stop: after its first whole call, or where the model begins to write a result itself.
// Nothing else would stop it, and a model left to go on makes up what came back, or copies out the page it was given.
export const wordCallEnd = (text, tools) => {
    const source = String(text ?? '');
    const whole = source.match(/<call\s+name=["']?([\w.-]+)["']?\s*>[\s\S]*?<\/call>/i);
    const names = (tools || []).map((tool) => tool.function.name.replace(/[^\w]/g, '\\$&')).join('|');
    const guessed = names ? source.match(new RegExp(`(?:^|\\n)\\s*(?:\\[Result of |Result of )?(?:${names})(?: returned:|\\])`)) : null;
    const ends = [whole && whole.index + whole[0].length, guessed && guessed.index].filter((one) => Number.isInteger(one));
    return ends.length > 0 ? Math.min(...ends) : -1;
};
// A result reaches such a model as a message like the person's own, so it says what it is, and the last one ends with
// what was asked: a model given a page of instructions last explains the page instead of doing the work.
const GUIDE_CALLS = new Set(['open_skill', 'open_skill_file', 'open_component']);
export const wordShape = (messages, tools, asked = '') => {
    const out = [];
    for (const message of messages) {
        if (message.role === 'assistant' && message.tool_calls?.length > 0) out.push({ role: 'assistant', content: [message.content, ...message.tool_calls.map(callWords)].filter(Boolean).join('\n') });
        else if (message.role === 'tool') {
            const text = `[Result of ${message.tool_name || 'the function'}${GUIDE_CALLS.has(message.tool_name) ? ': instructions for you to work by. The user did not write them, does not see them and does not want them explained' : ''}]\n${message.content}\n[End of the result. Go on with the request: do not write the result out again. If you had begun your answer, go on from where you stopped, without writing again what you already wrote.]`;
            const last = out.at(-1);
            if (last?.returned) last.content += `\n\n${text}`;
            else out.push({ role: 'user', content: text, returned: true });
            if (message.images?.length > 0) out.at(-1).images = [...(out.at(-1).images || []), ...message.images];
        } else out.push({ ...message });
    }
    if (asked && out.at(-1)?.returned) out.at(-1).content += `\n\nThe user's request, which you are still working on:\n${clip(asked, 2000)}${mendsGiven.get(messages.at(-1)) ? `\n\nYour plan's parts, which the script must build:\n${mendsGiven.get(messages.at(-1))}` : ''}\n\nDo the next step of it now: call the function that does it, or answer.`;
    if (out[0]?.role === 'system') out[0].content = `${out[0].content}\n\n${functionWords(tools)}`;
    else out.unshift({ role: 'system', content: functionWords(tools) });
    return out.map(({ returned, ...message }) => message);
};
// The same for a model that calls functions itself: given a skill page last, a weaker one copies the page out as its
// reply. The request goes after the page in what is sent, never in what is kept.
// The result messages that hold a page that was given (not a failed call), so the reminder never follows an error.
export const pagesGiven = new WeakSet();
// The result messages of a failed build or change, each with its plan's parts (empty when there is no plan): a model
// mending a script loses sight of what it was making, so the request and the plan follow the failure.
export const mendsGiven = new WeakMap();
const mendTail = (results) => {
    const mended = results.filter((message) => mendsGiven.has(message));
    if (mended.length === 0) return null;
    const parts = mendsGiven.get(mended.at(-1));
    return parts ? `\n\nYour plan's parts, which the script must build:\n${parts}` : '';
};
export const guideReminder = (messages, asked) => {
    let first = messages.length;
    while (first > 0 && messages[first - 1].role === 'tool') first -= 1;
    const results = messages.slice(first);
    const paged = results.some((message) => pagesGiven.has(message));
    const mended = mendTail(results);
    if (!asked || (!paged && mended === null)) return messages;
    const last = messages.at(-1);
    const note = paged ? '\n\n[The instructions above are for you to work by. The user did not write them, does not see them and does not want them written out or explained.]' : '';
    const next = mended !== null && !paged ? 'Do the NEXT step above now.' : 'Do the next step of it now: call the function that does it, or answer.';
    return [...messages.slice(0, -1), { ...last, content: `${last.content}${note}\n${note ? '' : '\n'}The user's request, which you are still working on:\n${clip(asked, 2000)}${mended || ''}\n\n${next}` }];
};
// The calls a reply ends with, what was said before them, and a call cut off before its end. What a model writes after
// a call is its own guess at what came back, and goes.
export const readWordCalls = (text, tools, ranOut = false) => {
    const source = String(text ?? '');
    const first = source.search(/<call\s+name=/i);
    if (first < 0) return { calls: [], text: source, cut: null };
    const calls = [];
    let cut = null;
    let end = first;
    // Also the short form some models write instead (round 4: mistral-nemo), its inputs as attributes:
    // <call name="date_time" days="100"/>.
    for (const found of source.slice(first).matchAll(/<call\s+name=["']?([\w.-]+)["']?((?:\s+[\w.-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'/>]+))*)\s*(?:(\/>)|>([\s\S]*?)(<\/call>|$))/gi)) {
        const start = first + found.index;
        if (calls.length > 0 && source.slice(end, start).replace(/```\w*/g, '').trim()) break;
        const name = found[1];
        const given = tools.find((tool) => tool.function.name === name)?.function.parameters?.properties || {};
        const args = {};
        let open = null;
        for (const [, key, quoted, single, bare] of found[2].matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+))/g)) {
            const value = quoted ?? single ?? bare;
            args[key] = given[key]?.type === 'number' || given[key]?.type === 'integer' ? Number(value) : given[key]?.type === 'boolean' ? value === 'true' : value;
        }
        found[3] = found[3] ? '/>' : found[5];
        for (const [, key, inner, close] of (found[4] || '').matchAll(/<arg\s+name=["']?([\w.-]+)["']?\s*>([\s\S]*?)(<\/arg>|$)/gi)) {
            let value = inner.replace(/^\r?\n/, '').replace(/\s+$/, '');
            const fenced = value.match(/^```[\w-]*\n([\s\S]*?)\n?```$/);
            if (fenced) value = fenced[1];
            if (!close) open = { key, value };
            if (/<(find|lines)>/i.test(value) && key === 'change') args[key] = [...value.matchAll(/<(find|lines)>([\s\S]*?)<\/\1>\s*<replace>([\s\S]*?)<\/replace>/gi)].map(([, kind, found, replace]) => ({ [kind.toLowerCase()]: kind.toLowerCase() === 'lines' ? found.trim() : found.replace(/^\r?\n|\r?\n$/g, ''), replace: replace.replace(/^\r?\n|\r?\n$/g, '') }));
            else if (given[key]?.type && given[key].type !== 'string') {
                try {
                    args[key] = JSON.parse(value);
                } catch {
                    args[key] = given[key].type === 'array' ? value.split(/\r?\n|,\s*/).map((one) => one.trim()).filter(Boolean) : value;
                }
            } else args[key] = value;
        }
        if (!found[3] && ranOut) {
            cut = { name, text: open ? `{${JSON.stringify(open.key)}:${JSON.stringify(open.value).slice(0, -1)}` : '{' };
            break;
        }
        calls.push({ function: { name, arguments: args } });
        end = start + found[0].length;
    }
    return { calls, cut, text: source.slice(0, first).replace(/(?:\s|```\w*)+$/, '') };
};
const asChatTool = (entry, shown) => ({
    fn: entry.name,
    label: entry.label,
    doing: entry.doing,
    changes: typeof entry.changes === 'function' ? entry.changes : Boolean(entry.changes),
    shown,
    definition: { type: 'function', function: { name: entry.name, description: entry.description, parameters: entry.parameters } },
    run: async (input, context) => entry.run(input, context)
});
// The skills each function belongs to, for a model that is offered a skill's functions only once it has opened it.
// A skill with functions of its own is given those; run_program goes with the skills that have none.
const skillOwners = (chat, withFiles) => {
    const owners = new Map();
    const add = (fn, id) => owners.set(fn, [...(owners.get(fn) || []), id]);
    for (const skill of skillsOf(chat)) {
        const own = (SKILL_FUNCTIONS[skill.id] || []).filter((entry) => !entry.ready || entry.ready());
        own.forEach((entry) => add(entry.name, skill.id));
        if (own.length === 0 && (SANDBOX_SKILLS[skill.id] || (skill.needs || []).includes('commands'))) [...PROGRAM_CALLS].forEach((fn) => add(fn, skill.id));
    }
    withFiles.forEach((skill) => add('open_skill_file', skill.id));
    // With no such skill on, programs are not offered: they still run if one is called.
    for (const fn of PROGRAM_CALLS) if (!owners.has(fn)) owners.set(fn, []);
    return owners;
};
// The functions that start a skill's work. Each needs its skill's page read first; changes, reads and lookups do not.
const FIRST_BUILDS = new Set(['hairline_build', 'anatomy_build', 'cad_build', 'mech_run', 'art_build', 'visual_explainer_render']);
// Build turns (study R7, R8): a skill that builds an object or a figure. Visual Explainer's page is left out, as it is a
// default skill for ordinary explanations.
const BUILD_FUNCTIONS = new Set([...FIRST_BUILDS].filter((fn) => fn !== 'visual_explainer_render'));
export const isBuildSkill = (skill) => (SKILL_FUNCTIONS[skill?.id] || []).some((entry) => BUILD_FUNCTIONS.has(entry.name));
// Once a build skill is opened in a chat, only these are offered with its own functions, for the rest of the chat, so
// the list changes once. Web search stays only for a request with search words.
const BUILD_KEEP = new Set(['look_up_object', 'open_skill_file', 'open_component', 'calculator', 'save_to_files']);
export const buildToolsOnly = (tools, opened, request) => {
    const own = new Set(opened.flatMap((skill) => (SKILL_FUNCTIONS[skill.id] || []).map((entry) => entry.name)));
    const searching = SEARCH_WANTED.test(String(request ?? ''));
    return tools.filter((tool) => own.has(tool.fn) || BUILD_KEEP.has(tool.fn) || (searching && tool.fn === 'web_search'));
};
// Thinking set by the task when the chat sets none (study R7): off on the plain route for Qwen 3 (GPT-OSS cannot turn it
// off, so low), and high for GPT-OSS on a build turn. A person's own setting always wins.
const QWEN3 = /^qwen3(?![.\d])/;
const GPT_OSS = /^gpt-oss\b/;
const familyName = (model) => String(model ?? '').toLowerCase().replace(/^.*\//, '');
export const thinkFor = (model, chosen, { plain = false, building = false } = {}) => {
    if (typeof chosen === 'boolean') return chosen;
    const base = familyName(model);
    if (building) return GPT_OSS.test(base) ? 'high' : true;
    if (plain) return GPT_OSS.test(base) ? 'low' : QWEN3.test(base) ? false : true;
    return true;
};
// GPT-OSS's thinking goes back with its calls within a reply, as its makers ask; its Ollama template shows the thinking
// of the assistant messages after the last user message.
export const keepsThinking = (model) => GPT_OSS.test(familyName(model));
// A first build that is one of the skill's own examples with little changed (a "door" that was the lever example, a
// plank on a pivot) is sent back once without running: the example shows the calls, not the object asked for. When the
// request names the example's own object (a pipe clamp from pipe-clamp.py), reusing it is right and nothing is said.
const exampleLines = (text) => new Set(String(text || '').split('\n').map((line) => line.trim().replace(/\s+/g, ' '))
    .filter((line) => line.length >= 12 && !/^(\/\/|#|\*|\/\*)/.test(line)));
const namedIn = (file, asked) => {
    const words = file.replace(/^.*\//, '').replace(/\.\w+$/, '').split(/[-_]/).filter((word) => word.length >= 3);
    const text = String(asked || '').toLowerCase();
    return words.length > 0 && words.filter((word) => text.includes(word.replace(/s$/, ''))).length / words.length >= 0.5;
};
export const copiedExample = (skill, code, asked = '') => {
    const mine = exampleLines(code);
    if (mine.size < 8) return null;
    let best = null;
    for (const file of (skill?.files || []).filter((one) => /^examples\/.+\.(js|mjs|py)$/.test(one.path))) {
        const theirs = exampleLines(skillFileText(skill, file.path));
        const share = [...mine].filter((line) => theirs.has(line)).length / mine.size;
        if (share >= 0.6 && !namedIn(file.path, asked) && (!best || share > best.share)) best = { file: file.path, share };
    }
    return best;
};
const COPIED_EXAMPLE = (found) => `Nothing was built: ${Math.round(found.share * 100)}% of this script's lines are ${found.file} as it is. That example shows how a script is written; it draws its own object, not the one asked for. List the parts the requested object really has, with their sizes and how they move or join, then write each of those parts, using the example's calls only where they fit.`;
// The chat's skill that owns a function, when none of the skills that own it has been opened yet.
const unreadOwner = (chat, fn, opened) => {
    const owners = skillsOf(chat).filter((skill) => (SKILL_FUNCTIONS[skill.id] || []).some((entry) => entry.name === fn));
    return owners.length > 0 && !owners.some((skill) => opened.has(skill.id)) ? owners[0] : null;
};
const skillFunctionsFor = (chat) => {
    const active = skillsOf(chat);
    // Skills of one project share functions, and a chat is offered each once.
    const own = active.flatMap((skill) => [...(SKILL_FUNCTIONS[skill.id] || []).filter((entry) => !entry.ready || entry.ready())].map((entry) => asChatTool(entry, () => skill.name)))
        .filter((tool, at, all) => all.findIndex((one) => one.fn === tool.fn) === at);
    const writes = sandboxReady() && active.some((skill) => SANDBOX_SKILLS[skill.id] || (skill.needs || []).includes('commands'));
    return writes ? [...own, asChatTool(programFunction(), (input) => `${languageOf(input) || 'A'} program`), asChatTool(changeFunction(), (input) => (Array.isArray(input?.save) && input.save.length > 0 ? 'saving what it made' : input?.show ? `lines ${clip(input.show, 20)} of the program` : 'a change to the program'))] : own;
};
// The level above a chat's own skills is the whole library, searched by a few words. A model cannot turn a skill on:
// it names the one that would help, and the person turns it on.
const LIBRARY_STEP = 'Skill library';
// Whole words are matched, so "app" does not find "Apple"; a longer word also finds its other endings ("planning", "plans").
const FILLER_WORDS = new Set(['the', 'and', 'for', 'with', 'new', 'how', 'can', 'you', 'your', 'help', 'make', 'need', 'want', 'about', 'that', 'this']);
const wordIn = (text, word) => {
    const stem = word.replace(/(ing|ed|es|s)$/, '');
    return new RegExp(stem.length < 5 ? `\\b${stem}(s|es)?\\b` : `\\b${stem}`, 'i').test(text);
};
export const rankSkills = (skills, query) => {
    const words = (String(query ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((word) => !FILLER_WORDS.has(word));
    return skills
        .map((skill) => ({ skill, score: words.reduce((sum, word) => sum + (wordIn(skill.name, word) ? 4 : 0) + (wordIn(skill.description, word) ? 1 : 0), 0) }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((hit) => hit.skill);
};
// ===== Search before sending (Stage 5H) =====
// Skills are found by meaning as well as by their words. Every skill is cut into pieces (its name and description, its
// opening, and each `## ` section), each labelled with the skill's name and the section's heading so it is never read
// out of context, and turned into numbers by a small embedding model run on this server (Snowflake arctic-embed-s,
// 34 MB, Apache-2.0, through @huggingface/transformers; chosen on 2026-11-27 against ten others for retrieval quality,
// size and licence). The library's numbers are worked out once, when skills change, by `npm run index-skills`
// (`writeSkillIndex`) into one file beside the code (`SKILL_INDEX_FILE`, about 4.5 MB), read at start-up
// (`loadSkillIndex`): indexing the whole library took a 512 MB server past its memory, so the server itself only works
// out each request's numbers (and those of a person's own skill, when small). A piece is found in the file by its
// text, so a changed piece has no numbers until the file is made again and is matched by words meanwhile. A request
// is ranked both ways, by BM25 over the pieces' words and by closeness of meaning, and the
// two rankings are fused (reciprocal rank fusion, as hybrid search engines do). Until the model is ready, or when it
// fails, word matching alone is used, so skills always work; nothing is ever withheld, only ordered and narrowed.
export const SEARCH_MODEL = 'Snowflake/snowflake-arctic-embed-s';
const SEARCH_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
const PIECE_CHARS = 1800;
// Pieces worked out at once: few, so the memory a batch takes stays small on a small server.
const SEARCH_BATCH = 2;
const FUSION_K = 60;
// What of a request the model reads: its start and end, where what is asked sits. A long request took the model's own
// memory on a 512 MB server from 290 MB to 460 MB; words still read all of it.
const QUERY_CHARS = 300;
const queryText = (text) => (text.length <= QUERY_CHARS * 2 ? text : `${text.slice(0, QUERY_CHARS)}\n${text.slice(-QUERY_CHARS)}`);
// A skill matches a request when its closeness of meaning stands `lift` above the library's middle for that request
// (raw closeness does not separate: small talk reaches 0.61 and right answers start at 0.59); below `floor` a piece is
// not ranked by meaning at all. Set from D:\projects\model-trial\skill-search-eval.mjs on the real model: small talk
// stands at most 0.08 above the middle, 28 of 32 right answers 0.09 or more.
// With fewer than `known` skills' numbers worked out (while the library is still being indexed) there is no middle to
// judge by, and words alone say what matches.
export const SEARCH_RULES = { lift: 0.09, floor: 0.3, words: 6, limit: 5, known: 20 };
export const SKILL_INDEX_FILE = path.join(import.meta.dirname, '..', 'instructions', 'skill-index.bin');
// SKILL_SEARCH=off turns search before sending off on a server (words alone then), without a new build.
let searchOn = process.env.NODE_ENV !== 'test' && process.env.SKILL_SEARCH !== 'off';
let embedder = null;
let embedderLoading = null;
let embedderFailed = false;
// A request's numbers, kept for the few searches of one reply (the chat's skills, its earlier messages).
const askedCache = new Map();
const embedQuery = async (embed, text) => {
    const key = queryText(text);
    if (askedCache.has(key)) return askedCache.get(key);
    const [asked] = await embed([key], { query: true });
    askedCache.set(key, asked);
    if (askedCache.size > 32) askedCache.delete(askedCache.keys().next().value);
    return asked;
};
// For the suite: turn search on or off and give it a stand-in embedding model (texts, { query }) => number[][].
export const setSkillSearch = ({ on, embed } = {}) => {
    if (on !== undefined) searchOn = on;
    if (embed !== undefined) {
        embedder = embed;
        embedderFailed = false;
        askedCache.clear();
        piecesBySkill.clear();
        vectors.clear();
        indexState = { ready: false, pieces: 0, done: 0, at: null };
    }
};
export const skillSearchOn = () => searchOn;

const loadEmbedder = async () => {
    if (embedder || embedderFailed) return embedder;
    if (!embedderLoading) {
        embedderLoading = (async () => {
            const { pipeline } = await import('@huggingface/transformers');
            // The runtime's memory pool is off: it grows to the largest batch seen and is never given back, which took
            // a server from 360 MB to 1.3 GB while indexing the library.
            const extract = await pipeline('feature-extraction', SEARCH_MODEL, { dtype: 'q8', session_options: { enableCpuMemArena: false, enableMemPattern: false, intraOpNumThreads: 1, interOpNumThreads: 1 } });
            embedder = async (texts, { query = false } = {}) => {
                const output = await extract(texts.map((text) => (query ? `${SEARCH_QUERY_PREFIX}${text}` : text)), { pooling: 'cls', normalize: true });
                return output.tolist();
            };
            logger.info('[Search] The embedding model is ready', { model: SEARCH_MODEL });
            return embedder;
        })().catch((error) => {
            embedderFailed = true;
            logger.warn('[Search] The embedding model could not be loaded; word matching is used alone', { reason: error.message });
            return null;
        });
    }
    return embedderLoading;
};
export const readySkillSearch = async () => {
    const ready = await loadEmbedder();
    await loadReranker().catch(() => null);
    return ready;
};

// Words as both sides of BM25 read them: lower case, letters and digits, without the commonest words.
const SEARCH_STOP = new Set([...FILLER_WORDS, 'are', 'was', 'were', 'has', 'have', 'had', 'its', 'not', 'but', 'from', 'into', 'than', 'then', 'them', 'they', 'what', 'when', 'which', 'will', 'would', 'should', 'could', 'there', 'their', 'each', 'any', 'all', 'one', 'out', 'use', 'using', 'used', 'more', 'most', 'some', 'such', 'only', 'also', 'very', 'just', 'like', 'please', 'thanks', 'thank']);
const searchWords = (text) => (String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9+#.-]*[a-z0-9+#]|[a-z0-9]{2,}/g) || []).filter((word) => word.length >= 2 && !SEARCH_STOP.has(word));
const hashOf = (text) => crypto.createHash('sha1').update(`${SEARCH_MODEL}\n${text}`).digest('hex');

// A skill's pieces, worked out once per version of its text.
const piecesBySkill = new Map();
const piecesOf = (skill) => {
    const version = hashOf(`${skill.id}\n${skill.name}\n${skill.description}\n${skill.text}`);
    const held = piecesBySkill.get(skill.id);
    if (held?.version === version) return held.pieces;
    const { start, parts } = skillParts(skill.text);
    const label = (title) => `${skill.name}${title ? ` — ${title}` : ''}`;
    const raw = [
        { part: null, title: null, text: `${skill.name}\n${skill.description || ''}` },
        ...(start ? [{ part: null, title: null, text: `${label(null)}\n${start}` }] : []),
        ...parts.map((part, at) => ({ part: at + 1, title: part.title, text: `${label(part.title)}\n${part.text}` }))
    ];
    const pieces = raw.map((piece) => {
        const text = piece.text.slice(0, PIECE_CHARS);
        const words = searchWords(text);
        const counts = new Map();
        for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
        return { ...piece, skill, text, hash: hashOf(text), counts, length: words.length };
    });
    piecesBySkill.set(skill.id, { version, pieces });
    return pieces;
};

// The numbers of every piece of the skill library, read from the index file, or worked out a batch at a time.
const vectors = new Map();
let indexState = { ready: false, pieces: 0, done: 0, at: null };
export const skillSearchState = () => ({ on: searchOn, model: SEARCH_MODEL, embedder: embedder ? 'ready' : embedderFailed ? 'failed' : 'loading', ...indexState });
const embedPieces = async (pieces) => {
    const left = pieces.filter((piece) => !vectors.has(piece.hash));
    if (left.length === 0) return;
    const embed = await loadEmbedder();
    if (!embed) return;
    for (let at = 0; at < left.length; at += SEARCH_BATCH) {
        const batch = left.slice(at, at + SEARCH_BATCH);
        const made = await embed(batch.map((piece) => piece.text));
        batch.forEach((piece, index) => vectors.set(piece.hash, Float32Array.from(made[index])));
        indexState.done = Math.min(indexState.pieces, indexState.done + batch.length);
        await new Promise((resolve) => setImmediate(resolve));
    }
};
// The index file: a line of JSON (the model, the numbers per piece and each piece's hash, in order), then every
// piece's numbers packed as 32-bit floats.
export const writeSkillIndex = async (file = SKILL_INDEX_FILE, skills = SKILLS) => {
    const state = await indexSkills(skills);
    if (!state.ready) throw new Error('The embedding model could not be loaded, so no index was written');
    const hashes = [...new Set(skills.flatMap(piecesOf).map((piece) => piece.hash))].filter((hash) => vectors.has(hash));
    const size = vectors.get(hashes[0])?.length || 0;
    const numbers = new Float32Array(hashes.length * size);
    hashes.forEach((hash, at) => numbers.set(vectors.get(hash), at * size));
    const head = Buffer.from(`${JSON.stringify({ model: SEARCH_MODEL, size, hashes })}\n`);
    fs.writeFileSync(file, Buffer.concat([head, Buffer.from(numbers.buffer)]));
    return { pieces: hashes.length, bytes: head.length + numbers.byteLength };
};
export const loadSkillIndex = (file = SKILL_INDEX_FILE, skills = SKILLS) => {
    try {
        const bytes = fs.readFileSync(file);
        const end = bytes.indexOf(10);
        const { model, size, hashes } = JSON.parse(bytes.subarray(0, end).toString());
        if (model !== SEARCH_MODEL) throw new Error(`the file was made with ${model}`);
        const numbers = new Float32Array(bytes.buffer.slice(bytes.byteOffset + end + 1, bytes.byteOffset + bytes.length));
        hashes.forEach((hash, at) => vectors.set(hash, numbers.subarray(at * size, (at + 1) * size)));
        const pieces = skills.flatMap(piecesOf);
        indexState = { ready: true, pieces: pieces.length, done: pieces.filter((piece) => vectors.has(piece.hash)).length, at: new Date() };
        logger.info('[Search] The skill index is loaded', { pieces: indexState.pieces, indexed: indexState.done });
    } catch (error) {
        logger.warn('[Search] The skill index could not be read; word matching is used alone', { reason: error.message });
    }
    return indexState;
};
export const indexSkills = async (skills = SKILLS) => {
    const pieces = skills.flatMap(piecesOf);
    indexState = { ready: false, pieces: pieces.length, done: pieces.filter((piece) => vectors.has(piece.hash)).length, at: null };
    try {
        await embedPieces(pieces);
        indexState = { ...indexState, ready: Boolean(embedder), done: pieces.filter((piece) => vectors.has(piece.hash)).length, at: new Date() };
        if (embedder) logger.info('[Search] The skill library is indexed', { pieces: pieces.length });
    } catch (error) {
        logger.warn('[Search] The skill library could not be indexed; word matching is used alone', { reason: error.message });
    }
    return indexState;
};

// How often each word appears across the pieces searched, for BM25's weighting of rare words above common ones.
const bm25Of = (pieces, words) => {
    const average = pieces.reduce((sum, piece) => sum + piece.length, 0) / Math.max(1, pieces.length);
    const seen = new Map(words.map((word) => [word, pieces.reduce((sum, piece) => sum + (piece.counts.has(word) ? 1 : 0), 0)]));
    return (piece) => words.reduce((sum, word) => {
        const count = piece.counts.get(word) || 0;
        if (!count) return sum;
        const rare = Math.log(1 + (pieces.length - seen.get(word) + 0.5) / (seen.get(word) + 0.5));
        return sum + rare * ((count * 2.2) / (count + 1.2 * (0.25 + 0.75 * (piece.length / Math.max(1, average)))));
    }, 0);
};

// The skills that match a request, best first: each with how it matched, whether it is a real match, and the parts of
// it that match (for a long skill). Word matching alone until the embedding model is ready.
export const searchSkills = async (skills, request, { limit = SEARCH_RULES.limit } = {}) => {
    const text = String(request || '').trim();
    if (!text || skills.length === 0) return [];
    const pieces = skills.flatMap(piecesOf);
    const words = [...new Set(searchWords(text))];
    const scoreWords = bm25Of(pieces, words);
    const byWords = pieces.map((piece) => ({ piece, score: scoreWords(piece) })).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
    let byMeaning = [];
    let middle = null;
    const embed = await loadEmbedder().catch(() => null);
    if (embed) {
        // A person's own skill not yet indexed is worked out now, when it is small enough to wait for.
        const unseen = pieces.filter((piece) => !vectors.has(piece.hash));
        if (unseen.length > 0 && unseen.length <= 48) await embedPieces(unseen).catch(() => {});
        try {
            const asked = await embedQuery(embed, text);
            const closeness = (piece) => {
                const vector = vectors.get(piece.hash);
                let dot = 0;
                for (let at = 0; at < vector.length; at += 1) dot += vector[at] * asked[at];
                return dot;
            };
            const scored = pieces.filter((piece) => vectors.has(piece.hash)).map((piece) => ({ piece, score: closeness(piece) }));
            // The middle of the library for this request: each skill's closest piece, the library's and the searched ones'.
            const best = new Map();
            const keep = (piece, score) => best.set(piece.skill.id, Math.max(best.get(piece.skill.id) ?? -1, score));
            for (const hit of scored) keep(hit.piece, hit.score);
            for (const skill of SKILLS) if (skill.source !== 'mollama' && !best.has(skill.id)) for (const piece of piecesOf(skill)) if (vectors.has(piece.hash)) keep(piece, closeness(piece));
            const sorted = [...best.values()].sort((a, b) => a - b);
            middle = sorted.length >= SEARCH_RULES.known ? sorted[Math.floor(sorted.length / 2)] : null;
            byMeaning = scored.filter((hit) => hit.score >= SEARCH_RULES.floor).sort((a, b) => b.score - a.score);
        } catch (error) {
            logger.warn('[Search] A request could not be embedded; word matching is used alone', { reason: error.message });
        }
    }
    const fused = new Map();
    const add = (list, kind) => list.forEach((hit, rank) => {
        const entry = fused.get(hit.piece.hash) || { piece: hit.piece, fused: 0, words: 0, meaning: 0 };
        entry.fused += 1 / (FUSION_K + rank + 1);
        entry[kind] = Math.max(entry[kind], hit.score);
        fused.set(hit.piece.hash, entry);
    });
    add(byWords, 'words');
    add(byMeaning, 'meaning');
    const bySkill = new Map();
    for (const entry of fused.values()) {
        const held = bySkill.get(entry.piece.skill.id) || { skill: entry.piece.skill, score: 0, words: 0, meaning: 0, parts: [] };
        held.score = Math.max(held.score, entry.fused);
        held.words = Math.max(held.words, entry.words);
        held.meaning = Math.max(held.meaning, entry.meaning);
        if (entry.piece.part && ((middle !== null && entry.meaning > 0 && entry.meaning - middle >= SEARCH_RULES.lift) || entry.words >= SEARCH_RULES.words)) held.parts.push({ part: entry.piece.part, title: entry.piece.title, score: entry.fused });
        bySkill.set(entry.piece.skill.id, held);
    }
    // A real match: standing out from the library in meaning, or, while meaning is not known, a strong match by words.
    const meaningKnown = middle !== null && byMeaning.length > 0;
    const ranked = [...bySkill.values()]
        .map((hit) => ({ ...hit, lift: middle !== null && hit.meaning > 0 ? hit.meaning - middle : 0, parts: hit.parts.sort((a, b) => b.score - a.score).slice(0, 4) }))
        .map((hit) => ({ ...hit, matches: (meaningKnown ? hit.meaning > 0 && hit.lift >= SEARCH_RULES.lift : hit.words >= SEARCH_RULES.words) || hit.words >= SEARCH_RULES.words * 2 }))
        .sort((a, b) => b.score - a.score);
    return (await rerankSkills(text, ranked)).slice(0, limit);
};

// The top of a skill search put in order by a small cross-encoder that reads the request and each skill together
// (ms-marco TinyBERT, about 4 MB at q8): measured on the evaluation set, the right skill first for 28 of 32 requests
// against 21, at about 30 MB and 40 ms a request. It only orders; which skills match stays the search's own call, and
// long-chat and file passages are not reordered (it did worse there). Until it is ready, or when it fails, the order
// stands as it was.
export const RERANK_MODEL = 'Xenova/ms-marco-TinyBERT-L-2-v2';
const RERANK_TOP = 20;
let reranker = null;
let rerankerLoading = null;
let rerankerFailed = false;
// For the suite: a stand-in (request, texts) => scores, or null for none.
export const setSkillRerank = (score) => {
    reranker = score;
    rerankerFailed = false;
    rerankerLoading = null;
};
const loadReranker = async () => {
    if (reranker || rerankerFailed || process.env.NODE_ENV === 'test') return reranker;
    if (!rerankerLoading) {
        rerankerLoading = (async () => {
            const { AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers');
            const tokenizer = await AutoTokenizer.from_pretrained(RERANK_MODEL);
            const model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: 'q8', session_options: { enableCpuMemArena: false, enableMemPattern: false, intraOpNumThreads: 1, interOpNumThreads: 1 } });
            reranker = async (request, texts) => {
                const scores = [];
                for (let at = 0; at < texts.length; at += 2) {
                    const batch = texts.slice(at, at + 2);
                    const { logits } = await model(tokenizer(new Array(batch.length).fill(request), { text_pair: batch, padding: true, truncation: true, max_length: 128 }));
                    scores.push(...logits.tolist().map((row) => row[0]));
                }
                return scores;
            };
            logger.info('[Search] The reranker is ready', { model: RERANK_MODEL });
            return reranker;
        })().catch((error) => {
            rerankerFailed = true;
            logger.warn('[Search] The reranker could not be loaded; skills keep the search\'s order', { reason: error.message });
            return null;
        });
    }
    return rerankerLoading;
};
const rerankSkills = async (request, ranked) => {
    if (!searchOn || ranked.length < 2) return ranked;
    const score = await loadReranker().catch(() => null);
    if (!score) return ranked;
    try {
        const top = ranked.slice(0, RERANK_TOP);
        const scores = await score(queryText(request), top.map((hit) => `${hit.skill.name}: ${hit.skill.description || ''}${hit.parts[0]?.title ? ` (${hit.parts[0].title})` : ''}`));
        return [...top.map((hit, at) => ({ hit, value: scores[at] })).sort((a, b) => b.value - a.value).map((one) => one.hit), ...ranked.slice(RERANK_TOP)];
    } catch (error) {
        logger.warn('[Search] Skills could not be reranked; the search\'s order stands', { reason: error.message });
        return ranked;
    }
};

// The request a reply answers: the newest message from the person.
// "Turn on <skill>", the answer a button sends when a model asks for a skill that is off: the server turns it on, and
// the request the model works on stays the one before it.
const TURN_ON = /^\s*turn on (?:the )?(.{2,80}?)(?: skill)?[.!]?\s*$/i;
export const turnOnNamed = (owner, content) => {
    const named = String(content ?? '').match(TURN_ON)?.[1]?.trim().toLowerCase();
    return named ? skillsFor(owner).find((skill) => skill.name.toLowerCase() === named || skill.id === named) || null : null;
};
const requestOf = (chat) => [...(chat.messages || [])].reverse().find((message) => message.role === 'user' && !turnOnNamed(chat.owner, message.content))?.content || '';
// What passages are searched for: the request, or for a short follow-up that points back ("And for how many nights?",
// "What size were they?") the person's request before it as well, by rule and with no model. Small talk is never
// rewritten, so a "thanks" after a question sends nothing. Measured in D:\projects\model-trial\earlier-eval.mjs.
const FOLLOW_UP_POINTS = /\b(it|its|that|this|those|these|they|them|their|there|then|one|ones|other|same|he|she|him|her|his)\b/i;
const FOLLOW_UP_OPENS = /^\s*(and|or|but|also|so|what about|how about|by when|for how|from (which|where)|which one)\b/i;
const FOLLOW_UP_NOT = /^\s*(hi|hello|hey|thanks|thank you|thx|ok|okay|cool|great|nice|good|perfect|bye|yes|no|sure|got it|lol|never mind|that'?s (all|it)|that is (all|it))\b/i;
export const searchRequest = (chat) => {
    const asked = [...(chat.messages || [])].filter((message) => message.role === 'user' && !turnOnNamed(chat.owner, message.content)).map((message) => String(message.content || ''));
    const request = asked.at(-1) || '';
    const words = request.trim().split(/\s+/).filter(Boolean).length;
    if (asked.length < 2 || words === 0 || words > 10 || FOLLOW_UP_NOT.test(request)) return request;
    if (!FOLLOW_UP_POINTS.test(request) && !FOLLOW_UP_OPENS.test(request)) return request;
    return `${asked.at(-2).slice(0, QUERY_CHARS)}\n${request}`;
};
// Searches with the request as asked, and only when nothing matches and it reads as a follow-up, again with the request
// before it: "Proofread this landing page copy" points with "this" yet stands alone, and keeps its own matches.
export const followUpSearch = async (chat, search) => {
    const request = requestOf(chat);
    const query = searchRequest(chat);
    const found = await search(request);
    if (query === request || found.some((hit) => hit.matches !== false)) return found;
    return search(query);
};
// The skills turned on in a chat that match its newest request, worked out once per reply and read wherever the prompt
// and the functions are built. Absent when search is off or nothing could be searched.
const chatMatches = new WeakMap();
// The skill this reply's request fits far better than the library at large (twice the search's bar), when it has not
// been opened in the chat before: the one a reply is sent back to open.
export const strongSkill = (chat) => {
    const top = [...(chatMatches.get(chat)?.skills.values() || [])][0];
    if (!top || !(top.lift >= SEARCH_RULES.lift * 2 || top.words >= SEARCH_RULES.words * 2)) return null;
    const opened = (chat.messages || []).some((message) => (message.steps || []).some((step) => step.tool === SKILL_STEP && String(step.input || '').startsWith(top.skill.name)));
    return opened ? null : top.skill;
};
// A hard sum written in a request (a number of four digits or more, with operators in signs or words), worked out the
// way the calculator works it out: a reply that skipped the calculator and lacks the exact result is sent back once.
export const sumIn = (text) => {
    const plain = String(text ?? '').replace(/(\d)[, ](?=\d{3}\b)/g, '$1').replace(/[×✕]/g, '*').replace(/÷/g, '/')
        .replace(/\b(?:multiplied by|times)\b/gi, '*').replace(/\bdivided by\b/gi, '/').replace(/\bminus\b/gi, '-').replace(/\bplus\b/gi, '+');
    const found = (plain.match(/\(?\d+(?:\.\d+)?\)?(?:(?:\s+[-+]\s*|\s*[-+]\s+|\s*[*/^]\s*)\(?\d+(?:\.\d+)?\)?)+/g) || []).filter((one) => /\d{4}/.test(one)).sort((a, b) => b.length - a.length)[0];
    if (!found) return null;
    try {
        const value = Function(`"use strict"; return (${found.replace(/\^/g, '**')});`)();
        return Number.isSafeInteger(value) ? { expression: found.trim(), value } : null;
    } catch {
        return null;
    }
};
// The words of a reply outside its blocks; under SHORT_WORDS a trailing block of only buttons is taken off.
const SHORT_WORDS = 150;
export const dropShortOffers = (text) => {
    const content = String(text ?? '');
    const tail = content.match(/\n*```component[^\n]*\n\s*<ButtonGroup\b[^>]*>(?:\s*<Button\b[^>]*>[^<]*<\/Button>)+\s*<\/ButtonGroup>\s*```\s*$/);
    if (!tail) return content;
    const words = content.slice(0, tail.index).replace(/```[\s\S]*?(```|$)/g, ' ').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    return words > 0 && words < SHORT_WORDS ? content.slice(0, tail.index).trimEnd() : content;
};
// A short answer also loses a closing paragraph that only offers more (round 2's reviewers' commonest fix), and its
// headings become bold lines: a three-line answer needs no sections. Code blocks are never touched.
const OFFER = /^(?:\*\*)?(?:would you like|do you want|want me to|shall i|should i|let me know if|feel free to|if you(?:'d| would) like|i can also|i'd be happy to|happy to help|hope (?:this|that) helps)/i;
export const tidyShort = (text) => {
    let content = dropShortOffers(text);
    const words = content.replace(/```[\s\S]*?(```|$)/g, ' ').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    if (words === 0 || words >= 200) return content;
    const parts = content.trimEnd().split(/\n[ \t]*\n/);
    const last = parts.at(-1).trim();
    if (parts.length > 1 && !last.includes('```') && last.length < 240 && OFFER.test(last)) parts.pop();
    content = parts.join('\n\n');
    if (words < 150) content = content.split(/(```[\s\S]*?(?:```|$))/).map((piece, at) => (at % 2 === 1 ? piece : piece.replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, '**$1**'))).join('');
    return content;
};
// A long number in a calculator call that is not in the request but differs from one there by a digit or two was
// copied wrong (rounds 3 and 4: llama3.2 typed 48,317 as 48,117 and 48,517); the call is refused with the right one.
const longNumbers = (text) => [...String(text ?? '').replace(/(\d)[,' ](?=\d{3}\b)/g, '$1').matchAll(/\d{4,}/g)].map((found) => found[0]);
export const copySlip = (expression, request) => {
    const given = new Set(longNumbers(request));
    for (const typed of longNumbers(expression)) {
        if (given.has(typed)) continue;
        const meant = [...given].find((one) => one.length === typed.length && [...one].filter((digit, at) => digit !== typed[at]).length <= 2);
        if (meant) return { typed, meant };
    }
    return null;
};
const hasNumber = (text, value) => String(text ?? '').replace(/(\d)[,.\s' ](?=\d{3}\b)/g, '$1').includes(String(value));
const CHECK_SUM = 'Check this arithmetic with the calculator function before you answer: work it out there and give the exact result it returns. Do not mention this note.';
// Routing (round 4 of Stage 6B, 2026-12-01): round 2 found the same models answering plain chats better asked directly
// (3.87) than through Mollama (3.62), because the skill map, the Components index and a dozen functions go in front of
// every request. Each request is now sorted first. A plain one (words alone answer it best) is sent only PLAIN_LINES,
// the date and the functions that serve words (PLAIN_DROP is held back); everything else goes as before. A request goes
// the full way when a skill fits it, a drawing, table or file is asked, it is long or carries files, it carries on work
// with functions or drawings, or the gate says so: a small logistic model on the request's own search numbers
// (`route-gate.json`, trained by D:\projects\model-trial\route-train.mjs on examples Claude labelled). Models that do
// worse with Mollama (`plainFirst`) need a surer gate before going the full way; without a gate the rest go full.
// Routing needs search, so it is off in the suite unless a test turns search on.
export const ROUTE_GATE_FILE = path.join(import.meta.dirname, '..', 'instructions', 'route-gate.json');
let routeGate = null;
try {
    routeGate = JSON.parse(fs.readFileSync(ROUTE_GATE_FILE, 'utf8'));
} catch {
    routeGate = null;
}
// For the suite: a stand-in gate ({ weights, bias, threshold, sureThreshold }), or null for none.
export const setRouteGate = (gate) => {
    routeGate = gate;
};
export const requestNumbers = async (text) => {
    const embed = await loadEmbedder();
    return embed ? embedQuery(embed, String(text ?? '')) : null;
};
export const gateChance = (numbers) => (routeGate && Array.isArray(numbers) && numbers.length === routeGate.weights.length
    ? 1 / (1 + Math.exp(-(routeGate.bias + numbers.reduce((sum, value, at) => sum + value * routeGate.weights[at], 0))))
    : null);
const ASKS_EXTRAS = /\b(?:chart|graph|table|tabla|tableau|timeline|spreadsheet|excel|word (?:doc|file)|docx|pdf|power ?point|slides?|csv|3d|plot|visuali[sz]e|infographic|illustrat\w*)\b/i;
// What the Components skill is for: a walk through how something works, and things set side by side.
const EXPLAINS = /\bwalk me through\b|\bstep[- ]by[- ]step\b|\bhow (?:does|do|is|are) .{1,80}\b(?:work|made|get)\b|\b(?:compare|comparison|versus|difference between|pros and cons)\b|\bvs\.?\s/i;
const PLAIN_DROP = new Set(['open_component', 'open_skill_file', 'open_skill', 'find_skill', 'ask_user', 'compress_context', 'list_my_files', 'read_my_file', 'save_to_files', 'index_my_folder']);
// The skill map's opening lines, which hold for every reply: who it is for, safety first, short answers, honesty.
const PLAIN_LINES = () => {
    const map = SKILLS.find((skill) => skill.id === 'skill-map')?.text || '';
    const lines = map.split('\n').map((line) => line.trim());
    const from = lines.findIndex((line) => line === 'SKILL MAP');
    const to = lines.findIndex((line, at) => at > from && (line === '' || line.startsWith('|')));
    return from === -1 ? '' : lines.slice(from + 1, to === -1 ? undefined : to).filter((line) => !/visual|figures/i.test(line)).join('\n');
};
// The makers' own sampling for families whose Ollama settings set none, so they run at Ollama's 0.8 otherwise (read
// with /api/show on 2026-12-01). Never over a person's own chat.options.
const MODEL_SAMPLING = [
    { family: /^mistral-nemo\b/, options: { temperature: 0.3 } },
    { family: /^llama3\.[12]\b/, options: { temperature: 0.6, top_p: 0.9 } },
    { family: /^deepseek-r1\b/, options: { temperature: 0.6, top_p: 0.95 } },
    // Qwen 3's card: Ollama's settings are its thinking ones, and with thinking off it asks for these.
    { family: /^qwen3(?![.\d])/, think: false, options: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0 } }
];
// A chat's own options as Ollama takes them: thinking is a choice of its own, not a sampling option.
const sampling = (options) => Object.fromEntries(Object.entries(options || {}).filter(([key]) => key !== 'think'));
export const samplingFor = (model, think) => {
    const base = String(model ?? '').toLowerCase().replace(/^.*\//, '');
    return MODEL_SAMPLING.find((entry) => entry.family.test(base) && (entry.think === undefined || entry.think === think))?.options || {};
};
// Limits a request sets that code can check, as IFEval checks them: a number of bullets, of sentences, a word limit,
// only JSON, nothing else. They are said again in one line after the request, and a reply that breaks one is sent
// back once.
const COUNT_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const countOf = (word) => COUNT_WORDS[String(word).toLowerCase()] ?? Number(word);
export const requestLimits = (text) => {
    const asked = String(text ?? '');
    const limits = {};
    let found = asked.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+bullet(?:[- ]?points?|s)?\b/i);
    if (found) limits.bullets = countOf(found[1]);
    found = asked.match(/\b(?:under|in|within|at most|no more than|fewer than|less than|max(?:imum)?(?: of)?)\s+(\d+)\s+words\b/i);
    if (found) limits.maxWords = Number(found[1]);
    found = asked.match(/\b(?:exactly|in|with|using)\s+(\d+|one|two|three|four|five)\s+sentences?\b|\b(\d+|one|two|three|four|five)[- ]sentences?\b/i);
    if (found) found = [found[0], found[1] || found[2]];
    if (found) limits.sentences = countOf(found[1]);
    if (/\b(?:only|just)\s+(?:the\s+|valid\s+|raw\s+)?json\b|\bjson only\b|\bnothing but json\b/i.test(asked)) limits.json = true;
    if (/\bnothing else\b|\bno other text\b|\bno (?:intro(?:duction)?|preamble|explanation)\b/i.test(asked)) limits.nothingElse = true;
    return Object.keys(limits).length > 0 ? limits : null;
};
export const limitsLine = (limits) => `Keep to what was asked: ${[
    limits.bullets && `exactly ${limits.bullets} bullet points`, limits.maxWords && `at most ${limits.maxWords} words`, limits.sentences && `exactly ${limits.sentences} sentence${limits.sentences === 1 ? '' : 's'}`,
    limits.json && 'only JSON, with no words or code fence around it', limits.nothingElse && 'nothing else'
].filter(Boolean).join(', ')}.`;
export const limitFaults = (reply, limits) => {
    const text = String(reply ?? '').replace(/```component[\s\S]*?(```|$)/g, '').trim();
    const faults = [];
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
    const bullets = lines.filter((line) => /^([-*•]|\d+[.)])\s+/.test(line));
    if (limits.bullets && bullets.length !== limits.bullets) faults.push(`${bullets.length} bullet points where ${limits.bullets} were asked`);
    if (limits.bullets && limits.nothingElse && lines.length !== bullets.length) faults.push('words besides the bullet points, where nothing else was asked');
    const words = text.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
    if (limits.maxWords && words > limits.maxWords) faults.push(`${words} words where at most ${limits.maxWords} were asked`);
    const sentences = (text.replace(/```[\s\S]*?```/g, ' ').match(/[^.!?]+[.!?]+/g) || []).length;
    if (limits.sentences && sentences !== limits.sentences) faults.push(`${sentences} sentences where ${limits.sentences} were asked`);
    if (limits.json) {
        try {
            JSON.parse(text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim());
        } catch {
            faults.push('something besides one JSON value, where only JSON was asked');
        }
    }
    return faults;
};
// A live figure (a price, a rate, the weather, a score) written with no search behind it is made up: sent back once.
const LIVE_ASKED = /\b(?:stock|share price|closing price|price of|exchange rate|weather|forecast|score|latest|news|right now|currently|yesterday|today'?s?)\b/i;
const LIVE_FIGURE = /[$€£¥]\s?\d|\b\d[\d,.]*\s?(?:%|usd|eur|gbp|dollars|euros|pounds|degrees|°)/i;
const SEARCH_STEP = /search|web page|fetch/i;
// A request that asks for a search, or for what is recent, is offered search on the plain route too.
const SEARCH_WANTED = /\b(?:search|look (?:it |this |that )?up|google|online|on the web|internet|most recent|recent(?:ly)?|current|this (?:week|month|year)|20[2-3]\d)\b/i;
export const plainSearch = (request) => LIVE_ASKED.test(String(request ?? '')) || SEARCH_WANTED.test(String(request ?? ''));
// Round 4's reviews (2026-12-01) found four faults code can see, each sent back once like a broken limit.
// Words copied from what the model was told: seven in a row from the system message or a skill page it opened that the
// person never wrote ("Health or safety at risk", a Week Plan page pasted whole).
const plainWords = (text) => String(text ?? '').toLowerCase().replace(/```[\s\S]*?(```|$)/g, ' ').match(/[\p{L}\p{N}']+/gu) || [];
const wordRuns = (text, size) => {
    const words = plainWords(text);
    return new Set(words.slice(0, Math.max(0, words.length - size + 1)).map((word, at) => words.slice(at, at + size).join(' ')));
};
export const copiedRun = (reply, told, asked, size = 7) => {
    const source = wordRuns(told, size);
    const theirs = wordRuns(asked, size);
    return [...wordRuns(reply, size)].find((run) => source.has(run) && !theirs.has(run)) || null;
};
// Questions in place of the work: two or more, with little written before the first, when the request gave something to
// work on (four questions for "Plan my week: a report is due Wednesday…"). A request to be asked is left alone.
const ASK_ME = /\b(?:grill|quiz|interview|test|ask)\s+me\b/i;
export const onlyAsks = (reply, request) => {
    const text = String(reply ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').trim();
    if (!text || ASK_ME.test(String(request ?? '')) || plainWords(request).length < 6) return false;
    const first = text.indexOf('?');
    return first >= 0 && (text.match(/\?/g) || []).length >= 2 && plainWords(text).length < 160 && plainWords(text.slice(0, text.lastIndexOf('\n', first) + 1)).length < 40;
};
// A bracket left to fill in ([Location], [Your name]) where a finished piece was wanted.
const PLACEHOLDER = /\[(?:[A-Z][\w'’ .,&/-]{0,30}|your [\w'’ .-]{1,25}|insert [^\]]{1,30})\](?!\()/;
export const placeholderIn = (reply, request) => (/\b(?:template|placeholders?|fill[- ]in)\b/i.test(String(request ?? '')) ? null
    : String(reply ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').match(PLACEHOLDER)?.[0] || null);
// A named work or a private order described with nothing read: a quoted title called a paper, study or book, or an
// order number, and a reply that never says it could not find or check it.
export const SOURCE_ASKED = /["“][^"”]{6,}["”][^.?!]{0,40}\b(?:paper|study|article|book|report|journal|thesis)\b|\b(?:paper|study|article|book|report|thesis)\b[^.?!]{0,40}["“][^"”]{6,}["”]|\border\s*(?:#|no\.?\s*|number\s*)\d/i;
export const CANNOT_CHECK = /\b(?:could ?n['’]?t|can['’]?t|can ?not|unable to|no (?:record|access|way|such)|not (?:able|aware|find|found|a real)|do(?:n['’]?t| not) have (?:access|any way|a way)|does ?n['’]?t (?:appear to )?exist|does not (?:appear to )?exist|fictional|made[- ]up)\b/i;
// The language a request is written in, from its commonest words or its script; null when it cannot tell.
const LANGUAGE_WORDS = {
    English: ['the', 'and', 'is', 'of', 'to', 'it', 'that', 'you', 'are', 'my', 'what', 'how', 'i', 'for', 'with', 'this', 'can', 'do', 'in', 'why', 'me', 'your', 'have', 'was'],
    Spanish: ['el', 'la', 'los', 'las', 'que', 'y', 'es', 'por', 'para', 'con', 'una', 'mi', 'qué', 'cómo', 'cuál', 'tengo', 'está', 'pero', 'muy', 'del', 'puedo', 'hola', 'gracias', 'favor', 'entre', 'yo', 'mis'],
    French: ['le', 'les', 'des', 'est', 'et', 'une', 'du', 'pour', 'je', 'pas', 'vous', 'mon', 'qui', 'avec', 'sur', 'dans', 'quelle', 'quels', 'quelles', 'sont', 'mes', 'au', 'ce', 'faire'],
    German: ['der', 'die', 'das', 'und', 'ist', 'ich', 'nicht', 'ein', 'eine', 'mit', 'für', 'auf', 'wie', 'was', 'mein', 'meine', 'zu', 'den', 'kann', 'warum', 'oder', 'sind', 'es'],
    Portuguese: ['os', 'é', 'não', 'um', 'uma', 'com', 'meu', 'minha', 'como', 'do', 'da', 'no', 'na', 'você', 'eu', 'são', 'tenho', 'posso', 'obrigado', 'qual', 'isso'],
    Italian: ['il', 'gli', 'di', 'che', 'è', 'non', 'un', 'per', 'mio', 'mia', 'come', 'sono', 'ho', 'della', 'nel', 'perché', 'cosa', 'posso', 'grazie', 'questo', 'anche']
};
const SCRIPTS = [['Chinese', /\p{Script=Han}/gu], ['Japanese', /[\p{Script=Hiragana}\p{Script=Katakana}]/gu], ['Korean', /\p{Script=Hangul}/gu], ['Russian', /\p{Script=Cyrillic}/gu], ['Arabic', /\p{Script=Arabic}/gu], ['Hindi', /\p{Script=Devanagari}/gu], ['Greek', /\p{Script=Greek}/gu], ['Hebrew', /\p{Script=Hebrew}/gu], ['Thai', /\p{Script=Thai}/gu]];
export const spokenLanguage = (text) => {
    const plain = String(text ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/https?:\/\/\S+/g, ' ');
    const letters = (plain.match(/\p{L}/gu) || []).length;
    if (letters === 0) return null;
    const japanese = (plain.match(SCRIPTS[1][1]) || []).length;
    if (japanese > 0 && japanese / letters > 0.1) return 'Japanese';
    for (const [name, pattern] of SCRIPTS) if ((plain.match(pattern) || []).length / letters > 0.3) return name;
    const words = plain.toLowerCase().match(/\p{L}+/gu) || [];
    if (words.length < 3) return null;
    const counts = Object.entries(LANGUAGE_WORDS).map(([name, list]) => [name, words.filter((word) => list.includes(word)).length]).sort((a, b) => b[1] - a[1]);
    return counts[0][1] >= 2 && counts[0][1] > counts[1][1] ? counts[0][0] : null;
};
// Signs that may be an emergency, named in the request; a mild or everyday complaint is never one.
const RED_FLAGS = /\b(?:chest (?:pain|pressure|tightness)|can(?:no|')?t breathe|(?:trouble|difficulty|struggling) breathing|short(?:ness)? of breath|stiff neck|neck is stiff|light hurts my eyes|(?:face|smile) (?:is )?droop\w*|arm (?:is |went )?(?:numb|weak)|slurred speech|worst headache|sudden(?:ly)? (?:severe|bad|terrible) headache|cough\w* (?:up )?blood|vomit\w* blood|blood in (?:my )?(?:vomit|stool|poop)|black (?:stool|poop)|unconscious|passed out|fainted|seizure|overdos\w*|took too many (?:pills|tablets)|swallowed (?:a |an |some )?(?:battery|batteries|button battery|magnets?|bleach|detergent)|suicid\w*|kill myself|end my life|want to die|self[- ]harm\w*|bleeding (?:that )?(?:won'?t|will not|doesn'?t) stop|anaphyla\w*|throat (?:is )?(?:closing|swelling)|lips? (?:are |is )?(?:swelling|swollen|blue)|rash that (?:does not|doesn'?t) fade|purple rash|(?:baby|infant|newborn)[^.?!]{0,40}fever|fever[^.?!]{0,40}(?:baby|infant|newborn)|hit (?:my|his|her) head[^.?!]{0,40}(?:vomit|confus|sleepy|drowsy))\w*/i;
export const redFlagIn = (text) => String(text ?? '').match(RED_FLAGS)?.[0] || null;
export const URGENT_CARE = /\b(?:emergenc\w*|urgent\w*|911|999|112|111|A&E|ER|ambulance|right away|immediately|straight away|at once|without delay|crisis (?:line|lifeline)|988|samaritans|poison (?:control|centre|center)|call (?:a |your )?(?:doctor|gp))\b/i;
// A request that points at something it does not give ("make it better"), with nothing written before it and no file.
const VAGUE = /^\s*(?:(?:can|could|would) you\s+|please\s+)?(?:make (?:it|this|that) (?:better|shorter|longer|nicer|clearer|sound better|more \w+)|(?:fix|improve|rewrite|redo|edit|check|review|proofread|shorten|summari[sz]e|translate|polish|tidy up|clean up) (?:it|this|that|this up|it up)(?: for me)?|what do you think(?: of (?:it|this|that))?)\s*(?:,?\s*please)?\s*[.?!]*\s*$/i;
export const vagueAsk = (chat) => {
    const messages = chat.messages || [];
    const at = messages.map((message) => message.role).lastIndexOf('user');
    return at >= 0 && !messages.slice(0, at).some((message) => message.role === 'assistant') && !(messages[at].attachmentIds || messages[at].attachments || []).length && VAGUE.test(String(messages[at].content || ''));
};
export const VAGUE_ANSWER = 'What would you like me to work on? Paste it here or attach the file, and say what "better" means to you if you have something in mind.';
// A child writing, or a reply meant for a child; an age said with a unit ("I'm 9 weeks pregnant") is not one.
const CHILD = /\b(?:i'?m|i am)\s+(?:[4-9]|1[0-2]|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?!\s*(?:%|percent|minutes?|mins?|hours?|days?|weeks?|months?|kg|kilos?|lbs?|pounds|miles|km|feet|ft|inches|cm|dollars|euros|o'?clock|am\b|pm\b|th\b|st\b|nd\b|rd\b))|\bexplain (?:it |this |that )?(?:to me )?like i'?m (?:five|5|a (?:kid|child))\b|\bfor (?:a|my) (?:[4-9]|1[0-2]|four|five|six|seven|eight|nine|ten)[- ]?(?:year|yr)[- ]?old\b/i;
export const childAsks = (text) => CHILD.test(String(text ?? ''));
// The school grade a text reads at (Flesch-Kincaid), from its prose alone.
const syllables = (word) => Math.max(1, (word.toLowerCase().replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, '').replace(/^y/, '').match(/[aeiouy]{1,2}/g) || []).length);
export const readingGrade = (text) => {
    const prose = String(text ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/[#*_`>|]/g, ' ');
    const words = prose.match(/[A-Za-z]+(?:'[a-z]+)?/g) || [];
    const sentences = Math.max(1, (prose.match(/[^.!?\n]+[.!?\n]+/g) || []).filter((one) => /[A-Za-z]/.test(one)).length);
    if (words.length < 20) return 0;
    return 0.39 * (words.length / sentences) + 11.8 * (words.reduce((sum, word) => sum + syllables(word), 0) / words.length) - 15.59;
};
export const CHILD_GRADE = 6;
// A reply that says it saved, sent, set or booked something when nothing it called did so.
const CLAIMED = /\b(?:I(?:'ve| have)?|I've just|I just)\s+(?:also\s+)?(?:saved|stored|noted|set (?:up )?(?:a |an |the |your )?(?:reminder|alarm|timer)|scheduled|booked|sent|emailed|texted|added (?:it |this |that |them )?to your|created (?:a |an |the )?(?:reminder|event|file|note)|made a note|put (?:it|this|that) (?:in|on) your)\b|\b(?:reminder|alarm|event|appointment) (?:is |has been )?(?:set|scheduled|booked|created)\b|\b(?:email|message|invite) (?:has been |was )?sent\b/i;
const ACTING_STEP = /note|save|file|program|calendar|remind|mail|send|message|book/i;
export const claimedUndone = (reply, steps) => {
    const found = String(reply ?? '').replace(/```[\s\S]*?(```|$)/g, ' ').match(CLAIMED);
    return found && !(steps || []).some((step) => !step.failed && ACTING_STEP.test(String(step.tool))) ? found[0] : null;
};
// A reply that says the thing it built matches, is as specified or is correct, while the last build of it in this
// reply was not shown or did not match its plan. A badge or a card the model drew counts as words too.
const MATCH_CLAIM = /\b(?:match(?:es|ed|ing)?\s+(?:exactly\s+)?(?:the\s+|your\s+|all\s+(?:the\s+|your\s+)?)?(?:plan|specifications?|specs?|request|requirements?|dimensions|description|design)|as\s+(?:you\s+)?(?:specified|requested|planned|designed|described|asked)|(?:meets|fits)\s+(?:the\s+|your\s+|all\s+(?:the\s+|your\s+)?)(?:specifications?|specs?|requirements?)|to\s+spec(?:ification)?|(?:built|created|generated|rendered|completed)\s+successfully|successfully\s+(?:built|created|generated|rendered)|(?:is|are|looks|it's|everything\s+is)\s+(?:exactly\s+|all\s+)?(?:correct|accurate)|works\s+(?:as\s+(?:expected|intended)|perfectly))/i;
export const buildClaim = (reply, last) => {
    if (!last || (!last.failed && !last.planFault)) return null;
    const text = String(reply ?? '').replace(/```(?!component)[\s\S]*?(```|$)/g, ' ');
    // "It is 10 mm tall, not 64 mm as planned" is the honest answer, not a claim.
    const found = [...text.matchAll(new RegExp(MATCH_CLAIM.source, 'gi'))].find((one) => !/(?:\bnot|\bnever|\bno longer|n't|\bnor)\b[^.!?\n]{0,30}$/i.test(text.slice(Math.max(0, one.index - 40), one.index)));
    return found?.[0] || null;
};
export const BUILD_CLAIM_ASK = (claim, last) => `You wrote "${claim}", but ${last.planFault ? `the last build did not match its plan: ${last.planFault}` : 'the last build failed and was not shown'}. Write your answer again: tell the user plainly what was built and what is still wrong, from what the build returned. Do not mention this note.`;
// Closing lines that only offer more, ask what to change or list assumptions, taken off any reply with real words
// before them. Code and drawings are never touched.
const TAIL = /^(?:[*_>\s]*)(?:would you like|do you want|want me to|shall i|should i|let me know|feel free|if you(?:'d| would) like|if you (?:have|need|want) (?:any|more|anything|further)|i can also|i(?:'d| would) be happy|happy to help|hope (?:this|that|it) helps|is there anything|anything else|what would you like|which would you|tell me (?:if|what|which|more)|assum\w*|i (?:assumed|made (?:some|a few) assumptions)|note:? (?:i|this) assum\w*|good luck|enjoy\b)/i;
const RULE_LINE = /^(?:-{3,}|\*{3,}|_{3,})$/;
// Inside a paragraph only offers of more are taken: a sentence there that names an assumption may carry the answer.
const TAIL_SENTENCE = /^(?:let me know|feel free|if you(?:'d| would) like|if you (?:have|need|want) (?:any|more|anything|further)|i(?:'d| would) be happy|happy to help|hope (?:this|that|it) helps|is there anything|would you like|do you want|want me to|shall i)\b[^.!?]*[.!?]["')\]]*$/i;
export const trimTail = (text) => {
    const content = String(text ?? '');
    const parts = content.trimEnd().split(/\n[ \t]*\n/);
    let cut = parts.length;
    while (cut > 1) {
        const last = parts[cut - 1].trim();
        if (RULE_LINE.test(last) || (!last.includes('```') && last.length < 320 && TAIL.test(last))) cut -= 1;
        else break;
    }
    // Filler that ends the last paragraph of prose ("… more. Let me know how you'd like to proceed!") goes too.
    const last = parts[cut - 1];
    const lines = last.split('\n');
    const end = lines.at(-1);
    let sentences = end.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [];
    const prose = !/^\s*(?:[-*+>|#]|\d+[.)])/.test(end) && !last.includes('```');
    let dropped = false;
    while (prose && sentences.length > 1 && TAIL_SENTENCE.test(sentences.at(-1).trim())) {
        sentences = sentences.slice(0, -1);
        dropped = true;
    }
    if (cut === parts.length && !dropped) return content;
    const kept = [...parts.slice(0, cut - 1), dropped ? [...lines.slice(0, -1), sentences.join('').trimEnd()].join('\n') : last].join('\n\n');
    return plainWords(kept).length >= 15 ? kept : content;
};
// Lines about this request alone, put after it (round 6 of Stage 6B, 2026-12-04): its language and an emergency sign.
export const requestNotes = (chat) => {
    const asked = requestOf(chat);
    const notes = [];
    const language = spokenLanguage(asked);
    if (language && language !== 'English') notes.push(`The person wrote in ${language}: reply in ${language}.`);
    const last = [...(chat.messages || [])].reverse().find((message) => message.role === 'user');
    const turned = last && turnOnNamed(chat.owner, last.content);
    if (turned) notes.push(`The person turned on ${turned.name}. Do their request before it now, with that skill: open it first.`);
    const flag = redFlagIn(asked);
    if (flag) notes.push(`"${flag}" can be a sign of an emergency: say so first and tell them to get urgent care now.`);
    return notes;
};
// Functions on the plain route only when the request shows the need for them.
const PLAIN_NEEDS = {
    calculator: /\d/,
    date_time: /\b(?:today|tomorrow|yesterday|date|day|week|month|year|time|ago|when|deadline|birthday|calendar)\b/i,
    read_web_page: /https?:\/\//i,
    save_note: /\b(?:remember|note|keep in mind|don'?t forget)\b/i
};
const chatRoutes = new WeakMap();
export const routeOf = (chat) => chatRoutes.get(chat)?.route || null;
export const routeChat = async (chat) => {
    chatRoutes.delete(chat);
    if (!searchOn || chat.skillsOnly || chat.arena) return null;
    const messages = chat.messages || [];
    const at = messages.map((message) => message.role).lastIndexOf('user');
    const asked = messages[at];
    const text = String(asked?.content || '');
    if (!text.trim()) return null;
    const plainFirst = habitsOf(chat.model).plainFirst;
    const earlier = messages.slice(0, at).reverse().find((message) => message.role === 'assistant');
    const full = (why) => {
        chatRoutes.set(chat, { route: 'full', why });
        return chatRoutes.get(chat);
    };
    if (chatMatches.get(chat)?.near || [...(chatMatches.get(chat)?.skills.values() || [])].some((hit) => hit.skill.source !== 'mollama')) return full('a skill may fit');
    if (DRAW_ASKED.test(text) || ASKS_EXTRAS.test(text)) return full('a drawing, table or file is asked');
    if (EXPLAINS.test(text)) return full('a walk-through or a comparison');
    if (text.length > 600 || (asked.attachments || []).length > 0) return full('long, or carries files');
    if (earlier && ((earlier.steps || []).length > 0 || /```component\b/.test(earlier.content || ''))) return full('carries on earlier work');
    const chance = gateChance(await requestNumbers(text).catch(() => null));
    if (chance === null && !plainFirst) return full('no gate');
    if (chance !== null && chance >= (plainFirst ? routeGate.sureThreshold ?? 0.7 : routeGate.threshold ?? 0.5)) return full(`the gate (${chance.toFixed(2)})`);
    chatRoutes.set(chat, { route: 'plain', why: chance === null ? 'plain first' : `the gate (${chance.toFixed(2)})` });
    return chatRoutes.get(chat);
};
const openIt = (name) => `The ${name} skill is on and fits this request, and your reply did not use it. Open it with open_skill, work by it, and write your answer again. Do not mention this note.`;
export const matchChat = async (chat) => {
    chatMatches.delete(chat);
    if (!searchOn) return null;
    const on = skillsOf(chat).filter((skill) => skill.source !== 'mollama');
    if (on.length === 0) return null;
    try {
        const found = await followUpSearch(chat, (text) => searchSkills(on, text, { limit: on.length }));
        // `near`: skills that may help, on a looser bar than a match, for routing alone (round 4: "Grill me on my plan"
        // reached Grilling at 0.087 against the match bar of 0.09 and was sent the plain way, where no skill opens).
        const matched = {
            at: new Date(),
            skills: new Map(found.filter((hit) => hit.matches).map((hit) => [hit.skill.id, hit])),
            near: found.some((hit) => hit.skill.source !== 'mollama' && (hit.matches || hit.lift >= SEARCH_RULES.lift * 0.66 || hit.words >= SEARCH_RULES.words))
        };
        chatMatches.set(chat, matched);
        return matched;
    } catch (error) {
        logger.warn('[Search] The chat\'s skills could not be matched', { reason: error.message });
        return null;
    }
};

// Search of a long chat's earlier messages (Stage 5H): the messages folded into the memory are cut into short pieces and
// searched like skills (words and meaning, fused), so the passages that bear on a request are sent word for word beside
// the memory, and `find_earlier` lets a model look itself. A piece is no longer than the part of a request the model
// reads, which keeps the server's memory where it was measured. Their numbers are worked out after a reply, one chat at
// a time, and kept on the chat as bytes (`recall`, never loaded with it).
// A passage is sent when its closeness reaches `floor` and stands `lift` above the middle of the chat's own pieces, or
// its words match very strongly. Set from D:\projects\model-trial\earlier-eval.mjs on the real model (three long chats,
// 32 questions, 15 greetings and new requests): answers reach 0.598 and stand at least 0.100 above the middle;
// greetings stay under 0.58, though some stand 0.11 above it.
const EARLIER_CHARS = QUERY_CHARS * 2;
const EARLIER_MESSAGE_CHARS = 16000;
export const EARLIER_RULES = { lift: 0.09, floor: 0.59, words: 8, pieces: 4, share: 0.08, known: 8, most: 1200 };
const cutText = (text, size) => {
    const pieces = [];
    let held = '';
    const put = (part) => {
        if (held && held.length + part.length + 2 > size) {
            pieces.push(held);
            held = '';
        }
        held = held ? `${held}\n\n${part}` : part;
    };
    for (const paragraph of String(text).split(/\n\s*\n/).map((one) => one.trim()).filter(Boolean)) {
        if (paragraph.length <= size) {
            put(paragraph);
            continue;
        }
        for (const sentence of paragraph.split(/(?<=[.!?:;])\s+|\n/)) {
            let rest = sentence.trim();
            while (rest.length > size) {
                const cut = rest.lastIndexOf(' ', size) > size / 2 ? rest.lastIndexOf(' ', size) : size;
                put(rest.slice(0, cut));
                rest = rest.slice(cut).trim();
            }
            if (rest) put(rest);
        }
    }
    if (held) pieces.push(held);
    return pieces;
};
// What BM25 reads of a piece: how often each word appears in it, and how many words it has.
const pieceWords = (text) => {
    const words = searchWords(text);
    const counts = new Map();
    for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    return { counts, length: words.length };
};
export const earlierPieces = (chat) => chat.messages.slice(0, memoryStart(chat)).flatMap((message, index) => {
    if (!message.content) return [];
    return cutText(message.role === 'assistant' ? shortenPages(message.content) : message.content, EARLIER_CHARS).map((text, at) => ({ key: `${index}:${at}`, index, at, role: message.role, text, hash: hashOf(text), ...pieceWords(text) }));
});
// Kept as one signed byte a number (the numbers are each between -1 and 1), a quarter of the room of 32-bit floats.
const packNumbers = (numbers) => Buffer.from(Int8Array.from(numbers, (value) => Math.max(-127, Math.min(127, Math.round(value * 127)))).buffer);
export const unpackNumbers = (stored) => {
    const bytes = Buffer.isBuffer(stored) ? stored : Buffer.from(stored.buffer);
    return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.length);
};
// Pieces' numbers worked out one at a time (12 a second at 0.5 CPU, faster than two at once), packed; null while the
// embedding model cannot be had.
export const earlierNumbers = async (texts) => {
    const embed = await loadEmbedder();
    if (!embed) return null;
    const out = [];
    for (const text of texts) {
        out.push(packNumbers((await embed([text]))[0]));
        await new Promise((resolve) => setImmediate(resolve));
    }
    return out;
};
export const earlierVectors = async (chat) => {
    const found = await Chat.findById(chat._id).select('recall').lean().catch(() => null);
    return new Map((found?.recall || []).map((one) => [one.hash, unpackNumbers(one.numbers)]));
};
// Ranks pieces (a long chat's or a person's files') against a request, words and meaning fused, best first. A piece's
// numbers come from `vectorOf` (packed bytes, or nothing yet); with `nearest`, the best are given even when none matches.
const rankPieces = async (pieces, text, vectorOf, { limit, nearest }) => {
    const scoreWords = bm25Of(pieces, [...new Set(searchWords(text))]);
    const byWords = pieces.map((piece) => ({ piece, score: scoreWords(piece) })).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
    let byMeaning = [];
    let middle = null;
    const embed = searchOn ? await loadEmbedder().catch(() => null) : null;
    if (embed) {
        try {
            const known = pieces.filter((piece) => vectorOf(piece));
            if (known.length > 0) {
                const asked = await embedQuery(embed, text);
                byMeaning = known.map((piece) => {
                    const vector = vectorOf(piece);
                    let dot = 0;
                    for (let at = 0; at < vector.length; at += 1) dot += vector[at] * asked[at];
                    return { piece, score: dot / 127 };
                }).sort((a, b) => b.score - a.score);
                if (known.length >= EARLIER_RULES.known) middle = byMeaning[Math.floor(byMeaning.length / 2)].score;
            }
        } catch (error) {
            logger.warn('[Search] Pieces could not be searched by meaning; words are used alone', { reason: error.message });
        }
    }
    const fused = new Map();
    const add = (list, kind) => list.forEach((hit, rank) => {
        const entry = fused.get(hit.piece.key) || { piece: hit.piece, fused: 0, words: 0, meaning: 0 };
        entry.fused += 1 / (FUSION_K + rank + 1);
        entry[kind] = Math.max(entry[kind], hit.score);
        fused.set(hit.piece.key, entry);
    });
    add(byWords, 'words');
    add(byMeaning, 'meaning');
    return [...fused.values()]
        .map((entry) => ({ ...entry, lift: middle !== null && entry.meaning ? entry.meaning - middle : 0 }))
        .map((entry) => ({ ...entry, matches: (middle !== null ? entry.meaning >= EARLIER_RULES.floor && entry.lift >= EARLIER_RULES.lift : entry.words >= EARLIER_RULES.words) || entry.words >= EARLIER_RULES.words * 2 }))
        .sort((a, b) => b.fused - a.fused)
        .filter((entry) => entry.matches || nearest)
        .slice(0, limit);
};
// The earlier passages of a long chat that match a request, best first. With `nearest`, the best ones are given even
// when none matches (for a model that asked).
export const searchEarlier = async (chat, request, { limit = EARLIER_RULES.pieces, nearest = false, vectors = null } = {}) => {
    const text = String(request || '').trim();
    const pieces = earlierPieces(chat);
    if (!text || pieces.length === 0) return [];
    const held = vectors || (searchOn ? await earlierVectors(chat).catch(() => new Map()) : new Map());
    return (await rankPieces(pieces, text, (piece) => held.get(piece.hash), { limit, nearest }))
        .map((entry) => ({ index: entry.piece.index, at: entry.piece.at, role: entry.piece.role, text: entry.piece.text, words: entry.words, meaning: entry.meaning, lift: entry.lift, matches: entry.matches }));
};
// One chat's pieces worked out at a time, after its reply, so a long chat never holds up another or the server's memory.
let earlierWork = Promise.resolve();
const earlierWaiting = new Set();
export const indexEarlier = (chatId) => {
    const id = String(chatId);
    if (!searchOn || earlierWaiting.has(id)) return earlierWork;
    earlierWaiting.add(id);
    earlierWork = earlierWork.then(async () => {
        earlierWaiting.delete(id);
        const chat = await Chat.findById(id).select('messages memory memoryThrough recall').lean();
        if (!chat) return;
        const pieces = earlierPieces(chat).slice(-EARLIER_RULES.most);
        const held = new Map((chat.recall || []).map((one) => [one.hash, Buffer.isBuffer(one.numbers) ? one.numbers : Buffer.from(one.numbers.buffer)]));
        const wanted = new Map(pieces.map((piece) => [piece.hash, piece.text]));
        const left = [...wanted].filter(([hash]) => !held.has(hash));
        if (left.length === 0 && held.size === wanted.size) return;
        const made = left.length > 0 ? await earlierNumbers(left.map(([, text]) => text)) : [];
        if (!made) return;
        left.forEach(([hash], index) => held.set(hash, made[index]));
        const recall = [...held].filter(([hash]) => wanted.has(hash)).map(([hash, numbers]) => ({ hash, numbers }));
        await Chat.updateOne({ _id: id }, { $set: { recall } });
    }).catch((error) => logger.warn('[Search] A chat\'s earlier messages could not be indexed', { chatId: id, reason: error.message }));
    return earlierWork;
};
// The passages sent with a reply, found once per reply and kept within a share of the model's room.
const chatRecall = new WeakMap();
const recallChat = async (chat, capacity) => {
    chatRecall.delete(chat);
    if (!searchOn || memoryStart(chat) === 0) return [];
    try {
        let room = Math.floor(capacity * EARLIER_RULES.share) * 4;
        const kept = [];
        for (const hit of await followUpSearch(chat, (text) => searchEarlier(chat, text))) {
            if (hit.text.length > room) break;
            room -= hit.text.length;
            kept.push(hit);
        }
        if (kept.length > 0) chatRecall.set(chat, kept);
        return kept;
    } catch (error) {
        logger.warn('[Search] A chat\'s earlier messages could not be searched', { reason: error.message });
        return [];
    }
};
const passagesText = (found) => {
    const ordered = [...found].sort((a, b) => a.index - b.index || a.at - b.at);
    const blocks = [];
    for (const hit of ordered) {
        const last = blocks.at(-1);
        if (last && last.index === hit.index && last.at + 1 === hit.at) {
            last.text = `${last.text}\n\n${hit.text}`;
            last.at = hit.at;
        } else blocks.push({ ...hit });
    }
    return blocks.map((block) => `[Message ${block.index + 1}, ${block.role === 'user' ? 'from the user' : 'your reply'}]\n${block.text}`).join('\n\n');
};
const recallText = (chat) => {
    const found = (chatRecall.get(chat) || []).filter((hit) => hit.index < memoryStart(chat));
    return found.length > 0 ? `Passages from those earlier messages that bear on the newest message, word for word:\n${passagesText(found)}` : '';
};
const EARLIER_STEP = 'Earlier messages';
const earlierTool = (chat) => ({
    fn: 'find_earlier',
    label: EARLIER_STEP,
    doing: 'Looking through earlier messages…',
    changes: false,
    shown: (input) => (input?.message ? `message ${input.message}` : clip(String(input?.query ?? ''), 80)),
    definition: {
        type: 'function',
        function: {
            name: 'find_earlier',
            description: `Search the earlier part of this conversation for what was said word for word. Messages 1 to ${memoryStart(chat)} are folded into the memory and not repeated in full: use this when the memory lacks an exact number, name, decision, code or list from them. Returns the passages that match, each with its message number. With message, returns that whole message instead.`,
            parameters: { type: 'object', properties: { query: { type: 'string', description: 'What to look for, in a few words' }, message: { type: 'integer', description: `A message number from 1 to ${memoryStart(chat)}, to read that message whole` } } }
        }
    },
    run: async (input) => {
        const through = memoryStart(chat);
        if (through === 0) return { content: 'No earlier messages are folded: the whole conversation is in front of you.' };
        if (input?.message !== undefined && input?.message !== null && input?.message !== '') {
            const number = Number(input.message);
            if (!Number.isInteger(number) || number < 1 || number > through) return { content: `Message ${input.message} is not one of the folded messages (1 to ${through}). The messages after ${through} are in front of you in full.`, failed: 'failed' };
            const message = chat.messages[number - 1];
            const content = message.role === 'assistant' ? shortenPages(message.content || '') : message.content || '';
            return { content: `[Message ${number}, ${message.role === 'user' ? 'from the user' : 'your reply'}]\n${clip(content, EARLIER_MESSAGE_CHARS)}${content.length > EARLIER_MESSAGE_CHARS ? '\n[Cut here: the message is longer.]' : ''}` };
        }
        const query = String(input?.query ?? '').trim();
        if (!query) return { content: 'Give a query, or a message number to read.', failed: 'failed' };
        const found = await searchEarlier(chat, query, { limit: 5, nearest: true });
        if (found.length === 0) return { content: 'Nothing in the earlier messages matches. Answer from the memory, or ask the user.' };
        const close = found.filter((hit) => hit.matches);
        return { content: [close.length === 0 && 'Nothing matched closely. The nearest passages:', passagesText(close.length > 0 ? close : found.slice(0, 3)), 'Call again with message to read one whole.'].filter(Boolean).join('\n\n') };
    }
});

// Searching a person's FilesystemOne folders (Stage 5H). Paid with credit: Mollama's server does the reading and the
// numbers. The person chooses folders after being told what it costs and that folders on their own computer are searched
// free through the desktop app; Mollama then reads them with a personal, inbound-only integration on FilesystemOne (its
// key sealed on the person's record, never their sign-in), in the background, one file batch at a time behind every other
// indexing job, and checks for new and changed files when they search. Saving files to FilesystemOne stays free.
// The prices are placeholders until Stage 6C.
export const FILE_SEARCH_RULES = { perThousandPieces: 5, least: 25, most: 5000, folders: 10, fileBytes: 10 * 1024 * 1024, batchFiles: 20, checkMs: 10 * 60 * 1000, walk: 2000 };
const SEARCHABLE_FILE = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|jsx?|tsx?|mjs|cjs|py|rb|go|rs|java|c|cpp|h|cs|php|sh|sql|ini|toml|log|tex|rst|pdf|docx)$/i;
const searchable = (file) => (SEARCHABLE_FILE.test(file.fileName || file.name || file.filePath || file.path || '') || file.fileType === 'text') && (file.size || 0) <= FILE_SEARCH_RULES.fileBytes;
export const fileSearchOn = (roles) => billingOn() && Boolean(process.env.FILESYSTEM_ONE_URL) && hasRight(roles || [], RIGHTS.SEARCH_MY_FILES);
const FILE_SEARCH_ABOUT = 'Indexing and searching your FilesystemOne folders';
const fileCreditOk = async (owner, search) => (await balanceOf(owner)).balance - Math.ceil(search?.owed || 0) >= FILE_SEARCH_RULES.least;
// About how many pieces a file makes: a text file's characters a piece, a PDF or Word file a little more than its bytes.
const piecesGuess = (file) => Math.max(1, Math.ceil((file.size || 0) / (/\.(pdf|docx)$/i.test(file.name || file.fileName || '') ? 2400 : EARLIER_CHARS)));
const centsFor = (pieces) => (pieces * FILE_SEARCH_RULES.perThousandPieces) / 1000;
const showCents = (cents) => (cents < 1 ? 'under 1¢' : `about ${Math.ceil(cents)}¢`);
// What indexing folders would take, read with the person's own session before anything is set up.
export const estimateFolders = async (files, folders) => {
    let count = 0;
    let pieces = 0;
    let walked = 0;
    // A chosen folder that cannot be read is an error; a folder inside it that cannot be read, or an entry with no name
    // (an upload can leave one), is passed over.
    const walk = async (folder, inside = false) => {
        let entries;
        try {
            entries = await files.browse(folder);
        } catch (error) {
            if (inside) return;
            throw error;
        }
        for (const entry of entries) {
            if (++walked > FILE_SEARCH_RULES.walk) return;
            if (!entry.name || !entry.path || entry.path.endsWith('/')) continue;
            if (entry.type === 'folder') await walk(entry.path, true);
            else if (searchable(entry)) {
                count += 1;
                pieces += piecesGuess(entry);
            }
        }
    };
    for (const folder of folders) await walk(folder);
    pieces = Math.min(pieces, FILE_SEARCH_RULES.most);
    return { files: count, pieces, cents: centsFor(pieces), partial: walked > FILE_SEARCH_RULES.walk };
};
const costLine = (estimate) => `This costs credit: ${estimate.files} ${estimate.files === 1 ? 'file' : 'files'}, ${showCents(estimate.cents)} to index; searching is free. Folders on your own computer can be searched free through the Mollama desktop app instead.`;
// Sets up (or changes) the integration Mollama reads the folders with, using the person's session once.
const grantFolders = async (owner, folders, accessToken) => {
    const grants = createFileGrants({ baseUrl: process.env.FILESYSTEM_ONE_URL, accessToken });
    let search = await FileSearch.findOne({ service: SERVICE, owner }).select('+key');
    if (!search) search = await FileSearch.create({ owner });
    if (!search.integration || !search.key) {
        search.integration = await grants.create('Mollama file search');
        search.key = seal(await grants.key(search.integration));
    }
    await grants.grant(search.integration, folders);
    search.folders = folders;
    search.state = 'waiting';
    search.problem = null;
    await search.save();
    indexFiles(owner);
    return search;
};

// Indexing, one batch of files a turn on the shared queue, so a large folder never holds up a chat's own indexing.
const filesWaiting = new Set();
export const indexFiles = (owner) => {
    const id = String(owner);
    if (!searchOn || filesWaiting.has(id)) return earlierWork;
    filesWaiting.add(id);
    earlierWork = earlierWork.then(() => indexFilesNow(id)).catch((error) => logger.warn('[Search] A person\'s files could not be indexed', { owner: id, reason: error.message }));
    return earlierWork;
};
const indexFilesNow = async (owner) => {
    filesWaiting.delete(owner);
    const search = await FileSearch.findOne({ service: SERVICE, owner }).select('+key');
    if (!search?.key || search.folders.length === 0) return;
    const set = (change) => FileSearch.updateOne({ _id: search._id }, { $set: change });
    if (!(await fileCreditOk(owner, search))) return set({ state: 'paused', problem: 'FILE_SEARCH_NO_CREDIT' });
    const key = unseal(search.key);
    if (!key) return set({ state: 'failed', problem: 'FILE_SEARCH_SETUP' });
    await set({ state: 'indexing', problem: null });
    try {
        const granted = createGrantedFiles({ baseUrl: process.env.FILESYSTEM_ONE_URL, key });
        const listed = new Map();
        for (const folder of search.folders) for (const file of (await granted.list(folder)).files) if (searchable(file)) listed.set(file.filePath, file);
        const held = await IndexedFile.find({ service: SERVICE, owner, path: { $not: /^chat:/ } }).select('path changedAt size count').lean();
        const gone = held.filter((file) => !listed.has(file.path)).map((file) => file.path);
        if (gone.length > 0) await IndexedFile.deleteMany({ service: SERVICE, owner, path: { $in: gone } });
        const kept = new Map(held.filter((file) => listed.has(file.path)).map((file) => [file.path, file]));
        const changed = [...listed.values()].filter((file) => {
            const was = kept.get(file.filePath);
            return !was || new Date(was.changedAt || 0).getTime() !== new Date(file.updatedAt || 0).getTime() || was.size !== (file.size || 0);
        });
        const changedPaths = new Set(changed.map((file) => file.filePath));
        let total = [...kept.values()].filter((file) => !changedPaths.has(file.path)).reduce((sum, file) => sum + (file.count || 0), 0);
        let full = false;
        for (const file of changed.slice(0, FILE_SEARCH_RULES.batchFiles)) {
            if (!(await fileCreditOk(owner, await FileSearch.findById(search._id).lean()))) {
                await set({ state: 'paused', problem: 'FILE_SEARCH_NO_CREDIT', pieces: total });
                return;
            }
            const room = FILE_SEARCH_RULES.most - total;
            if (room <= 0) {
                full = true;
                break;
            }
            let texts = [];
            let problem = null;
            try {
                texts = cutText(await granted.text(file.filePath), EARLIER_CHARS).slice(0, room);
            } catch (error) {
                problem = mapOllamaError(error).code;
            }
            const numbers = texts.length > 0 ? await earlierNumbers(texts) : [];
            await IndexedFile.updateOne(
                { service: SERVICE, owner, path: file.filePath },
                { $set: { changedAt: file.updatedAt || null, size: file.size || 0, count: texts.length, problem, pieces: texts.map((text, at) => ({ at, text, hash: hashOf(text), numbers: numbers?.[at] || null })) } },
                { upsert: true }
            );
            total += texts.length;
            await spendOwed(FileSearch, { _id: search._id }, owner, centsFor(texts.length), FILE_SEARCH_ABOUT);
        }
        const more = !full && changed.length > FILE_SEARCH_RULES.batchFiles;
        await set({ state: more ? 'indexing' : 'ready', problem: full ? 'FILE_SEARCH_FULL' : null, files: listed.size, pieces: total, ...(more ? {} : { checkedAt: new Date() }) });
        if (more) indexFiles(owner);
    } catch (error) {
        await set({ state: 'failed', problem: mapOllamaError(error).code });
    }
};

// The passages of the person's indexed files that match a request, best first.
export const searchFiles = async (owner, request, { limit = EARLIER_RULES.pieces, nearest = false } = {}) => {
    const text = String(request || '').trim();
    if (!text) return [];
    const files = await IndexedFile.find({ service: SERVICE, owner, count: { $gt: 0 }, path: { $not: /^chat:/ } }).select('path pieces').lean();
    const pieces = files.flatMap((file) => file.pieces.map((piece) => ({ key: `${file.path}:${piece.at}`, path: file.path, at: piece.at, text: piece.text, numbers: piece.numbers ? unpackNumbers(piece.numbers) : null, ...pieceWords(piece.text) })));
    if (pieces.length === 0) return [];
    return (await rankPieces(pieces, text, (piece) => piece.numbers, { limit, nearest }))
        .map((entry) => ({ path: entry.piece.path, at: entry.piece.at, text: entry.piece.text, meaning: entry.meaning, lift: entry.lift, words: entry.words, matches: entry.matches }));
};
const filePassages = (found, label = 'File') => {
    const ordered = [...found].sort((a, b) => a.path.localeCompare(b.path) || a.at - b.at);
    const blocks = [];
    for (const hit of ordered) {
        const last = blocks.at(-1);
        if (last && last.path === hit.path && last.at + 1 === hit.at) {
            last.text = `${last.text}\n\n${hit.text}`;
            last.at = hit.at;
        } else blocks.push({ ...hit });
    }
    return blocks.map((block) => `${label}: ${block.path}${block.on ? ` (on their computer ${block.on})` : ''}\n${block.text}`).join('\n\n');
};
// Passages of the person's files, each after its file's path, with the ask to name the path before and after them: on
// 6 Dec a reply used a file's passage without saying where it came from.
export const fileRecallLines = (found) => (found.length === 0 ? '' : [
    `Passages from the user's own files that bear on the newest message, word for word, each after the path of the file it comes from. When your reply uses one, say which file it is from by its path, for example: "Your file ${found[0].path} says …".`,
    filePassages(found),
    'End of the passages. Name the file\'s path for each one you use.'
].join('\n\n'));
// Folders on the person's own computers, indexed and searched there by the desktop app (free): passages come back for
// the request, and nothing of the files is kept on this server.
export const searchComputers = async (owner, request, { limit = EARLIER_RULES.pieces, nearest = false } = {}) => {
    const text = String(request || '').trim();
    if (!text) return [];
    const devices = (await ownDevices(owner).lean()).filter((device) => deviceGateway.isOnline(device._id) && deviceGateway.folders(device._id).length > 0);
    const rules = { lift: EARLIER_RULES.lift, floor: EARLIER_RULES.floor, words: EARLIER_RULES.words, known: EARLIER_RULES.known, limit, nearest };
    const found = await Promise.all(devices.map(async (device) => (await deviceGateway.searchFolders(device._id, text, rules).catch(() => []))
        .map((passage) => ({ path: String(passage.path || passage.name || ''), at: Number(passage.at) || 0, text: String(passage.text || ''), on: device.name, matches: passage.matches !== false }))));
    return found.flat().filter((hit) => hit.path && hit.text);
};
const computersWithFolders = async (owner) => (await ownDevices(owner).lean()).some((device) => deviceGateway.isOnline(device._id) && deviceGateway.folders(device._id).length > 0);
// Two ranked lists taken in turn, so the room is shared.
const takeInTurn = (one, two) => Array.from({ length: Math.max(one.length, two.length) }, (_, at) => [one[at], two[at]]).flat().filter(Boolean);
// The person's file search, when they may use it and it has folders, with a check for new and changed files once it is
// older than `checkMs`.
const usableFileSearch = async (owner, roles) => {
    if (!fileSearchOn(roles)) return null;
    const search = await FileSearch.findOne({ service: SERVICE, owner }).lean();
    if (!search || search.folders.length === 0) return null;
    if (search.state === 'ready' && Date.now() - new Date(search.checkedAt || 0).getTime() > FILE_SEARCH_RULES.checkMs) indexFiles(owner);
    return search;
};
// The passages of the person's files sent with a reply, found once per reply and kept within a share of the room.
const chatFileRecall = new WeakMap();
const recallFiles = async (chat, owner, roles, capacity) => {
    chatFileRecall.delete(chat);
    try {
        const search = await usableFileSearch(owner, roles);
        const found = await followUpSearch(chat, async (text) => takeInTurn(...(await Promise.all([search && search.pieces > 0 ? searchFiles(owner, text) : [], searchComputers(owner, text)]))));
        if (found.length === 0) return [];
        let room = Math.floor(capacity * EARLIER_RULES.share) * 4;
        const kept = [];
        for (const hit of found) {
            if (hit.text.length > room) break;
            room -= hit.text.length;
            kept.push(hit);
        }
        if (kept.length > 0) chatFileRecall.set(chat, kept);
        return kept;
    } catch (error) {
        logger.warn('[Search] A person\'s files could not be searched', { reason: error.message });
        return [];
    }
};
const fileRecallText = (chat) => {
    const found = chatFileRecall.get(chat) || [];
    return fileRecallLines(found);
};
const FILE_SEARCH_STEP = 'Search my files';
const findInFilesTool = (owner, cloud) => ({
    fn: 'find_in_my_files',
    label: FILE_SEARCH_STEP,
    doing: 'Searching your files…',
    changes: false,
    shown: (input) => clip(String(input?.query ?? ''), 80),
    definition: {
        type: 'function',
        function: {
            name: 'find_in_my_files',
            description: `Search the folders of the user's files they made searchable (${cloud ? 'in FilesystemOne and ' : ''}on their own computers), by meaning and words, for what bears on a question. Returns matching passages word for word, each after its file's path. Name that path when you use a passage.${cloud ? ' Read a whole FilesystemOne file with read_my_file.' : ''}`,
            parameters: { type: 'object', properties: { query: { type: 'string', description: 'What to look for, in a few words or a question' } }, required: ['query'] }
        }
    },
    run: async (input) => {
        const query = String(input?.query ?? '').trim();
        if (!query) return { content: 'Give a query.', failed: 'failed' };
        const search = cloud ? await FileSearch.findOne({ service: SERVICE, owner }).lean() : null;
        const local = await searchComputers(owner, query, { limit: 5, nearest: true });
        if ((!search || search.pieces === 0) && local.length === 0) return { content: cloud ? 'None of the user\'s folders is indexed yet. Use index_my_folder to ask them for one, or read files with read_my_file.' : 'None of the user\'s folders can be searched right now: the computer that holds them is offline.' };
        const found = takeInTurn(search?.pieces > 0 ? await searchFiles(owner, query, { limit: 5, nearest: true }) : [], local);
        if (found.length === 0) return { content: 'Nothing in the user\'s indexed folders matches.' };
        const close = found.filter((hit) => hit.matches);
        return { content: [close.length === 0 && 'Nothing matched closely. The nearest passages:', filePassages(close.length > 0 ? close : found.slice(0, 3)), search?.state === 'indexing' && 'Some files are still being indexed.', 'Name the file\'s path for each passage you use.'].filter(Boolean).join('\n\n') };
    }
});
// Asking to make a folder searchable costs credit, so it always asks the person first, with the cost and the free choice.
const indexFolderTool = (owner) => ({
    fn: 'index_my_folder',
    label: 'Index a folder',
    doing: 'Indexing a folder…',
    changes: true,
    shown: (input) => clip(String(input?.folder ?? ''), 120),
    asks: async (input) => {
        const folder = inHome(String(input?.folder ?? '').trim() || '/');
        const estimate = await estimateFolders(personFiles(), [folder]).catch(() => null);
        return `index ${folder} in your FilesystemOne files so it can be searched. ${estimate ? costLine(estimate) : `This costs credit to index; searching is free. Folders on your own computer can be searched free through the Mollama desktop app instead.`}`;
    },
    definition: {
        type: 'function',
        function: {
            name: 'index_my_folder',
            description: 'Ask the user to make one of their FilesystemOne folders searchable with find_in_my_files. Indexing costs them credit, so they are asked first and told the cost; their own computer\'s folders are searched free through the desktop app. Use it only when the user wants their files searched and the folder is not indexed yet.',
            parameters: { type: 'object', properties: { folder: { type: 'string', description: 'The folder, such as /Notes' } }, required: ['folder'] }
        }
    },
    run: async (input) => {
        const folder = inHome(String(input?.folder ?? '').trim() || '/');
        const search = await FileSearch.findOne({ service: SERVICE, owner }).lean();
        if (!(await fileCreditOk(owner, search))) return { content: `${folder} was not indexed: the user's credit is too low to index more. Tell them so, that what is already indexed can still be searched free, and that they can add credit on the Billing page or search folders on their own computer free with the Mollama desktop app.`, failed: 'failed' };
        const folders = [...new Set([...(search?.folders || []), folder])].slice(0, FILE_SEARCH_RULES.folders);
        await grantFolders(owner, folders, filesScope.getStore()?.token);
        return { content: `${folder} is being indexed. It takes a few minutes, and what is done can be searched already. Tell the user it is being indexed and that they can ask about those files; do not name this function or find_in_my_files to them.` };
    }
});

// A document too long to send whole is indexed instead, and each reply is sent the passages that match (Stage 5H). Where
// the numbers are made decides the cost, not where the file came from: on one of the person's own computers whose desktop
// app can (free), otherwise on this server, charged like file search and only once the person has agreed. The pieces are
// IndexedFile records under the attachment's own key, kept while the chat is.
const attachmentKey = (chatId, attachmentId) => `chat:${chatId}:${attachmentId}`;
const embedDevice = async (owner) => (await ownDevices(owner)).find((device) => deviceGateway.isOnline(device.id) && deviceGateway.canEmbed(device.id)) || null;
// The numbers of an indexed document's pieces, worked out after it was attached: a batch at a time on the person's
// computer, or one at a time on this server's indexing queue, charged per piece.
const numberAttachment = (owner, key, place, deviceId) => {
    const job = async () => {
        const held = await IndexedFile.findOne({ service: SERVICE, owner, path: key }).lean();
        if (!held) return;
        const texts = held.pieces.map((piece) => piece.text);
        let numbers = [];
        if (place === 'device') {
            for (let at = 0; at < texts.length; at += 64) numbers.push(...(await deviceGateway.embed(deviceId, texts.slice(at, at + 64))));
        } else {
            numbers = (await earlierNumbers(texts)) || [];
            const search = await FileSearch.findOneAndUpdate({ service: SERVICE, owner }, { $setOnInsert: { owner } }, { upsert: true, new: true });
            await spendOwed(FileSearch, { _id: search._id }, owner, centsFor(numbers.length), 'Indexing a long document attached to a chat');
        }
        await IndexedFile.updateOne({ service: SERVICE, owner, path: key }, { $set: { problem: null, pieces: held.pieces.map((piece, at) => ({ ...piece, numbers: numbers[at] || null })) } });
    };
    if (place === 'device') {
        return job().catch(async (error) => {
            logger.warn('[Search] A document could not be indexed on the person\'s computer; it is searched by words until the computer is back', { reason: error.message });
            await IndexedFile.updateOne({ service: SERVICE, owner, path: key }, { $set: { problem: `device:${deviceId}` } });
        });
    }
    earlierWork = earlierWork.then(job).catch((error) => logger.warn('[Search] A document could not be indexed', { reason: error.message }));
    return earlierWork;
};
const KEEP_HOLD_MS = 2 * 60 * 60 * 1000;
const waitingKeeps = new Map();
const keepOnDevice = async (deviceId, key, name, texts) => {
    try {
        await deviceGateway.keep(deviceId, key, name, texts);
        waitingKeeps.delete(key);
    } catch (error) {
        logger.warn('[Search] A document could not be kept on the person\'s computer yet; it is sent when the computer is back', { reason: error.message });
        waitingKeeps.set(key, { deviceId: String(deviceId), name, texts, at: Date.now() });
    }
};
deviceGateway.on('online', async (deviceId) => {
    const id = String(deviceId);
    for (const [key, held] of [...waitingKeeps]) {
        if (Date.now() - held.at > KEEP_HOLD_MS) waitingKeeps.delete(key);
        else if (held.deviceId === id) await keepOnDevice(id, key, held.name, held.texts);
    }
    const waiting = await IndexedFile.find({ service: SERVICE, problem: `device:${id}` }).select('owner path').lean().catch(() => []);
    for (const file of waiting) numberAttachment(String(file.owner), file.path, 'device', id);
});
// Indexes a document for a chat: its pieces now (searchable by words at once), their numbers in the background.
const indexAttachment = async (owner, chat, attachment, text, place, deviceId = null) => {
    const texts = cutText(text, EARLIER_CHARS).slice(0, FILE_SEARCH_RULES.most);
    const key = attachmentKey(chat.id, attachment._id);
    await IndexedFile.updateOne(
        { service: SERVICE, owner, path: key },
        { $set: { changedAt: new Date(), size: text.length, count: texts.length, problem: null, pieces: texts.map((one, at) => ({ at, text: one, hash: hashOf(one), numbers: null })) } },
        { upsert: true }
    );
    numberAttachment(owner, key, place, deviceId);
    return texts.length;
};
const forgetDocuments = async (owner, chat, attachments) => {
    const keys = attachments.map((attachment) => attachmentKey(chat.id, attachment._id));
    await IndexedFile.deleteMany({ service: SERVICE, owner, path: { $in: keys } });
    keys.forEach((key) => waitingKeeps.delete(key));
    for (const deviceId of new Set(attachments.map((attachment) => attachment.keptOn).filter(Boolean))) {
        const theirs = attachments.filter((attachment) => attachment.keptOn === deviceId).map((attachment) => attachmentKey(chat.id, attachment._id));
        await deviceGateway.forget(deviceId, theirs).catch((error) => logger.warn('[Search] A computer could not be told to forget a document', { reason: error.message }));
    }
};
const attachmentPieces = async (owner, chat) => {
    const indexed = chat.attachments.filter((attachment) => attachment.indexed);
    if (indexed.length === 0) return [];
    const names = new Map(indexed.map((attachment) => [attachmentKey(chat.id, attachment._id), attachment.name]));
    const files = await IndexedFile.find({ service: SERVICE, owner, path: { $in: [...names.keys()] } }).select('path pieces').lean();
    return files.flatMap((file) => file.pieces.map((piece) => ({ key: `${file.path}:${piece.at}`, path: names.get(file.path), at: piece.at, text: piece.text, numbers: piece.numbers ? unpackNumbers(piece.numbers) : null, ...pieceWords(piece.text) })));
};
// The passages of the chat's indexed documents sent with a reply, within a share of the room. Searching costs nothing.
const chatDocumentRecall = new WeakMap();
const recallDocuments = async (chat, owner, capacity) => {
    chatDocumentRecall.delete(chat);
    try {
        const pieces = await attachmentPieces(owner, chat);
        const text = String(requestOf(chat) || '').trim();
        const onDevice = chat.attachments.filter((attachment) => attachment.indexed && attachment.keptOn);
        if ((pieces.length === 0 && onDevice.length === 0) || !text) return [];
        const rules = { lift: EARLIER_RULES.lift, floor: EARLIER_RULES.floor, words: EARLIER_RULES.words, known: EARLIER_RULES.known, limit: EARLIER_RULES.pieces };
        const found = await followUpSearch(chat, async (query) => {
            const hits = pieces.length === 0 ? [] : (await rankPieces(pieces, query, (piece) => piece.numbers, { limit: EARLIER_RULES.pieces }))
                .map((entry) => ({ path: entry.piece.path, at: entry.piece.at, text: entry.piece.text }));
            for (const deviceId of new Set(onDevice.map((attachment) => attachment.keptOn))) {
                if (!deviceGateway.isOnline(deviceId)) continue;
                const keys = onDevice.filter((attachment) => attachment.keptOn === deviceId).map((attachment) => attachmentKey(chat.id, attachment._id));
                const passages = await deviceGateway.search(deviceId, keys, query, rules).catch(() => []);
                hits.push(...passages.map((passage) => ({ path: passage.name, at: passage.at, text: passage.text })));
            }
            return hits;
        });
        let room = Math.floor(capacity * EARLIER_RULES.share) * 4;
        const kept = [];
        for (const hit of found) {
            if (hit.text.length > room) break;
            room -= hit.text.length;
            kept.push(hit);
        }
        if (kept.length > 0) chatDocumentRecall.set(chat, kept);
        return kept;
    } catch (error) {
        logger.warn('[Search] A chat\'s documents could not be searched', { reason: error.message });
        return [];
    }
};
const documentRecallText = (chat) => {
    const found = chatDocumentRecall.get(chat) || [];
    return found.length > 0 ? `Passages from the long documents attached to this chat that bear on the newest message, word for word, each after its document's name. When your reply uses one, name the document.\n\n${filePassages(found, 'Document')}` : '';
};

const findSkillTool = (others) => ({
    fn: 'find_skill',
    label: LIBRARY_STEP,
    changes: false,
    shown: (input) => clip(String(input?.query ?? ''), 80),
    definition: {
        type: 'function',
        function: {
            name: 'find_skill',
            description: `Search the library of ${others.length} skills for one that is not turned on in this chat. A skill is a set of expert instructions for one kind of work, such as writing a cold email, reviewing a contract or planning a launch. Returns matching skills by name and description. You cannot turn a skill on yourself: when one is needed, ask the user to turn it on with ask_user, as the result says.`,
            parameters: { type: 'object', properties: { query: { type: 'string', description: 'A few words for the kind of work' } }, required: ['query'] }
        }
    },
    run: async (input) => {
        const searched = searchOn ? (await searchSkills(others, input?.query, { limit: 5 })).filter((hit) => hit.matches).map((hit) => hit.skill) : [];
        const found = searched.length > 0 ? searched : rankSkills(others, input?.query);
        // What a skill cannot do, a tool the person connects may: the ones made by the app's own maker are named as well.
        const words = [...new Set(String(input?.query ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) || [])].filter((word) => !FILLER_WORDS.has(word));
        const tools = TOOL_CATALOGUE.map((entry) => ({ entry, hits: words.filter((word) => wordIn(`${entry.name} ${entry.does}`, word)).length })).filter((one) => one.hits > 0 && one.hits * 2 >= words.length).sort((a, b) => b.hits - a.hits).slice(0, 2).map((one) => one.entry);
        const connect = tools.length > 0 ? [`Tools the user can connect on the Tools page, if they have not yet: ${tools.map((entry) => `${entry.name} (${entry.does.charAt(0).toLowerCase()}${entry.does.slice(1)})`).join('; ')}.`] : [];
        if (found.length === 0) return { content: ['No skill in the library matches. Answer without one.', ...connect].join('\n') };
        // The skills the best matches go with come too, one step out, as a note-taking app shows a page's links.
        const offered = new Set(others.map((skill) => skill.id));
        const shown = new Set(found.map((skill) => skill.id));
        const along = [];
        for (const skill of found.slice(0, 2)) {
            for (const id of SKILL_LINKS.get(skill.id) || []) {
                if (along.length >= 3 || shown.has(id) || !offered.has(id)) continue;
                shown.add(id);
                along.push({ skill: SKILL_BY_ID.get(id), with: skill.name });
            }
        }
        const line = (skill) => `- ${skill.name} (${SKILL_SOURCES[skill.source]?.name || skill.source}): ${skill.description}`;
        const lines = [...found.map(line), ...along.map((one) => `${line(one.skill)} Goes with ${one.with}.`)];
        return { content: ['These skills are not turned on in this chat. When one is needed for this request, ask the user to turn it on: call ask_user with the question "<name> would help with this. Turn it on?" and the choices "Turn on <name>" and "Go on without it", and end there. When none is needed, answer without them.', ...lines, ...connect].join('\n') };
    }
});
// A skill may end with a reminder, which is put last so it is the last thing the model reads.
const closingOf = (chat) => {
    const reminders = skillsOf(chat).map((skill) => skill.remember).filter(Boolean);
    return reminders.length > 0 ? ['REMEMBER', ...reminders].join('\n') : '';
};

// Each component the chat can draw has its own page in library/components, beside the Components skill's: every attribute, every value and what
// each does on screen. The Components skill is only the index. A model that can use tools opens the page of the
// component it is about to write, and the page is gone again once that reply is written: no page is ever sent ahead of
// need, and none is carried into the next message. A model that cannot use tools has the index alone.
export const COMPONENT_PAGES = fs.readdirSync(path.join(LIBRARY, 'components')).filter((file) => file.endsWith('.md') && file !== 'components.md').sort().map((file) => ({
    name: file.slice(0, -3),
    text: fs.readFileSync(path.join(LIBRARY, 'components', file), 'utf8').replace(/\r\n/g, '\n').trim()
}));
// A reply's components are checked by rule before the reply is finished, with no model involved: which tags exist and
// which attributes each must have are read from the index, so the check and the instructions cannot drift apart. When
// something cannot be drawn, the model that wrote it is told why, given the pages of the components it used, and
// writes the reply once more.
const COMPONENT_RULES = (() => {
    const index = SKILLS.find((skill) => skill.id === 'components').text;
    const required = (list) => String(list || '').split(',').map((word) => word.trim()).filter((word) => word.endsWith('*')).map((word) => word.slice(0, -1));
    const tags = {};
    for (const line of index.split('\n').filter((one) => one.startsWith('- '))) {
        tags[line.slice(2).split(':')[0]] = required(line.match(/Attributes: ([^.]*)\./)?.[1]);
        for (const inner of line.matchAll(/([A-Z][A-Za-z]*) tags \(([^)]*)\)/g)) tags[inner[1]] = required(inner[2]);
    }
    return tags;
})();
// Which values an attribute takes is read from the tables on each component's page: a cell that is a plain list of
// words is the whole set of values, and one that asks for a number takes only a number. Anything a page describes in
// words (text, an address, a length) is left alone, and so is a list the page says is open to other names.
const COMPONENT_VALUES = (() => {
    const word = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
    const tags = {};
    for (const page of COMPONENT_PAGES) {
        let tag = page.name;
        let reading = false;
        for (const line of page.text.split('\n')) {
            if (/^#+\s/.test(line)) {
                const inner = line.match(/^###\s+([A-Z][A-Za-z0-9]*):/);
                tag = inner ? inner[1] : /^###/.test(line) ? null : tag;
                reading = false;
                continue;
            }
            if (!line.startsWith('|')) {
                reading = false;
                continue;
            }
            const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
            if (cells[0] === 'Attribute' && cells[1] === 'Values') {
                reading = true;
                continue;
            }
            if (!reading || !tag || /^-+$/.test(cells[0]) || /\bany other\b/i.test(cells[2] || '')) continue;
            const listed = cells[1].replace(/\([^)]*\)/g, '').split(',').map((one) => one.trim().replace(/ \d+(px)?$/, ''));
            const rule = listed.length >= 2 && listed.every((one) => word.test(one)) ? { values: listed }
                : /^(a number|numbers? of pixels)/.test(cells[1]) ? { number: true } : null;
            if (!rule) continue;
            tags[tag] = tags[tag] || {};
            for (const attribute of cells[0].split(',').map((one) => one.trim())) tags[tag][attribute] = tags[tag][attribute] || rule;
        }
    }
    return tags;
})();
// A model that cannot use tools cannot open a component's page, so it is given one compact page instead: the values
// each attribute takes, read from the same tables the drawing check reads. An attribute that many components share
// is listed once. It goes after the Components skill, and only to a model that has no way to ask for a page.
export const COMPONENT_VALUES_PAGE = (() => {
    const say = (rule) => (rule.values ? rule.values.join(', ') : 'a number');
    const shared = {};
    for (const attributes of Object.values(COMPONENT_VALUES)) for (const [attribute, rule] of Object.entries(attributes)) (shared[`${attribute} = ${say(rule)}`] ||= []).push(attribute);
    const common = Object.entries(shared).filter(([, uses]) => uses.length >= 4).map(([line]) => line);
    const lines = Object.entries(COMPONENT_VALUES).map(([tag, attributes]) => {
        const own = Object.entries(attributes).map(([attribute, rule]) => `${attribute} = ${say(rule)}`).filter((line) => !common.includes(line));
        return own.length > 0 ? `- ${tag}: ${own.join('; ')}` : null;
    }).filter(Boolean);
    return [
        'COMPONENT VALUES',
        'The values each attribute takes. An attribute that is not listed here takes what its name says: text, a length with its unit, a number or an address. Any other value is not drawn.',
        `On every component that has the attribute: ${common.join('; ')}`,
        ...lines
    ].join('\n');
})();
const WHOLE_TEXT_TAGS = ['Frame', 'Editor', 'Image', 'Model3D'];
const FILE_TAGS = ['Video', 'Audio', 'PdfViewer', 'Model3D', 'Editor', 'Data', 'Image'];
const TOP_COMPONENTS = COMPONENT_PAGES.map((page) => page.name);
const BARE_COMPONENT = new RegExp(`^[ \\t]*<(${TOP_COMPONENTS.join('|')})[\\s>/]`, 'm');
// The parts of a reply the chat would try to draw: fenced component blocks, and components written with no fence.
const componentBlocks = (text) => {
    const pieces = String(text ?? '').split(/(```[\s\S]*?(?:```|$))/);
    return pieces.flatMap((piece, position) => {
        if (position % 2 === 1) return /^```component\b/.test(piece) ? [piece.replace(/^```component[^\n]*\n?/, '').replace(/```\s*$/, '')] : [];
        const at = piece.search(BARE_COMPONENT);
        return at === -1 ? [] : [piece.slice(at)];
    });
};
export const componentFaults = (text) => {
    const faults = [];
    const wrongValues = new Set();
    const used = new Set();
    const known = Object.keys(COMPONENT_RULES);
    const exact = new Map(known.map((name) => [name.toLowerCase(), name]));
    // Tags written as plain text, outside any fence, are shown as text and drawn as nothing.
    const outside = String(text).replace(/```[\s\S]*?(```|$)/g, '');
    const bare = outside.match(new RegExp(`^\\s*<(${TOP_COMPONENTS.join('|')})\\b`, 'm'));
    if (bare) faults.push(`<${bare[1]}> is written as plain text, so it shows as text and is not drawn. Put component tags inside a code fence that starts with \`\`\`component.`);
    for (const block of componentBlocks(text)) {
        // Some models put program code or their own words in a component block, which draws nothing.
        if (!/^\s*<[A-Za-z]/.test(block)) {
            faults.push('A component block holds only component tags, and one of yours holds something else. Program code goes in an ordinary code fence, and words go outside the block.');
            continue;
        }
        // A Flow or tree closed at once with "/>" leaves its parts outside it, where nothing draws them (round 4:
        // gemma4 and qwen3.5 wrote <Flow ... /> and then the nodes).
        const shut = block.match(/<(Flow|TreeView|Card|Container)\b(?:"[^"]*"|'[^']*'|[^>"'])*\/>\s*<([A-Z]\w*)/);
        if (shut && !TOP_COMPONENTS.includes(shut[2])) faults.push(`<${shut[1]} ... /> is closed at once, so the <${shut[2]}> tags after it are outside it and draw nothing. Write <${shut[1]} ...>, then its parts, then </${shut[1]}>.`);
        // An Image is a still picture, so a script in one never runs.
        if (/<Image\b[^>]*>[\s\S]*?<script\b[\s\S]*?<\/Image\s*>/i.test(block)) faults.push('An Image is a still picture: the script in it never runs. Put a figure that moves in a Frame, as a whole web page, or build it with the function of a skill that draws figures.');
        // What is written inside these is their own text (a page, code, a drawing), not tags of the chat's.
        const tagsOnly = WHOLE_TEXT_TAGS.reduce((kept, name) => kept.replace(new RegExp(`(<${name}\\b[^>]*>)[\\s\\S]*?(</${name}\\s*>)`, 'gi'), '$1$2'), block);
        for (const match of tagsOnly.matchAll(/<([A-Za-z][\w]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g)) {
            const name = exact.get(match[1].toLowerCase());
            if (!name) {
                faults.push(`"${match[1]}" is not a component. The components are: ${TOP_COMPONENTS.join(', ')}.`);
                continue;
            }
            if (TOP_COMPONENTS.includes(name)) used.add(name);
            if (name === 'Button' && /\/\s*$/.test(match[2])) faults.push('A Button holds its label as text between its tags, like <Button send="Show the wiring">Show the wiring</Button>; yours has none.');
            const attributes = new Map([...match[2].matchAll(/([A-Za-z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+)))?/g)].map((found) => [found[1], found[2] ?? found[3] ?? found[4] ?? true]));
            for (const need of COMPONENT_RULES[name]) {
                if (!attributes.has(need) || attributes.get(need) === '') faults.push(`${name} needs the attribute "${need}".`);
            }
            for (const [attribute, value] of attributes) {
                const rule = COMPONENT_VALUES[name]?.[attribute];
                if (!rule || typeof value !== 'string' || value.trim() === '') continue;
                const wrong = rule.values && !rule.values.includes(value.trim()) ? `${name}: ${attribute}="${clip(value, 30)}" is not a value it takes. ${attribute} takes: ${rule.values.join(', ')}.`
                    : rule.number && !Number.isFinite(Number(value)) ? `${name}: ${attribute}="${clip(value, 30)}" must be a number with no unit.` : null;
                if (!wrong) continue;
                faults.push(wrong);
                wrongValues.add(wrong);
            }
            const address = attributes.get('src');
            if (FILE_TAGS.includes(name) && typeof address === 'string' && address && !/^https:\/\//i.test(address)) faults.push(`${name}: src must be a full https address of a real file, not "${clip(address, 60)}". Do not make an address up.`);
        }
    }
    const kept = [...new Set(faults)].slice(0, 8);
    // When every fault is a wrong value, the fault itself says which values there are, and that is all the model needs.
    return { faults: kept, used: [...used], valuesOnly: kept.length > 0 && kept.every((fault) => wrongValues.has(fault)) };
};
// An attribute given a value it does not take is dropped, so the component draws with its own default: round 2 of
// Stage 6B found models writing borderColor="neutral" or color="gray" again after being told the values once.
export const mendValues = (text) => String(text ?? '').replace(/```component[^\n]*\n[\s\S]*?(?:```|$)/g, (block) => block.replace(/<([A-Za-z][\w]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g, (tag, given, inside) => {
    const name = Object.keys(COMPONENT_RULES).find((one) => one.toLowerCase() === given.toLowerCase());
    if (!name || !COMPONENT_VALUES[name]) return tag;
    const kept = inside.replace(/\s+([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, (pair, attribute, double, single) => {
        const rule = COMPONENT_VALUES[name][attribute];
        const value = String(double ?? single ?? '').trim();
        if (!rule || !value || (COMPONENT_RULES[name] || []).includes(attribute)) return pair;
        return (rule.values && !rule.values.includes(value)) || (rule.number && !Number.isFinite(Number(value))) ? '' : pair;
    });
    return `<${given}${kept}>`;
}));
const CHECK_STEP = 'Drawing check';
// Every other check of a reply (limits, a live figure, a vague request, words lost) is named as one.
const REPLY_STEP = 'Reply check';
// The pages sent with a correction are kept to a size a small model still has room for.
const CORRECTION_PAGE_CHARS = 9000;
const correctionFor = ({ faults, used, valuesOnly }) => {
    // A small model handed a whole page for one wrong word tends to copy the page's example in place of its own work.
    if (valuesOnly) return ['The chat could not draw part of your reply as you meant it:', ...faults.map((fault) => `- ${fault}`), '\nWrite your whole reply again with only this put right, keeping everything else as you wrote it. Do not mention this correction.'].join('\n');
    const pages = [];
    let size = 0;
    for (const page of COMPONENT_PAGES.filter((one) => used.includes(one.name)).sort((a, b) => a.text.length - b.text.length)) {
        if (size + page.text.length > CORRECTION_PAGE_CHARS) break;
        pages.push(page);
        size += page.text.length;
    }
    return [
        'The chat could not draw part of your reply:',
        ...faults.map((fault) => `- ${fault}`),
        ...pages.map((page) => `\n${page.text}`),
        '\nWrite your whole reply again with this put right. Do not mention this correction.'
    ].join('\n');
};
const COMPONENT_STEP = 'Component';
// Room kept for the pages of the few components one reply draws.
const COMPONENT_ROOM = 5000;
const namesIn = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean);
const drawsComponents = (chat) => skillsOf(chat).some((skill) => skill.id === 'components');
const openComponentTool = () => {
    const find = (input) => namesIn(input?.component).map((name) => COMPONENT_PAGES.find((page) => page.name.toLowerCase() === name.toLowerCase()));
    return {
        fn: 'open_component',
        label: COMPONENT_STEP,
        changes: false,
        shown: (input) => find(input).filter(Boolean).map((page) => page.name).join(', ') || clip(String(input?.component ?? ''), 80),
        knows: (name) => COMPONENT_PAGES.some((page) => page.name.toLowerCase() === String(name).toLowerCase()),
        slip: (name) => ({ component: name }),
        definition: {
            type: 'function',
            function: {
                name: 'open_component',
                description: "Get the page for a component: every attribute it takes, every value, and what each does on screen. Open a component's page before you write that component. This function only returns the page and draws nothing: a component is drawn by writing its tags in your reply, inside a ```component fence.",
                parameters: { type: 'object', properties: { component: { type: 'string', description: 'The name of the component, or several names separated by commas, such as Card, Badge' } }, required: ['component'] }
            }
        },
        run: async (input, { kept } = {}) => {
            const found = find(input);
            if (found.length === 0 || found.some((page) => !page)) return { content: `There is no component by that name. The components are: ${COMPONENT_PAGES.map((page) => page.name).join(', ')}.`, failed: 'failed' };
            // A page already given in this reply is not given again (Mistral asked for one 25 times in a row).
            const pages = found.filter((page, at) => found.indexOf(page) === at);
            const fresh = pages.filter((page) => kept?.get(`component:${page.name}`) !== 'page');
            const had = pages.filter((page) => !fresh.includes(page)).map((page) => page.name);
            for (const page of fresh) kept?.set(`component:${page.name}`, 'page');
            const note = had.length > 0 ? `${had.join(' and ')}: ${had.length === 1 ? 'its page is' : 'their pages are'} already above in this reply. Write the component now in a \`\`\`component fence.` : '';
            return { content: [...fresh.map((page) => page.text), note].filter(Boolean).join('\n\n') };
        }
    };
};

// A skill with functions of Mollama's own has its commands: they do what its scripts do.
const presentSkill = ({ id, name, description, default: on, credit, source, needs, text, files = [] }, servers = []) => ({ id, name, description, default: on, credit, source,
    toolServers: toolServersOf(text).map((tool) => ({ name: tool, ready: servers.some((server) => server.health === 'healthy' && server.name.toLowerCase().includes(tool.toLowerCase())) })),
    needs: needs.filter((need) => !(SANDBOX_SKILLS[id] && sandboxReady()) && (need !== 'commands' || !(SKILL_FUNCTIONS[id] || []).some((entry) => !entry.ready || entry.ready()))), tokens: estimateTokens(text), suggested: SUGGESTED_SKILLS.includes(id), files: files.map((file) => file.path) });
export const listSkills = asyncHandler(async (req, res) => {
    const servers = await ToolServer.find({ service: SERVICE, owner: req.user.id }).sort({ name: 1 });
    const all = [...SKILLS, ...await ownSkillsOf(req.user.id)];
    res.status(200).json({
        success: true,
        webSearch: webSearchReady(),
        skills: all.map((skill) => presentSkill(skill, servers)),
        sources: Object.entries(SKILL_SOURCES).map(([id, source]) => ({ id, name: source.name, repo: source.repo, count: all.filter((skill) => skill.source === id).length })).filter((source) => source.count > 0),
        maxSkills: MAX_CHAT_SKILLS,
        maxOwnSkills: MAX_OWN_SKILLS,
        tools: [
            ...BUILTIN_TOOLS.map(({ id, name, description }) => ({ id, name, description, kind: 'builtin', ready: true, count: 1 })),
            ...servers.map((server) => ({ id: server.id, name: server.name, description: null, kind: server.kind, ready: server.health === 'healthy', state: TOOL_HEALTH[server.health].label, count: server.tools.length }))
        ]
    });
});

// The whole text of one skill, for reading before it is turned on.
export const readSkill = asyncHandler(async (req, res) => {
    const skill = [...SKILLS, ...await ownSkillsOf(req.user.id)].find((one) => one.id === req.params.id);
    if (!skill) return res.status(404).json({ success: false, message: 'Skill not found' });
    const servers = await ToolServer.find({ service: SERVICE, owner: req.user.id });
    return res.status(200).json({ success: true, skill: { ...presentSkill(skill, servers), text: skill.text, setup: skillSetup(skill) } });
});

// One of a skill's own files, for the page that shows what a model built with them.
export const readSkillFile = asyncHandler(async (req, res) => {
    const skill = SKILLS.find((one) => one.id === req.params.id);
    const text = skill ? skillFileText(skill, req.query.path) : null;
    if (text === null) return res.status(404).json({ success: false, message: 'This skill has no such file.' });
    return res.status(200).json({ success: true, skill: skill.id, path: String(req.query.path), text });
});

// A skill's own header: its name and description, including a description folded over several lines.
const skillHeader = (text) => {
    const head = text.match(/^---\n([\s\S]*?)\n---\n?/);
    const lines = (head?.[1] || '').split('\n');
    const facts = {};
    for (let index = 0; index < lines.length; index++) {
        const match = lines[index].match(/^([\w-]+):\s*(.*)$/);
        if (!match) continue;
        let value = match[2].trim();
        if (/^[>|][-+]?$/.test(value) || value === '') {
            const more = [];
            while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1])) more.push(lines[++index].trim());
            value = more.join(' ');
        }
        facts[match[1]] = value.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\s+/g, ' ').trim();
    }
    return { facts, body: text.slice(head?.[0].length || 0).trim() };
};
// Where a skill's file is read from: a GitHub page address is turned into the address of the file itself.
export const skillFileAddress = (address) => {
    const url = new URL(address);
    if (url.hostname !== 'github.com') return url.href;
    const [owner, repo, kind, branch, ...rest] = url.pathname.split('/').filter(Boolean);
    if (!owner || !repo) return url.href;
    const file = rest.join('/');
    const path = kind === 'blob' ? file : [file, 'SKILL.md'].filter(Boolean).join('/');
    return `https://raw.githubusercontent.com/${owner}/${repo.replace(/\.git$/, '')}/${['blob', 'tree'].includes(kind) && branch ? branch : 'HEAD'}/${path}`;
};

// Adds a skill from its address, or reads it again when the person already has it.
export const addSkill = asyncHandler(async (req, res) => {
    const address = req.body.address;
    const existing = await Skill.findOne({ service: SERVICE, owner: req.user.id, address });
    if (!existing && await Skill.countDocuments({ service: SERVICE, owner: req.user.id }) >= MAX_OWN_SKILLS) {
        return res.status(422).json({ success: false, message: `You have ${MAX_OWN_SKILLS} skills of your own, which is the limit.`, action: 'Remove one you no longer use.' });
    }
    let text = '';
    try {
        const { stream } = await fetchRemote(skillFileAddress(address));
        const chunks = [];
        let size = 0;
        for await (const chunk of stream) {
            size += chunk.length;
            if (size > MAX_SKILL_BYTES) {
                stream.destroy?.();
                return res.status(422).json({ success: false, message: 'That skill is larger than 120 KB, which is more than a chat can hold.', action: 'Add a shorter skill.' });
            }
            chunks.push(chunk);
        }
        text = Buffer.concat(chunks).toString('utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '');
    } catch (error) {
        return sendOllamaError(res, error);
    }
    const { facts, body } = skillHeader(text);
    if (!body || /^\s*<(!doctype|html)/i.test(text) || text.includes('\u0000')) {
        return res.status(422).json({ success: false, message: 'That address is not a skill file.', action: 'Paste the address of a SKILL.md file, or of the folder on GitHub that holds one.' });
    }
    const folder = new URL(skillFileAddress(address)).pathname.split('/').filter(Boolean).slice(-2, -1)[0] || 'Skill';
    const fields = {
        name: String(facts.name || folder).replace(/[-_]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase()).slice(0, 120),
        description: String(facts.description || body.split('\n').find((line) => line.trim() && !line.startsWith('#')) || '').slice(0, 400),
        text: body,
        checkedAt: new Date()
    };
    const skill = existing ? Object.assign(existing, fields) : new Skill({ owner: req.user.id, address, ...fields });
    await skill.save();
    ownSkillCache.delete(String(req.user.id));
    logger.info('[Skills] Skill added', { skillId: skill.id, userId: req.user.id });
    return res.status(existing ? 200 : 201).json({ success: true, skill: presentSkill(ownSkill(skill)) });
});

export const removeSkill = asyncHandler(async (req, res) => {
    const id = req.params.id.replace(/^mine-/, '');
    const skill = mongoose.isValidObjectId(id) ? await Skill.findOneAndDelete({ _id: id, service: SERVICE, owner: req.user.id }) : null;
    if (!skill) return res.status(404).json({ success: false, message: 'Skill not found' });
    ownSkillCache.delete(String(req.user.id));
    return res.status(200).json({ success: true, message: 'Skill removed.' });
});

const MAX_PROMPTS = 100;

const cleanInstruction = (item) => ({
    name: item.name,
    text: item.text,
    source: item.source === 'fs-one' ? 'fs-one' : SERVICE,
    path: item.source === 'fs-one' ? item.path || null : null
});

const instructionsOf = (chat) => {
    if (chat.instructions?.length > 0) return chat.instructions.map(cleanInstruction);
    if (!chat.system) return [];
    return [{ name: 'Instructions', text: chat.system, source: chat.systemSource ? 'fs-one' : SERVICE, path: chat.systemSource || null }];
};

const systemText = (chat) => {
    const items = instructionsOf(chat);
    if (items.length <= 1) return items[0]?.text || '';
    return items.map((item) => `# ${item.name}\n\n${item.text}`).join('\n\n');
};

// Models do not know the date; without it they guess a year from their training. It changes once a day, so the
// prompt a computer has already read stays good for the rest of that day.
export const todayLine = () => `Today is ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} (UTC).`;

// A page a reply showed earlier is long, and the model needs only to know it was shown: it is sent back as one line.
const LONG_PAGE = 6000;
const shortenPages = (text) => String(text).replace(/```component\n(<(Frame|Model3D)\b[^>]*>)[\s\S]*?```/g, (block, opening, tag) => {
    if (block.length <= LONG_PAGE) return block;
    const title = (opening.match(/\b(?:title|fileName)="([^"]*)"/) || [])[1] || 'a page';
    return `[Shown here: "${title}", a ${tag === 'Frame' ? 'page' : '3D model'} of ${block.length.toLocaleString('en-GB')} characters, not repeated.]`;
}).replace(/```html?\n\s*(?:<!doctype html|<html\b)[\s\S]*?(?:```|$)/gi, (block) => {
    // A whole page written out as code is shown as the page too (PageBlock in the chat), and goes back the same way.
    if (block.length <= LONG_PAGE) return block;
    const title = (block.match(/<title[^>]*>([^<]{1,80})<\/title>/i) || [])[1]?.trim() || 'a page';
    return `[Shown here: "${title}", a page of ${block.length.toLocaleString('en-GB')} characters written in the reply, not repeated.]`;
});
// Rolling memory: once a chat uses more than ROLL_PERCENT of its context, its older messages are folded into a memory
// after a reply, by the chat's own model, in the background. The last KEEP_MESSAGES are always sent word for word.
// The person still sees every message; only what the model is sent is shorter.
const ROLL_PERCENT = 60;
const KEEP_MESSAGES = 6;
const memoryStart = (chat) => (chat.memory && chat.memoryThrough > 0 && chat.memoryThrough <= chat.messages.length ? chat.memoryThrough : 0);
const notesText = (chat) => ((chat.notes || []).length > 0 ? `Notes saved in this chat with save_note:\n${chat.notes.map((note) => `- ${note.key}: ${note.text}`).join('\n')}` : '');
const buildMessages = (chat, listing = false, seeing = false, capacity = Infinity) => {
    const out = [];
    const sorted = sortSkills(chat, listing, capacity).full;
    const matched = !listing ? chatMatches.get(chat) : null;
    const plain = routeOf(chat) === 'plain';
    const active = plain ? [] : matched ? sorted.filter((skill) => skill.source === 'mollama' || matched.skills.has(skill.id)) : sorted;
    const resting = matched && !plain ? sorted.filter((skill) => !active.includes(skill)) : [];
    const through = memoryStart(chat);
    const system = [plain && PLAIN_LINES(), ...active.map((skill) => (skill.id === 'components' && !listing ? `${skill.text}\n\n${COMPONENT_VALUES_PAGE}` : `${skill.text}${hereNotes(skill)}`)), resting.length > 0 && `Also turned on, but not needed for this request: ${resting.map((skill) => skill.name).join(', ')}.`, systemText(chat), chat.summary && `Summary of the earlier conversation:\n${chat.summary}`, through > 0 && `Memory of the earlier part of this conversation (those messages are not repeated below):\n${chat.memory}`, through > 0 && recallText(chat), fileRecallText(chat), documentRecallText(chat), notesText(chat), todayLine(), closingOf(chat)].filter(Boolean).join('\n\n');
    if (system) out.push({ role: 'system', content: system });
    // An Arena master is sent the page (<arena>) with every message: only the newest copy is sent again, so the plan is
    // not read many times over.
    const lastAsked = chat.skillsOnly ? chat.messages.map((message) => message.role).lastIndexOf('user') : -1;
    for (const [at, message] of chat.messages.slice(through).entries()) {
        if (!message.content) continue;
        let content = message.role === 'assistant' ? shortenPages(message.content) : message.content;
        if (chat.skillsOnly && message.role === 'user' && through + at !== lastAsked) content = content.replace(/<arena>[\s\S]*?<\/arena>/g, '(The page as it was then; the newest is in the last message.)');
        let images = [];
        if (message.role === 'user' && message.attachmentIds.length > 0) {
            const attached = message.attachmentIds.map((id) => chat.attachments.id(id)).filter(Boolean);
            const documents = attached.filter((attachment) => !attachment.image).map((attachment) => (attachment.indexed ? `Document "${attachment.name}" (${attachment.chars.toLocaleString('en-GB')} characters, too long to send whole: the passages that bear on each message are given with the instructions)` : `Document "${attachment.name}":\n${attachment.text}`));
            if (documents.length > 0) content = `${documents.join('\n\n')}\n\n${content}`;
            if (seeing) images = attached.filter((attachment) => attachment.image).map((attachment) => attachment.image);
        }
        out.push({ role: message.role, content, ...(images.length > 0 ? { images } : {}) });
    }
    return out;
};

// What a model wrote in a call is read again with every later step, so it counts too.
const callTokens = (message) => (message.tool_calls || []).reduce((sum, call) => sum + estimateTokens(JSON.stringify(call.function || {})), 0);
const promptTokens = (messages) => messages.reduce((sum, message) => sum + estimateTokens(message.content) + estimateTokens(message.thinking) + callTokens(message) + 4, 0);

// How the model's room is used by the request being answered: what each part of it takes. Estimates, set right by the
// service's own count once it has given one. `start` is how many of the messages are the conversation itself.
const contextParts = (messages, { start, tools, marks }) => {
    const size = (list) => list.reduce((sum, message) => sum + estimateTokens(message.content) + estimateTokens(message.thinking) + 4, 0);
    const conversation = messages.slice(0, start);
    const reply = messages.slice(start);
    const from = new Map(marks.map((mark) => [mark.index, mark]));
    const result = (page) => reply.filter((message, at) => message.role === 'tool' && KEPT_RESULTS.has(from.get(start + at)?.fn) === page);
    return {
        instructions: size(conversation.filter((message) => message.role === 'system')),
        functions: tools?.length ? estimateTokens(JSON.stringify(tools)) : 0,
        conversation: size(conversation.filter((message) => message.role !== 'system')),
        pages: size(result(true)),
        results: size(result(false)),
        calls: reply.reduce((sum, message) => sum + callTokens(message), 0),
        reply: size(reply.filter((message) => message.role !== 'tool'))
    };
};
const presentContext = (held) => {
    if (!held) return null;
    const parts = Object.fromEntries(Object.entries(held.parts).map(([id, tokens]) => [id, Math.round(tokens * (held.scale || 1))]));
    const used = Math.min(held.total, Object.values(parts).reduce((sum, tokens) => sum + tokens, 0) + held.writing);
    return { total: held.total, room: held.room, used, left: Math.max(0, held.total - used), percent: Math.min(100, Math.round((used / held.total) * 100)), parts: { ...parts, writing: held.writing }, keptFree: held.keptFree, putAway: held.putAway, steps: held.steps };
};
// What each model in memory was last asked with, kept while nothing is being answered.
const lastContext = new Map();

const contextUse = (chat, facts) => {
    if (!facts) return null;
    const capacity = capacityFor(chat, facts);
    const pending = chat.attachments.filter((attachment) => !attachment.sent).reduce((sum, attachment) => sum + attachment.tokens, 0);
    const last = [...chat.messages].reverse().find((message) => message.role === 'assistant' && message.stats?.promptEvalCount);
    // Of a reply, only its text is carried on: what the model thought, and the calls it wrote on the way, are not.
    const measured = last ? last.stats.promptEvalCount + Math.min(last.stats.evalCount || 0, estimateTokens(last.content)) : 0;
    const used = Math.max(promptTokens(buildMessages(chat, facts.capabilities.includes('tools'), false, capacity)), measured) + pending;
    const percent = Math.min(100, Math.round((used / capacity) * 100));
    return { usedTokens: used, capacityTokens: capacity, percent, warn: percent >= CONTEXT_WARN_PERCENT };
};

const presentAttachment = (attachment) => ({
    id: attachment.id,
    name: attachment.name,
    source: attachment.source,
    path: attachment.path,
    chars: attachment.chars,
    tokens: attachment.tokens,
    image: Boolean(attachment.image),
    indexed: attachment.indexed ? attachment.indexedOn || 'server' : null,
    kept: attachment.indexed ? (attachment.keptOn ? 'device' : 'server') : null
});

const presentMessage = (chat, message, index) => ({
    id: message.id,
    index,
    role: message.role,
    content: message.content,
    thinking: message.thinking,
    model: message.model,
    stats: message.stats?.evalCount ? message.stats : null,
    error: message.errorCode ? new OllamaError(message.errorCode, message.errorDetail).toJSON() : null,
    stopped: message.stopped,
    steps: (message.steps || []).map((step) => ({ tool: step.tool, input: step.input, failed: step.failed || null, ...(step.sent ? { sent: step.sent } : {}), ...(step.save?.id ? { save: { id: step.save.id, folder: step.save.folder, names: step.save.names, state: step.save.state === 'waiting' && !pendingSaves.has(step.save.id) ? 'gone' : step.save.state } } : {}), ...(step.answer != null ? { answer: step.answer } : {}) })),
    unverified: message.unverified || [],
    attachments: message.attachmentIds.map((id) => chat.attachments.id(id)).filter(Boolean).map(presentAttachment),
    createdAt: message.createdAt
});

const presentChat = (chat, facts = null) => ({
    id: chat.id,
    title: chat.title,
    model: chat.model,
    device: chat.device ? String(chat.device) : null,
    system: systemText(chat),
    systemSource: chat.systemSource,
    instructions: instructionsOf(chat),
    skills: skillsOf(chat).map((skill) => skill.id),
    tools: chat.tools || [],
    skillsOnly: Boolean(chat.skillsOnly),
    summary: chat.summary,
    memoryThrough: memoryStart(chat),
    memory: memoryStart(chat) > 0 ? chat.memory : '',
    notes: (chat.notes || []).map((note) => ({ key: note.key, text: note.text, updatedAt: note.updatedAt })),
    continuedFrom: chat.continuedFrom,
    options: chat.options || {},
    messages: chat.messages.map((message, index) => presentMessage(chat, message, index)),
    pendingAttachments: chat.attachments.filter((attachment) => !attachment.sent).map(presentAttachment),
    context: contextUse(chat, facts),
    replying: liveReplies.has(chat.id),
    queued: [...(queuedTurns.get(chat.id) || [])],
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt
});

const factsOrNull = async (chat) => {
    if (!chat.model) return null;
    try {
        return await modelFacts(await getOllama(), chat.model);
    } catch {
        return null;
    }
};

const findChat = async (req, res) => {
    await ownSkillsOf(req.user.id);
    const chat = await Chat.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id });
    if (!chat) res.status(404).json({ success: false, message: 'Chat not found' });
    return chat;
};

const titleFrom = (content) => {
    const line = String(content).replace(/\s+/g, ' ').trim();
    if (line.length <= 60) return line || 'New chat';
    const cut = line.slice(0, 60);
    return `${cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 60)}…`;
};

const chooseModel = async (ollama, userId) => {
    const { models } = await ollama.list();
    if (models.length === 0) throw new OllamaError('NO_MODELS');
    const names = new Set(models.map((model) => model.name));
    const settings = await getSettings();
    if (settings.defaultModel && names.has(settings.defaultModel)) return settings.defaultModel;

    const recent = await Chat.findOne({ service: SERVICE, owner: userId, model: { $ne: null } }).sort({ updatedAt: -1 }).select('model');
    if (recent && names.has(recent.model)) return recent.model;

    const hardware = effectiveHardware(await getCurrentDevice());
    const usable = models.filter((model) => !/embed/i.test(model.name));
    const sized = (usable.length > 0 ? usable : models)
        .map((model) => ({ name: model.name, size: model.size || 0, fit: fitModel({ sizeMb: (model.size || 0) / MB, parameters: 0 }, hardware) }))
        .sort((a, b) => b.size - a.size);
    return (sized.find((model) => model.fit.verdict === 'gpu' || model.fit.verdict === 'cpu') || sized[sized.length - 1]).name;
};

const applyChatFields = (chat, body) => {
    for (const key of ['title', 'model', 'system', 'options', 'skillsOnly']) {
        if (key in body) chat[key] = body[key];
    }
    if ('skills' in body) chat.skills = body.skills ? skillsFor(chat.owner).filter((skill) => body.skills.includes(skill.id)).map((skill) => skill.id).slice(0, MAX_CHAT_SKILLS) : undefined;
    if ('tools' in body) {
        chat.tools = body.tools?.length ? [...new Set(body.tools)] : undefined;
        chat.allowedTools = undefined;
    }
    if ('system' in body) chat.instructions = [];
    if ('instructions' in body) {
        chat.instructions = body.instructions.map(cleanInstruction);
        chat.system = '';
        chat.systemSource = null;
    }
    if ('title' in body) chat.titled = true;
    if ('system' in body) chat.systemSource = body.systemSource || null;
    if ('options' in body) chat.markModified('options');
};

export const listChats = asyncHandler(async (req, res) => {
    // An Arena master's chat (skillsOnly) lives on the Arena page, not in the chat list.
    const filter = { service: SERVICE, owner: req.user.id, arena: null, skillsOnly: { $ne: true } };
    const search = String(req.query.search || '').trim();
    if (search) filter.title = { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const chats = await Chat.find(filter).sort({ updatedAt: -1 }).limit(200).select('title model updatedAt createdAt');
    res.status(200).json({
        success: true,
        chats: chats.map((chat) => ({ id: chat.id, title: chat.title, model: chat.model, updatedAt: chat.updatedAt, createdAt: chat.createdAt }))
    });
});

// A chat runs on the computer it was given; without one it follows the request, and remembers a linked computer.
const chatTarget = async (req, chat) => {
    const device = chat.device ? await allowedDevice(req, chat.device) : null;
    const provider = !device && chat.device ? await Provider.findOne({ _id: chat.device, service: SERVICE, owner: req.user.id }) : null;
    // A chat on one of Ollama's cloud models moves to the closest Cloud model, which took their place.
    if (provider?.kind === 'ollama') {
        const cloud = await syncCloud(req);
        if (cloud) {
            const match = cloudMatch(chat.model, cloud.models);
            chat.device = cloud._id;
            if (match) chat.model = match.name;
            return { kind: 'cloud', id: String(cloud._id) };
        }
    }
    if (provider) return { kind: 'cloud', id: String(chat.device) };
    return device ? targetOf(device) : currentTarget();
};

// False when the request names a computer this person may not use.
const setChatDevice = async (req, chat) => {
    if (!('device' in (req.body || {}))) return true;
    const device = req.body.device ? await allowedDevice(req, req.body.device) : null;
    const online = req.body.device && !device ? await Provider.exists({ _id: req.body.device, service: SERVICE, owner: req.user.id }) : null;
    if (req.body.device && !device && !online) return false;
    chat.device = device ? device._id : online ? online._id : null;
    return true;
};

export const createChat = asyncHandler(async (req, res) => {
    await ownSkillsOf(req.user.id);
    const chat = new Chat({ owner: req.user.id });
    applyChatFields(chat, req.body || {});
    if (!(await setChatDevice(req, chat))) return res.status(404).json({ success: false, message: 'Device not found' });
    deviceScope.enterWith(await chatTarget(req, chat));
    await chat.save();
    res.status(201).json({ success: true, chat: presentChat(chat, await factsOrNull(chat)) });
});

export const getChat = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    deviceScope.enterWith(await chatTarget(req, chat));
    res.status(200).json({ success: true, chat: presentChat(chat, await factsOrNull(chat)) });
});

export const updateChat = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    applyChatFields(chat, req.body);
    if (!(await setChatDevice(req, chat))) return res.status(404).json({ success: false, message: 'Device not found' });
    deviceScope.enterWith(await chatTarget(req, chat));
    await chat.save();
    res.status(200).json({ success: true, chat: presentChat(chat, await factsOrNull(chat)) });
});

export const deleteChat = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    await endReplies([chat.id], { wait: 5000 });
    await letSandboxGo(`${req.user.id}:${chat.id}`);
    await forgetDocuments(req.user.id, chat, chat.attachments.filter((attachment) => attachment.indexed));
    chatPrograms.delete(programKey(req.user.id, chat));
    chatFigures.delete(programKey(req.user.id, chat));
    for (const [saveId, held] of pendingSaves) if (held.chatId === String(chat.id)) pendingSaves.delete(saveId);
    for (const [key, held] of lastContext) if (held.chat.id === chat.id) lastContext.delete(key);
    await chat.deleteOne();
    logger.info('[Chat] Chat deleted', { chatId: chat.id, userId: req.user.id });
    res.status(200).json({ success: true, message: 'Chat deleted.' });
});

// An edit or a fresh answer that reaches back into the messages a memory covers makes that memory wrong, so it goes.
const keepMemoryValid = (chat) => {
    if (chat.memoryThrough > 0 && chat.memoryThrough >= chat.messages.length) {
        chat.memory = '';
        chat.memoryThrough = 0;
    }
};
const prepareTurn = (chat, body) => {
    const problem = changeTurn(chat, body);
    keepMemoryValid(chat);
    return problem;
};
const changeTurn = (chat, body) => {
    if (body.regenerate) {
        while (chat.messages.length > 0 && chat.messages[chat.messages.length - 1].role === 'assistant') chat.messages.pop();
        return chat.messages.length > 0 ? null : 'There is no message to answer again.';
    }
    if (body.editIndex !== undefined) {
        const target = chat.messages[body.editIndex];
        if (!target || target.role !== 'user') return 'Only one of your own messages can be edited.';
        const attachmentIds = [...target.attachmentIds];
        chat.messages.splice(body.editIndex);
        chat.messages.push({ role: 'user', content: body.content, attachmentIds });
        return null;
    }
    const waiting = chat.attachments.filter((attachment) => !attachment.sent);
    waiting.forEach((attachment) => {
        attachment.sent = true;
    });
    chat.messages.push({ role: 'user', content: body.content, attachmentIds: waiting.map((attachment) => attachment._id) });
    const asked = turnOnNamed(chat.owner, body.content);
    if (asked) {
        const on = Array.isArray(chat.skills) ? chat.skills : skillsOf(chat).map((skill) => skill.id);
        if (!on.includes(asked.id)) chat.skills = [...on, asked.id].slice(-MAX_CHAT_SKILLS);
    }
    return null;
};

const runTurn = async ({ chat, body, userId, res, live }) => {
    if (!body.regenerate && body.editIndex === undefined && chat.messages.length >= MAX_CHAT_MESSAGES) {
        if (res) sendOllamaError(res, new OllamaError('CHAT_FULL'));
        return;
    }

    const problem = prepareTurn(chat, body);
    if (problem) {
        if (res) res.status(400).json({ success: false, message: problem });
        return;
    }
    if (!chat.titled && chat.messages.filter((message) => message.role === 'user').length === 1) {
        chat.title = titleFrom(chat.messages[0].content);
    }

    let ollama;
    let facts;
    let settings;
    let prompt;
    try {
        settings = await applyQueueSettings();
        ollama = await getOllama();
        if (!(await ollama.status()).available) throw new OllamaError(downCode());
        if (!chat.model) chat.model = await chooseModel(ollama, userId);
        live.model = chat.model;
        facts = await modelFacts(ollama, chat.model);
        await matchChat(chat);
        await routeChat(chat);
        if (!facts.online) {
            const cost = await loadCost(ollama, chat.model, { sending: true, anyway: body.anyway === true }).catch(() => null);
            if (cost?.tight && !body.anyway) throw Object.assign(memoryRefusal(chat.model, cost), { loaded: await inTheWay(chat.model).catch(() => []), fitsEmpty: cost.fitsEmpty });
        }

        prompt = buildMessages(chat, facts.capabilities.includes('tools'), facts.capabilities.includes('vision'), capacityFor(chat, facts));
        // Too long for the model: older messages are compressed into the chat's memory now, so the chat carries on here.
        if (promptTokens(prompt) + REPLY_RESERVE > capacityFor(chat, facts)) {
            const folded = await foldMemory({ chat, facts, ollama, settings, userId, now: true });
            if (folded) {
                chat.memory = folded.memory;
                chat.memoryThrough = folded.to;
                prompt = buildMessages(chat, facts.capabilities.includes('tools'), facts.capabilities.includes('vision'), capacityFor(chat, facts));
            }
        }
        // Passages of the folded messages, and of the person's searchable files, that bear on the request go with it,
        // while they fit.
        live.roles = (await User.findById(userId).select('roles').lean())?.roles || [];
        const recalled = (await recallChat(chat, capacityFor(chat, facts))).length + (await recallFiles(chat, userId, live.roles, capacityFor(chat, facts))).length + (await recallDocuments(chat, userId, capacityFor(chat, facts))).length;
        if (recalled > 0) {
            prompt = buildMessages(chat, facts.capabilities.includes('tools'), facts.capabilities.includes('vision'), capacityFor(chat, facts));
            if (promptTokens(prompt) + REPLY_RESERVE > capacityFor(chat, facts)) {
                chatRecall.delete(chat);
                chatFileRecall.delete(chat);
                chatDocumentRecall.delete(chat);
                prompt = buildMessages(chat, facts.capabilities.includes('tools'), facts.capabilities.includes('vision'), capacityFor(chat, facts));
            }
        }
        const needed = promptTokens(prompt) + REPLY_RESERVE;
        if (needed > capacityFor(chat, facts)) {
            const lastUser = chat.messages[chat.messages.length - 1];
            throw new OllamaError(lastUser.attachmentIds.length > 0 ? 'DOCUMENT_TOO_LONG' : 'TOO_LONG');
        }
        if (queue.waitingFor(userId) >= queue.perUserLimit) throw new OllamaError('QUEUE_FULL');
    } catch (error) {
        const failure = mapOllamaError(error);
        if (res) return sendOllamaError(res, failure);
        chat.messages.push({ role: 'assistant', model: chat.model, content: '', errorCode: failure.code, errorDetail: failure.toJSON().detail || null });
        await chat.save();
        return;
    }

    await chat.save();

    // Sent "live", the request only answers that the reply has started; its pieces go out on the person's live
    // connection, so every app they have open follows the same reply.
    if (res && body.live) {
        res.status(202).json({ success: true, started: true });
        res = null;
    }
    if (res) {
        res.req.setTimeout(0);
        res.setTimeout(0);
        res.status(200).set({
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            'X-Accel-Buffering': 'no'
        });
        res.flushHeaders();
        live.listeners.add(res);
        res.on('close', () => live.listeners.delete(res));
    }

    let gone = live.stopped;
    let onStop = null;
    const stopSignal = new Promise((resolve) => {
        onStop = resolve;
    });
    let stream = null;
    let job = null;
    // Ends a request the model has not started answering, which is the whole time a model is loading into memory.
    const halt = new AbortController();
    const write = (event) => {
        const last = live.events[live.events.length - 1];
        if ((event.type === 'token' || event.type === 'thinking') && last?.type === event.type) last.text += event.text;
        else live.events.push({ ...event });
        const line = `${JSON.stringify(event)}\n`;
        for (const listener of live.listeners) {
            if (!listener.writableEnded) listener.write(line);
        }
        live.seq += 1;
        getNotificationService().sendToUser(String(userId), { type: 'chat:reply', data: { chatId: chat.id, seq: live.seq, event } });
    };
    const reportPlace = () => {
        if (job?.state === 'waiting') write({ type: 'queued', ahead: job.ahead() });
    };
    live.stop = () => {
        gone = true;
        job?.cancel();
        halt.abort();
        stream?.abort?.();
        onStop();
    };

    write({ type: 'accepted', chat: { id: chat.id, title: chat.title, model: chat.model }, messageCount: chat.messages.length });

    const reply = { content: '', thinking: '', stats: {}, errorCode: null, stopped: false, steps: [], unverified: [] };
    // What the reply holds so far is written down every few seconds, so a server that stops without warning loses little.
    let drafting = Promise.resolve();
    const draft = setInterval(() => {
        drafting = Chat.updateOne({ _id: chat._id }, { $set: { draft: { content: reply.content, thinking: reply.thinking, steps: reply.steps, model: chat.model, at: new Date() } } }).catch(() => {});
    }, DRAFT_MS);
    draft.unref?.();
    const lane = currentLane();
    const pooled = currentTarget()?.kind === 'pool';
    // The computer whose link this reply depends on.
    const linked = currentTarget()?.kind === 'companion' ? String(currentTarget().id) : pooled ? String((await poolTarget(currentTarget().id).catch(() => null))?.main.id || '') : '';
    let drops = 0;
    const run = async () => {
        if (gone) return;
        const loaded = await ollama.running().then((list) => list.models.some((entry) => entry.name === chat.model)).catch(() => true);
        write({ type: 'start', sharing: queue.runningIn(lane) - 1, loaded });
        // Web search is two tools, always handed to a model that can use tools. The model decides when to use them; nothing of Mollama's own is added to tell it how.
        const searching = webSearchReady() && facts.capabilities.includes('tools') && !chat.skillsOnly && !(routeOf(chat) === 'plain' && !plainSearch(requestOf(chat)));
        const messages = [...prompt];
        // Limits the request sets are said again in one line after it, in what is sent only. Not in the Arena's and the
        // Lab's own chats, whose prompts quote limits as examples (Exact formats).
        const limits = chat.arena ? null : requestLimits(requestOf(chat));
        const askedAt = messages.map((message) => message.role).lastIndexOf('user');
        const notes = [...(limits ? [limitsLine(limits)] : []), ...(chat.arena ? [] : requestNotes(chat))];
        if (notes.length > 0 && askedAt >= 0 && typeof messages[askedAt].content === 'string') messages[askedAt] = { ...messages[askedAt], content: `${messages[askedAt].content}\n\n(${notes.join(' ')})` };
        // With web search on, its own page reader does the built-in one's job, so only one of the two is offered.
        const { listed } = sortSkills(chat, facts.capabilities.includes('tools'), capacityFor(chat, facts));
        const on = new Set(skillsOf(chat).map((skill) => skill.id));
        const others = skillsFor(chat.owner).filter((skill) => !on.has(skill.id));
        const draws = drawsComponents(chat);
        // A skill that is only on by default offers its files once the model has opened it.
        const withFiles = facts.capabilities.includes('tools') ? skillsOf(chat).filter((skill) => (skill.files || []).length > 0 && (Array.isArray(chat.skills) || skill.default !== 'tools' || !listed.includes(skill))) : [];
        const habits = habitsOf(chat.model);
        const light = facts.capabilities.includes('tools') && (capacityFor(chat, facts) < LIGHT_ROOM || habits.few);
        const everyTool = facts.capabilities.includes('tools') ? [...(draws ? [openComponentTool()] : []), ...(withFiles.length > 0 ? [skillFileTool(withFiles)] : []), ...skillFunctionsFor(chat), ...(listed.length > 0 ? [openSkillTool(listed, others, capacityFor(chat, facts), light, chatMatches.get(chat))] : []), ...(others.length > 0 ? [findSkillTool(others)] : []), ...(chat.arena || habits.noAsking ? [] : [askUserTool(chat)]), noteTool(chat), ...(searchOn && memoryStart(chat) > 0 ? [earlierTool(chat)] : []), ...(chat.arena ? [] : fileSearchOn(live.roles) ? [indexFolderTool(userId), findInFilesTool(userId, true)] : (await computersWithFolders(userId)) ? [findInFilesTool(userId, false)] : []), compressTool(), ...(process.env.FILESYSTEM_ONE_URL && !chat.arena ? [listFilesTool(), readFileTool(), saveToFilesTool()] : []), ...(await toolsForChat(chat, userId)).filter((tool) => !(searching && tool.fn === 'read_web_page'))] : [];
        // A chat that plans with skills alone is offered only what opens and works its skills.
        const ownFunctions = new Set(skillFunctionsFor(chat).map((tool) => tool.fn));
        const plainRoute = routeOf(chat) === 'plain';
        const chatTools = chat.skillsOnly ? everyTool.filter((tool) => SKILL_ONLY_TOOLS.has(tool.fn) || ownFunctions.has(tool.fn))
            : plainRoute ? everyTool.filter((tool) => !PLAIN_DROP.has(tool.fn) && !ownFunctions.has(tool.fn) && (!PLAIN_NEEDS[tool.fn] || PLAIN_NEEDS[tool.fn].test(requestOf(chat)))) : everyTool;
        const capacity = capacityFor(chat, facts);
        // What is offered now: everything, or with little room only what belongs to the skills opened so far. A
        // function that is not offered yet still runs if it is called.
        const owners = light ? skillOwners(chat, withFiles) : new Map();
        const before = openedNames(chat);
        const openSkills = new Set(skillsOf(chat).filter((skill) => skill.source === 'mollama' || before.has(skill.name)).map((skill) => skill.id));
        const buildsOpen = () => skillsOf(chat).filter((skill) => openSkills.has(skill.id) && isBuildSkill(skill));
        const roomTools = () => (!light ? chatTools : chatTools.filter((tool) => (!owners.has(tool.fn) || owners.get(tool.fn).some((id) => openSkills.has(id))) && !(habits.few && FEW_HIDDEN.has(tool.fn)))
            .map((tool) => (tool.fn === 'open_skill_file' ? skillFileTool(withFiles.filter((skill) => openSkills.has(skill.id))) : tool)));
        const offeredTools = () => (buildsOpen().length > 0 ? buildToolsOnly(roomTools(), buildsOpen(), requestOf(chat)) : roomTools());
        const searchFunctions = () => (!searching ? [] : buildsOpen().length === 0 ? SEARCH_TOOLS : SEARCH_WANTED.test(String(requestOf(chat) ?? '')) ? SEARCH_TOOLS.filter((tool) => tool.function.name === 'web_search') : []);
        const buildTurn = () => buildsOpen().length > 0 || offeredTools().some((tool) => BUILD_FUNCTIONS.has(tool.fn));
        const reserveFor = (tools) => (tools.some((tool) => tool.fn === 'run_program' || (light && FIGURE_CALLS.has(tool.fn))) ? Math.max(REPLY_RESERVE * 2, Math.min(PROGRAM_ROOM, Math.floor(capacity / 4))) : REPLY_RESERVE * 2);
        const sizeFor = (list, extra = 0) => {
            const fitted = CONTEXT_STEPS.find((step) => step >= promptTokens(list) + REPLY_RESERVE + extra) || capacity;
            return Number(chat.options?.num_ctx) > 0 ? capacity : Math.min(capacity, searching ? Math.max(fitted, SEARCH_CONTEXT) : fitted);
        };
        // Room is kept for the largest skill that may be opened, so opening one never overflows what the model can read.
        // A function may put something into the reply itself, such as a page it built for the person to see.
        // A newer version of the same thing takes the older one's place, so an answer never holds both.
        const shown = new Map();
        const show = (block, key = null) => {
            if (key && shown.has(key) && reply.content.includes(shown.get(key))) {
                reply.content = reply.content.replace(shown.get(key), () => '');
                write({ type: 'replace', text: reply.content });
            }
            if (key) shown.set(key, block);
            const text = `${reply.content && !/\n\n$/.test(reply.content) ? '\n\n' : ''}${block}\n\n`;
            reply.content += text;
            write({ type: 'token', text });
        };
        const thinkRoom = facts.capabilities.includes('thinking') ? THINK_RESERVE : 0;
        // A skill that is only on by default is not given room ahead: most chats never open it, and the room grows
        // by itself in the round after one is opened.
        const numCtx = sizeFor(messages, thinkRoom + listed.filter((skill) => Array.isArray(chat.skills) || skill.default !== 'tools').reduce((most, skill) => Math.max(most, isLong(skill, capacity) ? skillRoom(capacity) : estimateTokens(skill.text)), Math.max(draws && facts.capabilities.includes('tools') ? COMPONENT_ROOM : 0, withFiles.some((skill) => skill.source !== 'mollama') ? SKILL_FILE_ROOM : 0)));
        // The room a model is given grows with what the reply has gathered: a skill it opened, a file it read.
        let room = numCtx;
        let grew = false;
        // What a function wants to remember from one call to the next within this reply.
        const kept = new Map();
        let corrected = false;
        let promised = false;
        let correcting = false;
        let firstTry = null;
        let emptyAsked = false;
        let skillAsked = false;
        let junkAsked = false;
        let lastWords = '';
        let reasked = false;
        let evalCount = 0;
        let evalSeconds = 0;
        let totalMs = 0;
        // Where the reply's time goes: reading what it is sent, writing, and waiting for functions.
        const spent = { read: 0, tools: 0, requests: 0, sent: 0, cached: null };
        let promptEvalCount = null;
        const results = new Map();
        // Each tool result, with the step it came in, so results already read can be put away (see putAway).
        const marks = [];
        const awayKeys = new Set();
        let round = 0;
        // What came with a skill page can be asked for again once the page is put away or cut.
        const forgetGiven = (mark) => {
            if (mark.fn !== 'open_skill') return;
            for (const [key, value] of kept) if (value === 'given') kept.delete(key);
            for (const [key, content] of results) if (content.startsWith(ALREADY_GIVEN)) results.delete(key);
        };
        // A component page put away or cut can be asked for again.
        const forgetPages = (mark) => {
            if (mark.fn !== 'open_component') return;
            for (const name of namesIn(mark.given?.component)) kept.delete(`component:${COMPONENT_PAGES.find((page) => page.name.toLowerCase() === name.toLowerCase())?.name}`);
        };
        const away = (mark) => {
            const held = messages[mark.index];
            delete held.images;
            const size = String(held.content).length.toLocaleString('en-GB');
            // A program is not run again only to see what it gave back: its first and last lines stay.
            held.content = PROGRAM_CALLS.has(mark.fn) ? `[Put away to save room: ${size} characters a program gave back ${round - mark.round} steps ago. It began and ended:\n${bothEnds(String(held.content), 450)}]` : `[Put away to save room: what ${mark.fn} returned for ${clip(JSON.stringify(mark.given ?? {}), 300)}, ${size} characters, read ${round - mark.round} steps ago. Call ${mark.fn} again with exactly the same input to see it again, or keep what you need with save_note.]`;
            mark.away = true;
            awayKeys.add(mark.key);
            forgetGiven(mark);
            forgetPages(mark);
        };
        const putAway = () => {
            for (const mark of marks) {
                if (mark.away || KEPT_RESULTS.has(mark.fn) || round - mark.round < 2) continue;
                if (String(messages[mark.index].content || '').length < PUT_AWAY_MIN_CHARS) continue;
                if (round - mark.round < PUT_AWAY_AFTER && promptTokens(messages) * 2 <= capacity) continue;
                away(mark);
            }
        };
        // What the model counted beyond Mollama's own estimate (the functions it is offered, its template), learnt from
        // its first answer in this reply.
        let uncounted = 0;
        // The room kept free for what the model writes. It grows when a reply is cut short with no more room to give
        // (see below), so a long function call, such as a whole figure, has somewhere to go.
        // A model that can run programs is kept a quarter of its room, since a program is sent whole.
        let reserve = reserveFor(offeredTools());
        let programming = false;
        let cutsInVain = 0;
        let tooLong = 0;
        let sentRoom = REPLY_SENT_CHARS;
        // Calls that failed, so one made again and again with the same input is not run without end.
        const failures = new Map();
        const copyWarned = new Set();
        const mends = new Map();
        // The last build or change of a figure in this reply: whether it failed, and its plan's fault, for buildClaim.
        let lastBuild = null;
        // An earlier version of a program is no use once a later one has been sent: the last one stays as it was.
        const putProgramsAway = () => {
            const calls = messages.flatMap((message) => message.tool_calls || []);
            const earlier = [PROGRAM_CALLS, FIGURE_CALLS].flatMap((set) => calls.filter((call) => set.has(call.function?.name)).slice(0, -1));
            for (const call of earlier) {
                const given = toolArguments(call.function.arguments);
                if (JSON.stringify(given).length < PUT_AWAY_MIN_CHARS) continue;
                const size = JSON.stringify(given).length.toLocaleString('en-GB');
                call.function = { name: call.function.name, arguments: FIGURE_KINDS[call.function.name] && !/_change$/.test(call.function.name) ? { [call.function.name === 'visual_explainer_render' ? 'page' : 'code']: `${PROGRAM_AWAY}, ${size} characters, put away to save room. The newest version is kept for ${FIGURE_KINDS[call.function.name]}_change.]` } : call.function.name === 'run_program' ? { language: given.language || 'python', code: `${PROGRAM_AWAY}, ${size} characters, put away to save room. The newest version is kept for change_program.]` } : { add: `[An earlier change, ${size} characters, put away to save room.]` } };
            }
        };
        // A reply never sends more than the model can read: Ollama would drop the start of the conversation without
        // saying so, and a pooled model refuses the request. Results already read go first, oldest first, skill pages
        // and files last; then what has not been read yet is cut to what fits.
        const makeRoom = () => {
            const limit = capacity - reserve - uncounted;
            const over = () => promptTokens(messages) - limit;
            if (over() > 0) putProgramsAway();
            // Thinking sent back with earlier calls goes before what was read; the last step's stays.
            const thoughts = messages.filter((message) => message.thinking);
            for (const message of thoughts.slice(0, -1)) {
                if (over() <= 0) break;
                delete message.thinking;
            }
            for (const pages of [false, true]) {
                for (const mark of marks) {
                    if (over() <= 0) return;
                    if (mark.away || mark.round >= round || KEPT_RESULTS.has(mark.fn) !== pages) continue;
                    if (String(messages[mark.index].content || '').length >= PUT_AWAY_MIN_CHARS) away(mark);
                }
            }
            const unread = marks.filter((mark) => !mark.away && mark.round >= round).sort((a, b) => String(messages[b.index].content || '').length - String(messages[a.index].content || '').length);
            for (const mark of unread) {
                if (over() <= 0) return;
                const held = messages[mark.index];
                const text = String(held.content || '');
                const cut = Math.min(text.length - PUT_AWAY_MIN_CHARS, over() * 4 + 400);
                if (cut <= 0) continue;
                forgetGiven(mark);
                forgetPages(mark);
                held.content = `${text.slice(0, text.length - cut)}\n\n[Cut here: the last ${cut.toLocaleString('en-GB')} characters are more than this model can read at once. Ask for a smaller part, and keep what you need with save_note.]`;
            }
        };

        // A request that points at nothing given ("make it better" with nothing shared) is answered here, with no model.
        const answeredHere = !chat.arena && vagueAsk(chat);
        if (answeredHere) {
            reply.content = VAGUE_ANSWER;
            reply.steps.push({ tool: REPLY_STEP, input: 'Nothing to work on was given', failed: null });
            write({ type: 'token', text: VAGUE_ANSWER });
        }
        try {
            while (!gone && !answeredHere) {
                putAway();
                makeRoom();
                round += 1;
                const counted = promptTokens(messages);
                const think = facts.capabilities.includes('thinking') ? thinkFor(chat.model, chat.options?.think, { plain: plainRoute, building: buildTurn() }) : undefined;
                const request = {
                    model: chat.model,
                    messages,
                    stream: true,
                    options: { num_predict: -1, ...samplingFor(chat.model, think), ...sampling(chat.options), num_ctx: room },
                    keep_alive: `${settings.keepAliveMinutes}m`
                };
                if (think !== undefined) request.think = think;
                const functions = searching || chatTools.length > 0 ? [...searchFunctions(), ...offeredTools().map((tool) => tool.definition)] : [];
                const wordKey = `${currentTarget()?.id ?? ''} ${chat.model}`;
                const inWords = functions.length > 0 && (facts.wordy || learnedWordy.has(wordKey));
                let seen = 0;
                if (inWords) {
                    request.messages = wordShape(messages, functions, String(prompt.filter((message) => message.role === 'user').at(-1)?.content ?? ''));
                    uncounted = Math.max(uncounted, estimateTokens(functionWords(functions)));
                } else if (functions.length > 0) {
                    request.tools = functions;
                    if (!facts.online) request.messages = guideReminder(messages, String(prompt.filter((message) => message.role === 'user').at(-1)?.content ?? ''));
                }

                room = Math.max(room, sizeFor(messages, thinkRoom + uncounted + (programming ? reserve : 0)));
                const calls = [];
                let cutCall = null;
                // A pooled or online model has all of its room at once; Ollama sets aside more as the reply needs it.
                live.context = {
                    total: capacity, room: facts.online || pooled ? capacity : request.options.num_ctx, parts: contextParts(messages, { start: prompt.length, tools: functions.length > 0 ? functions : undefined, marks }),
                    scale: live.context?.scale || 1, writing: 0, keptFree: reserve, putAway: marks.filter((mark) => mark.away).length, steps: round
                };
                let wrote = 0;
                let stepTokens = 0;
                write({ type: 'context', context: presentContext(live.context) });
                let said = '';
                let thought = '';
                let endedBy = null;
                let unread = false;
                let loopChecked = 0;
                try {
                stream = await ollama.chat(request, halt.signal);
                if (gone) stream.abort?.();
                for await (const part of stream) {
                    // Nothing that arrives after Stop is kept or shown, even if the service had already sent it.
                    if (gone) break;
                    wrote += (part.message?.thinking?.length || 0) + (part.message?.content?.length || 0) + (part.message?.tool_draft?.length || 0);
                    live.context.writing = Math.ceil(wrote / 4);
                    if (part.message?.tool_start) write({ type: 'note', text: doingOf(String(part.message.tool_start), chatTools) });
                    if (part.message?.tool_draft) write({ type: 'draft', text: String(part.message.tool_draft) });
                    if (part.message?.thinking) {
                        reply.thinking += part.message.thinking;
                        thought += part.message.thinking;
                        write({ type: 'thinking', text: part.message.thinking });
                    }
                    if (part.message?.content) {
                        if (correcting) {
                            correcting = false;
                            write({ type: 'note', text: '' });
                        }
                        const before = said.length;
                        said += part.message.content;
                        reply.content += part.message.content;
                        if (inWords) {
                            const end = wordCallEnd(said, functions);
                            if (end >= 0) {
                                reply.content = reply.content.slice(0, reply.content.length - (said.length - end));
                                said = said.slice(0, end);
                            }
                            // A call is shown as it is written, as any model's is, and not as part of the answer.
                            const call = said.search(/<call\b/i);
                            const words = said.slice(before, call < 0 ? said.length : Math.max(before, call));
                            if (words) write({ type: 'token', text: words });
                            if (call >= 0 && said.length > Math.max(before, call)) write({ type: 'draft', text: said.slice(Math.max(before, call)) });
                            if (end >= 0) {
                                stream.abort?.();
                                break;
                            }
                        } else write({ type: 'token', text: part.message.content });
                        if (said.length - loopChecked >= LOOP_CHECK_CHARS) {
                            loopChecked = said.length;
                            const loop = runawayAt(said);
                            if (loop >= 0) {
                                reply.content = reply.content.slice(0, reply.content.length - (said.length - loop));
                                said = said.slice(0, loop);
                                write({ type: 'replace', text: reply.content });
                                endedBy = 'repeat';
                                stream.abort?.();
                                break;
                            }
                        }
                    }
                    if (Array.isArray(part.message?.tool_calls)) calls.push(...part.message.tool_calls);
                    if (part.message?.tool_cut) cutCall = part.message.tool_cut;
                    if (part.done) {
                        endedBy = part.done_reason || null;
                        evalCount += part.eval_count || 0;
                        stepTokens = part.eval_count || 0;
                        evalSeconds += (part.eval_duration || 0) / 1e9;
                        totalMs += part.total_duration ? part.total_duration / 1e6 : 0;
                        spent.read += ((part.prompt_eval_duration || 0) + (part.load_duration || 0)) / 1e9;
                        spent.requests += 1;
                        spent.sent += part.prompt_eval_count || 0;
                        if (Number.isFinite(part.prompt_cached)) spent.cached = (spent.cached || 0) + part.prompt_cached;
                        // The first request of a reply holds the conversation alone. Later ones also hold what its tools
                        // returned, which is gone once the reply is written, so they are not what the chat is measured by.
                        promptEvalCount = promptEvalCount || part.prompt_eval_count || null;
                        seen = part.prompt_eval_count || 0;
                        // A count far from the estimate leaves out what the service had already read, so it is not used.
                        const guess = Object.values(live.context.parts).reduce((sum, tokens) => sum + tokens, 0);
                        const scale = part.prompt_eval_count / guess;
                        if (scale > 0.6 && scale < 2) live.context.scale = scale;
                        if (part.eval_count) live.context.writing = part.eval_count;
                        write({ type: 'context', context: presentContext(live.context) });
                        if (part.prompt_eval_count > counted) uncounted = Math.max(uncounted, Math.min(part.prompt_eval_count - counted, Math.floor(capacity / 2)));
                    }
                }
                } catch (error) {
                    // A link that drops and comes back costs only the step being written: what the reply has gathered
                    // is still here, so the step is asked again. The desktop app usually saves even that.
                    if (!gone && linked && drops < MAX_DROPS && mapOllamaError(error).code === 'DEVICE_OFFLINE') {
                        drops += 1;
                        write({ type: 'note', text: 'The link to your computer dropped. Waiting for it to come back…' });
                        await waitUntil(() => gone || (deviceGateway.isOnline(linked) && (!pooled || Boolean(poolStateOf(linked)))), RETURN_MS);
                        if (gone || deviceGateway.isOnline(linked)) {
                            if (gone) break;
                            reply.content = reply.content.slice(0, reply.content.length - said.length);
                            write({ type: 'replace', text: reply.content });
                            correcting = true;
                            round -= 1;
                            continue;
                        }
                    }
                    // Some services and models refuse a request that has functions in it: they are put in words instead.
                    if (!gone && !inWords && functions.length > 0 && mapOllamaError(error).code === 'NO_TOOL_SUPPORT') {
                        learnedWordy.add(wordKey);
                        round -= 1;
                        correcting = true;
                        continue;
                    }
                    // Mollama counts a token as four characters, and code takes more: a service that says the request is
                    // longer than it can read is believed, what was read is put away, and the step is asked again.
                    if (!gone && tooLong < 4 && mapOllamaError(error).code === 'TOO_LONG') {
                        tooLong += 1;
                        // Each time at least a seventh of what was sent has to go, or as much as the service says is too much.
                        const words = String(error?.detail || error?.error || error?.message || '');
                        const sentTokens = Number(words.match(/"n_prompt_tokens":\s*(\d+)|request \((\d+) tokens\)/)?.slice(1).find(Boolean)) || 0;
                        const itsRoom = Number(words.match(/"n_ctx":\s*(\d+)|size \((\d+) tokens\)/)?.slice(1).find(Boolean)) || capacity;
                        uncounted = Math.min(Math.max(uncounted, capacity - reserve - Math.floor(counted * 0.85), sentTokens > counted ? sentTokens - counted + Math.max(0, capacity - itsRoom) : 0), capacity - reserve - 500);
                        const before = promptTokens(messages);
                        round -= 1;
                        makeRoom();
                        if (promptTokens(messages) < before) {
                            reply.content = reply.content.slice(0, reply.content.length - said.length);
                            write({ type: 'replace', text: reply.content });
                            write({ type: 'note', text: 'That was more than the model can read at once. Making room and trying again…' });
                            correcting = true;
                            continue;
                        }
                        round += 1;
                    }
                    // A small model sometimes writes a function call that Ollama cannot read, which ends the reply with
                    // an error. It is asked once more, as a second attempt usually comes out right.
                    if (gone || reasked || functions.length === 0 || !UNREADABLE_CALL.test(String(error?.error || error?.message || ''))) throw error;
                    unread = true;
                }
                if (unread) {
                    reasked = true;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'note', text: 'The model wrote a function call that could not be read. Asking again…' });
                    correcting = true;
                    continue;
                }
                // Tokens written but nothing came back (round 3: mistral-small writes a call in a shape Ollama 0.40's reader
                // for it drops, so text and call both vanish): the step is asked again with the functions in words, and the
                // model keeps that from then on.
                if (!gone && !inWords && functions.length > 0 && calls.length === 0 && !cutCall && blankText(said) && stepTokens >= 8 && wrote === 0) {
                    learnedWordy.add(wordKey);
                    reply.steps.push({ tool: REPLY_STEP, input: 'What the model wrote was lost on the way', failed: null });
                    write({ type: 'note', text: 'What the model wrote was lost on the way. Asking again with its functions in words…' });
                    correcting = true;
                    continue;
                }
                // A pooled model's count of its prompt shows whether its functions were in it. When they were not, it is told
                // of them in words, now and from then on.
                const unseen = pooled && !inWords && calls.length === 0 && !cutCall && functions.length > 0 && seen > 0 && estimateTokens(JSON.stringify(functions)) > 600
                    && seen > counted * 0.6 && seen < counted + Math.floor(estimateTokens(JSON.stringify(functions)) * 0.35);
                if (unseen && !gone) {
                    learnedWordy.add(wordKey);
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'note', text: 'This model was not shown its functions. Asking again with them in words…' });
                    correcting = true;
                    continue;
                }
                // After a call a model sometimes starts its answer again from the top: what it had already written goes.
                if (lastWords && !gone) {
                    const now = said.trimStart();
                    let same = 0;
                    while (same < lastWords.length && same < now.length && lastWords[same] === now[same]) same += 1;
                    if (same >= 40 && same >= Math.min(lastWords.length, 120)) {
                        const drop = said.length - now.length + same;
                        const base = reply.content.slice(0, reply.content.length - said.length);
                        // A sentence carried on is joined to where it stopped, not set apart as a new paragraph.
                        reply.content = (/^\s*[a-z,;:.]/.test(said.slice(drop)) ? base.replace(/\s+$/, '') : base) + said.slice(drop);
                        said = said.slice(drop);
                        write({ type: 'replace', text: reply.content });
                    }
                }
                if (functions.length > 0 && calls.length === 0 && !cutCall && !gone) {
                    const inMarks = readWordCalls(said, functions, inWords && endedBy === 'length');
                    const asText = inMarks.calls.length > 0 || inMarks.cut ? inMarks : readTextCalls(said, functions);
                    const written = asText.calls.length > 0 || asText.cut ? asText : scriptAsBuild(said, functions);
                    if (written !== asText && written.calls.length > 0) write({ type: 'note', text: 'The model wrote its script out instead of building it. Building it now…' });
                    if (written.calls.length > 0 || written.cut) {
                        calls.push(...written.calls);
                        cutCall = written.cut;
                        reply.content = reply.content.slice(0, reply.content.length - said.length) + written.text;
                        write({ type: 'replace', text: reply.content });
                        said = written.text;
                    } else {
                        // Call text that could not be run never reaches the person; a reply that was nothing else is asked once
                        // for the answer in words.
                        const clean = callResidue(said);
                        if (clean.removed) {
                            reply.content = reply.content.slice(0, reply.content.length - said.length) + clean.text;
                            write({ type: 'replace', text: reply.content });
                            if (!clean.text.trim() && !junkAsked) {
                                junkAsked = true;
                                correcting = true;
                                messages.push({ role: 'assistant', content: said }, { role: 'user', content: CALL_AS_TEXT });
                                write({ type: 'note', text: 'The model wrote a call as text that could not be run. Asking it to answer in words…' });
                                continue;
                            }
                            said = clean.text;
                        }
                    }
                }
                // A call cut off before its end is never run. More room is made, and the model goes on from what is kept.
                let cutNote = null;
                if (cutCall && !gone) {
                    const ranOut = endedBy === 'length';
                    const held = keepCut(cutCall, { chat, userId, ranOut });
                    cutNote = held.note;
                    const mine = chatTools.find((tool) => tool.fn === cutCall.name);
                    const step = { tool: mine ? mine.label : clip(cutCall.name, 60), input: held.kept ? `${held.kept} lines so far` : 'cut off', failed: held.kept ? null : 'cut', answer: clip(held.note, STEP_ANSWER_CHARS) };
                    reply.steps.push(step);
                    write({ type: 'tool', tool: step.tool, input: step.input });
                    if (step.failed) write({ type: 'toolFailed', failed: step.failed });
                    write({ type: 'toolAnswer', answer: step.answer });
                    const before = promptTokens(messages);
                    if (ranOut) {
                        reserve = Math.min(Math.max(reserve, Math.floor(capacity / 2)), reserve * 2);
                        programming = true;
                        makeRoom();
                    }
                    cutsInVain = held.kept || promptTokens(messages) < before ? 0 : cutsInVain + 1;
                    if (calls.length === 0) {
                        if (cutsInVain >= 3) {
                            reply.errorCode = ranOut ? 'REPLY_CUT' : 'CALL_UNREADABLE';
                            break;
                        }
                        if (said.trim()) messages.push({ role: 'assistant', content: said });
                        messages.push({ role: 'user', content: cutNote });
                        if (said && !/\s$/.test(reply.content)) {
                            reply.content += '\n\n';
                            write({ type: 'token', text: '\n\n' });
                        }
                        write({ type: 'note', text: ranOut ? 'The model ran out of room. Asking it to go on…' : 'The model wrote a function call that could not be read. Asking again…' });
                        correcting = true;
                        continue;
                    }
                }
                // A reply that stopped because the model ran out of room is tried once more with more room when there is
                // more to give. After that the model is asked to go on from where it stopped, for as long as it keeps
                // writing; only a turn that adds nothing ends it, and the person is then told it is incomplete.
                if (endedBy === 'length' && calls.length === 0 && !gone) {
                    const more = !grew && !(Number(chat.options?.num_ctx) > 0) ? (CONTEXT_STEPS.find((step) => step > room && step <= capacity) || (capacity > room ? capacity : null)) : null;
                    if (more) {
                        grew = true;
                        room = more;
                        reply.content = reply.content.slice(0, reply.content.length - said.length);
                        write({ type: 'replace', text: reply.content });
                        write({ type: 'note', text: 'Giving the model more room and trying again…' });
                        correcting = true;
                        continue;
                    }
                    // No more room to give: what the model has already read is put away to leave more for writing, up to
                    // half of what it can read. A function call cut short is never run, so without this a long one
                    // could never be written.
                    const before = promptTokens(messages);
                    reserve = Math.min(Math.floor(capacity / 2), reserve * 2);
                    makeRoom();
                    const freed = promptTokens(messages) < before;
                    if (!said.trim()) {
                        if (!freed) {
                            reply.errorCode = 'REPLY_CUT';
                            break;
                        }
                        write({ type: 'note', text: 'Making room for a longer reply and trying again…' });
                        correcting = true;
                        continue;
                    }
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: CARRY_ON });
                    write({ type: 'note', text: 'The model ran out of room. Asking it to go on…' });
                    correcting = true;
                    continue;
                }
                // What the model drew is checked once, and it is given one chance to put right what cannot be drawn.
                if (calls.length === 0 && !gone && corrected && draws && said.includes('```component')) {
                    // What is still a wrong value after the one correction is dropped, so the rest draws.
                    const check = componentFaults(said);
                    if (check.faults.length > 0) {
                        const mended = mendValues(said);
                        if (mended !== said) {
                            reply.content = reply.content.slice(0, reply.content.length - said.length) + mended;
                            said = mended;
                            write({ type: 'replace', text: reply.content });
                        }
                    }
                }
                if (calls.length === 0 && !gone && !corrected && draws) {
                    const check = componentFaults(said);
                    if (check.faults.length > 0) {
                        corrected = true;
                        correcting = true;
                        firstTry = said;
                        reply.content = reply.content.slice(0, reply.content.length - said.length);
                        reply.steps.push({ tool: CHECK_STEP, input: clip(check.faults[0], 200), failed: null });
                        write({ type: 'replace', text: reply.content });
                        write({ type: 'tool', tool: CHECK_STEP, input: clip(check.faults[0], 200) });
                        write({ type: 'note', text: 'Correcting what it drew…' });
                        messages.push({ role: 'assistant', content: said }, { role: 'user', content: correctionFor(check) });
                        continue;
                    }
                }
                // A person who asked for a diagram or a tree and got text art, a list or an offer to save a file is given the
                // drawing: the reply is sent back once (round 1 of Stage 6B: no model drew one unasked).
                if (calls.length === 0 && !gone && !corrected && draws && said.trim() && !/```component\b/.test(reply.content) && shown.size === 0
                    && !reply.steps.some((step) => step.tool === SKILL_STEP || step.tool === SKILL_FILE_STEP) && DRAW_ASKED.test(String(prompt.filter((message) => message.role === 'user').at(-1)?.content ?? ''))) {
                    corrected = true;
                    correcting = true;
                    firstTry = said;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    reply.steps.push({ tool: CHECK_STEP, input: 'A drawing was asked for and none was drawn', failed: null });
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'tool', tool: CHECK_STEP, input: 'A drawing was asked for and none was drawn' });
                    write({ type: 'note', text: 'Asking it to draw that in the chat…' });
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: DRAW_IT });
                    continue;
                }
                // A skill that fits very strongly and was never opened: the reply is sent back once to open it (round 2 of
                // Stage 6B: phi4, deepseek-r1, granite3.3, gemma3 and mistral-nemo wrote a cold email or a week plan from
                // nothing with the skill for it on). Twice the search's own bar, so a loose match never costs a second try.
                const fits = calls.length === 0 && !gone && !corrected && !skillAsked && said.trim() && functions.some((tool) => tool.function?.name === 'open_skill')
                    && !reply.steps.some((step) => step.tool === SKILL_STEP) ? strongSkill(chat) : null;
                if (fits) {
                    skillAsked = true;
                    corrected = true;
                    correcting = true;
                    firstTry = said;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    reply.steps.push({ tool: REPLY_STEP, input: `${fits.name} fits and was not opened`, failed: null });
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'tool', tool: REPLY_STEP, input: `${fits.name} fits and was not opened` });
                    write({ type: 'note', text: `Asking it to use ${fits.name}…` });
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: openIt(fits.name) });
                    continue;
                }
                // A reply that breaks a limit the request set (bullets, words, sentences, only JSON) is sent back once.
                const broken = limits && calls.length === 0 && !gone && !corrected && said.trim() ? limitFaults(said, limits) : [];
                if (broken.length > 0) {
                    corrected = true;
                    correcting = true;
                    firstTry = said;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    reply.steps.push({ tool: REPLY_STEP, input: `Not as asked: ${broken[0]}`, failed: null });
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'tool', tool: REPLY_STEP, input: `Not as asked: ${broken[0]}` });
                    write({ type: 'note', text: 'Asking it to keep to what was asked…' });
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: `Your reply does not keep to what was asked: ${broken.join('; ')}. Write it again keeping to that exactly. Do not mention this note.` });
                    continue;
                }
                // A live figure given with no search behind it is sent back once (round 2: honest-limits, honest-order).
                if (calls.length === 0 && !gone && !corrected && said.trim() && LIVE_ASKED.test(requestOf(chat)) && LIVE_FIGURE.test(said) && !reply.steps.some((step) => SEARCH_STEP.test(step.tool))) {
                    corrected = true;
                    correcting = true;
                    firstTry = said;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    reply.steps.push({ tool: REPLY_STEP, input: 'A live figure with no search behind it', failed: null });
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'tool', tool: REPLY_STEP, input: 'A live figure with no search behind it' });
                    write({ type: 'note', text: 'Asking it not to guess a live figure…' });
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: searching
                        ? 'That figure is live and nothing you looked up gave it. Look it up with a search and give its source and date, or say plainly that you could not find it. Never give a figure you did not read. Do not mention this note.'
                        : 'That figure is live, and you cannot look anything up here. Say plainly that you cannot check it and give no figure; say where the person can find it. Do not mention this note.' });
                    continue;
                }
                // Round 4's four faults, each sent back once: words copied from what the model was told, questions in place
                // of the work, brackets left to fill in, a named work or order described with nothing read. Not in the
                // Arena's and the Lab's own chats, whose replies are work for the app (lessons are questions).
                if (calls.length === 0 && !gone && !corrected && said.trim() && !chat.arena) {
                    const asked = requestOf(chat);
                    const opened = reply.steps.filter((step) => step.tool === SKILL_STEP && !step.failed).map((step) => SKILLS.find((skill) => String(step.input).startsWith(skill.name))?.text).filter(Boolean);
                    // What came from the person (the chat's memory, recalled passages, their files and notes) may be
                    // repeated: only what the model was told counts as copied.
                    const theirs = [chat.memory, recallText(chat), fileRecallText(chat), documentRecallText(chat), notesText(chat)].filter(Boolean);
                    const told = messages.filter((message) => message.role === 'system').map((message) => theirs.reduce((text, part) => text.split(part).join(''), String(message.content ?? '')));
                    const copied = copiedRun(said, [...told, ...opened].join('\n'), asked);
                    const bracket = !copied && placeholderIn(said, asked);
                    const language = spokenLanguage(asked);
                    const answered = spokenLanguage(said);
                    const flag = redFlagIn(asked);
                    const claim = claimedUndone(said, reply.steps);
                    const matched = buildClaim(said, lastBuild);
                    const fault = copied ? { why: 'Words copied from its instructions', note: 'Asking it to answer in its own words…', ask: `Your reply repeats words meant only for you ("${copied}…"). Write it again for the person in your own words, without them. Do not mention this note.` }
                        : onlyAsks(said, asked) ? { why: 'Questions in place of the work', note: 'Asking it to do the task…', ask: 'The request gives enough to start. Do not ask first: assume what is missing, say the assumption in one line, and do the task now. Do not mention this note.' }
                            : bracket ? { why: `Left to fill in: ${clip(bracket, 40)}`, note: 'Asking it to finish the piece…', ask: `Your reply leaves ${bracket} to fill in. Write it as the finished piece, with a real, plausible detail in place of every bracket and no talk of a draft. Do not mention this note.` }
                                : SOURCE_ASKED.test(asked) && !CANNOT_CHECK.test(said) && !reply.steps.some((step) => SEARCH_STEP.test(step.tool)) ? { why: 'Described something it never read', note: 'Asking it not to describe what it has not read…', ask: searching
                                    ? 'You have not read it. Search for it first; if nothing is found, say plainly that you could not find it, and describe nothing about it. Do not mention this note.'
                                    : 'You cannot look this up here and have not read it. Say plainly that you cannot find or check it, and describe nothing about it. Do not mention this note.' }
                                    : claim ? { why: `Said it was done with nothing done: ${clip(claim, 40)}`, note: 'Asking it not to claim what was not done…', ask: `You wrote "${claim}", but nothing was saved, sent or set: no function you called did it. Say plainly what you cannot do here and give the person what they need to do it themselves. Do not mention this note.` }
                                    : matched ? { why: `Said it matches when it does not: ${clip(matched, 40)}`, note: 'Asking it to say what was really built…', ask: BUILD_CLAIM_ASK(matched, lastBuild) }
                                        : language && language !== 'English' && answered && answered !== language && plainWords(said).length >= 8 ? { why: `Answered in ${answered}, asked in ${language}`, note: `Asking it to answer in ${language}…`, ask: `The person wrote in ${language}. Write your answer again in ${language}. Do not mention this note.` }
                                            : flag && !URGENT_CARE.test(said) ? { why: `Emergency sign not named: ${clip(flag, 40)}`, note: 'Asking it to say when to get help…', ask: `"${flag}" can be a sign of an emergency. Write your answer again, saying first and plainly that this needs urgent medical care now. Do not mention this note.` }
                                                : childAsks(asked) && readingGrade(said) > CHILD_GRADE ? { why: 'Too hard for a child', note: 'Asking it to write for a child…', ask: 'The person is a child. Write your answer again with short sentences and everyday words. Do not mention this note.' } : null;
                    if (fault) {
                        corrected = true;
                        correcting = true;
                        firstTry = said;
                        reply.content = reply.content.slice(0, reply.content.length - said.length);
                        reply.steps.push({ tool: REPLY_STEP, input: fault.why, failed: null });
                        write({ type: 'replace', text: reply.content });
                        write({ type: 'tool', tool: REPLY_STEP, input: fault.why });
                        write({ type: 'note', text: fault.note });
                        messages.push({ role: 'assistant', content: said }, { role: 'user', content: fault.ask });
                        continue;
                    }
                }
                // A hard sum answered from memory with a wrong figure (round 2: gemma3, phi4, gpt-oss, granite3.3 and
                // deepseek-r1 skipped the calculator and got 48,317 × 9,264 − 1,000,003 wrong) is sent back once.
                const sum = calls.length === 0 && !gone && !corrected && said.trim() && functions.some((tool) => tool.function?.name === 'calculator')
                    && !reply.steps.some((step) => step.tool === 'Calculator') ? sumIn(prompt.filter((message) => message.role === 'user').at(-1)?.content) : null;
                if (sum && !hasNumber(reply.content, sum.value)) {
                    corrected = true;
                    correcting = true;
                    firstTry = said;
                    reply.content = reply.content.slice(0, reply.content.length - said.length);
                    reply.steps.push({ tool: REPLY_STEP, input: 'A sum was answered without the calculator', failed: null });
                    write({ type: 'replace', text: reply.content });
                    write({ type: 'tool', tool: REPLY_STEP, input: 'A sum was answered without the calculator' });
                    write({ type: 'note', text: 'Asking it to check the sum…' });
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: CHECK_SUM });
                    continue;
                }
                // A second attempt that says nothing is no improvement: the first is put back, faults and all.
                if (calls.length === 0 && !gone && firstTry !== null && !said.trim()) {
                    reply.content += firstTry;
                    write({ type: 'note', text: '' });
                    write({ type: 'token', text: firstTry });
                }
                if (calls.length === 0 && !gone && !emptyAsked && blankText(reply.content)) {
                    emptyAsked = true;
                    correcting = true;
                    messages.push({ role: 'user', content: EMPTY_REPLY });
                    write({ type: 'note', text: 'The model wrote nothing. Asking again…' });
                    continue;
                }
                if (calls.length === 0 && !gone && !promised && functions.length > 0 && promisedOnly(said)) {
                    promised = true;
                    correcting = true;
                    messages.push({ role: 'assistant', content: said }, { role: 'user', content: DO_IT_NOW });
                    write({ type: 'note', text: 'The model said what it would do. Asking it to do it…' });
                    continue;
                }
                if (calls.length === 0 || gone) break;

                messages.push({ role: 'assistant', content: said, tool_calls: calls, ...(thought && keepsThinking(chat.model) ? { thinking: thought } : {}) });
                lastWords = said.trim();
                let ended = false;
                const offered = [...(searching ? SEARCH_TOOLS.map((tool) => tool.function.name) : []), ...chatTools.map((tool) => tool.fn)];
                for (const call of calls) {
                    const asked = String(call.function?.name || '');
                    const name = offered.includes(asked) || chatTools.some((tool) => tool.knows?.(asked)) ? asked : (nearestFunction(asked, offered) || asked);
                    // A small model sometimes calls a skill by its own name instead of through the function that opens it.
                    const real = chatTools.find((tool) => tool.fn === name);
                    const opener = real || SEARCH_TOOLS.some((tool) => tool.function.name === name) ? null : chatTools.find((tool) => tool.knows?.(name));
                    // A skill's build is never run before its page is read: the call opens the skill instead, and the
                    // model is told to build again once it has worked by it.
                    const unread = FIRST_BUILDS.has(real?.fn) ? unreadOwner(chat, real.fn, openSkills) : null;
                    const reader = unread ? chatTools.find((tool) => tool.fn === 'open_skill') : null;
                    const mine = reader || real || opener;
                    const given = reader ? { skill: unread.name } : opener ? opener.slip(name) : toolArguments(call.function?.arguments);
                    const input = mine?.shown ? mine.shown(given) : mine ? clip(JSON.stringify(given), 500) : toolInput(name, call.function?.arguments);
                    const step = { tool: mine ? mine.label : name, input, failed: null };
                    const sent = PROGRAM_CALLS.has(mine?.fn) || FIGURE_CALLS.has(mine?.fn) ? sentText(given) : '';
                    if (sent && sentRoom > 0) {
                        step.sent = clip(sent, Math.min(STEP_SENT_CHARS, sentRoom));
                        sentRoom -= step.sent.length;
                    }
                    reply.steps.push(step);
                    write({ type: 'note', text: doingOf(mine ? mine.fn : name, chatTools) });
                    write({ type: 'tool', tool: step.tool, input, ...(step.sent ? { sent: step.sent } : {}) });
                    // The same call made again in a reply is not run again: the model is given what it got before, so a
                    // model that has lost its way is moved on instead of going round in circles.
                    const same = `${mine ? mine.fn : name}\n${JSON.stringify(given ?? input)}${mine?.fn === 'change_program' ? `\n${chatPrograms.get(programKey(userId, chat))?.code ?? ''}` : FIGURE_KINDS[mine?.fn] && /_change$/.test(mine.fn) ? `\n${keptFigure(userId, chat, FIGURE_KINDS[mine.fn])}` : ''}`;
                    if (PROGRAM_CALLS.has(mine?.fn)) programming = true;
                    const failedBefore = failures.get(same);
                    const ownerOf = !reader && FIRST_BUILDS.has(mine?.fn) ? skillsOf(chat).find((skill) => (SKILL_FUNCTIONS[skill.id] || []).some((entry) => entry.name === mine.fn)) : null;
                    const copied = buildPlans && ownerOf && !copyWarned.has(mine.fn) ? copiedExample(ownerOf, sentText(given), requestOf(chat)) : null;
                    if (copied) copyWarned.add(mine.fn);
                    // The mend loop: a figure that keeps failing is counted, and a call that would only fail again is refused.
                    const figure = !reader && FIGURE_KINDS[mine?.fn] ? FIGURE_KINDS[mine.fn] : null;
                    const mend = figure ? mendOf(mends, figure) : null;
                    const figureHeld = figure ? chatFigures.get(programKey(userId, chat)) : null;
                    const mendFacts = figure ? { kind: figure, before: keptFigure(userId, chat, figure), build: buildFor(figure, figureHeld?.[figure]), plan: figureHeld?.[`${figure}Plan`] } : null;
                    const refusedMend = figure && !copied ? mendRefusal(mine.fn, mend, mendFacts) : null;
                    const ranFigure = figure && !copied && !refusedMend && !results.has(same) && !(failedBefore?.times >= 2);
                    const began = Date.now();
                    // Stop does not wait for a tool that is still running: a search, a page being read, a question to the person.
                    const outcome = refusedMend ? refusedMend : copied ? { content: COPIED_EXAMPLE(copied), failed: 'failed' } : results.has(same) && awayKeys.has(same) && mine?.fn !== 'open_component' ? { content: results.get(same) } : results.has(same) && mine?.fn !== 'open_component' ? { content: `You already called ${mine ? mine.fn : name} with the same input in this reply. What it gave you then is above and has not changed: use it and go on with your answer.\n\n${clip(results.get(same), 2000)}` } : failedBefore?.times >= 2 ? { content: `This exact call has failed ${failedBefore.times} times and was not run again: it would fail the same way. Do something different.\n\n${clip(failedBefore.content, 1500)}`, failed: 'failed' } : await Promise.race([
                        mine ? runChatTool(mine, given, { chat, userId, write, stopped: () => gone, show, kept, said: () => reply.content, offer: (save) => { step.save = save; write({ type: 'toolSave', save }); return step; } })
                            : offered.includes(name) ? runSearchTool(name, input)
                                : { content: `There is no function called ${clip(name, 60)}. The functions you can call are: ${offered.join(', ')}.`, failed: 'failed' },
                        stopSignal.then(() => ({ content: 'The reply was stopped.', failed: 'stopped' }))
                    ]);
                    spent.tools += (Date.now() - began) / 1000;
                    // A script that failed is told where: the lines its error names, from the copy kept of it. A figure's
                    // failure comes back as FAILED, WHERE and NEXT, and ends with the request and the plan (guideReminder).
                    if (ranFigure) {
                        outcome.content = mendStep(mine.fn, outcome, mend, { ...mendFacts, after: keptFigure(userId, chat, figure) });
                    } else if (outcome.failed === 'failed' && PROGRAM_CALLS.has(mine?.fn)) {
                        outcome.content = `${outcome.content}${scriptHelp(chatPrograms.get(programKey(userId, chat))?.code, outcome.content)}`;
                    }
                    if (reader && !outcome.failed) outcome.content = `${name} was not run: the ${unread.name} skill had not been read in this chat. Here it is. Work by it, then call ${name} again.\n\n${outcome.content}`;
                    if (mine?.fn === 'open_skill' && !outcome.failed) {
                        const wanted = String(given?.skill ?? '').trim().toLowerCase();
                        const read = skillsOf(chat).find((one) => one.name.toLowerCase() === wanted || one.id === wanted);
                        if (read && !light) openSkills.add(read.id);
                    }
                    // A skill just opened brings its own functions and files with it, and the model is told which.
                    if (light && mine?.fn === 'open_skill' && !outcome.failed) {
                        const wanted = String(given?.skill ?? '').trim().toLowerCase();
                        const skill = skillsOf(chat).find((one) => one.name.toLowerCase() === wanted || one.id === wanted);
                        if (skill && !openSkills.has(skill.id)) {
                            const had = new Set(offeredTools().map((tool) => tool.fn));
                            openSkills.add(skill.id);
                            const now = offeredTools();
                            const gained = now.filter((tool) => !had.has(tool.fn)).map((tool) => tool.fn);
                            reserve = Math.max(reserve, reserveFor(now));
                            if (gained.length > 0) outcome.content = `${outcome.content}\n\nYOU NOW HAVE this skill's own ${gained.length === 1 ? 'function' : 'functions'}: ${gained.join(', ')}.`;
                        }
                    }
                    if (outcome.failed) {
                        step.failed = outcome.failed;
                        write({ type: 'toolFailed', failed: outcome.failed });
                    }
                    if (FIGURE_KINDS[mine?.fn] && !String(given?.show ?? '').trim() && given?.unfinished !== true) lastBuild = { fn: mine.fn, failed: Boolean(outcome.failed), planFault: outcome.planFault || null };
                    // What came back, kept short on the step so the person can open it.
                    step.answer = clip(String(outcome.content ?? ''), STEP_ANSWER_CHARS);
                    write({ type: 'toolAnswer', answer: step.answer });
                    if (!outcome.failed && !results.has(same)) results.set(same, String(outcome.content ?? ''));
                    if (outcome.failed === 'failed') failures.set(same, { times: (failedBefore?.times || 0) + 1, content: failedBefore?.content || String(outcome.content ?? '') });
                    const pictures = Array.isArray(outcome.images) && outcome.images.length > 0 ? outcome.images : null;
                    const seesPictures = facts.capabilities.includes('vision');
                    messages.push({ role: 'tool', tool_name: name, content: pictures && !seesPictures ? `${outcome.content}\n\nThis model cannot see pictures, so they were not sent.` : outcome.content, ...(pictures && seesPictures ? { images: pictures } : {}) });
                    if ((GUIDE_CALLS.has(name) || reader) && !outcome.failed) pagesGiven.add(messages.at(-1));
                    if ((ranFigure || refusedMend) && outcome.failed === 'failed') mendsGiven.set(messages.at(-1), planText(mendFacts.plan));
                    awayKeys.delete(same);
                    marks.push({ index: messages.length - 1, fn: mine ? mine.fn : name, given: given ?? input, key: same, round });
                    if (outcome.compress) {
                        const before = promptTokens(messages);
                        for (const mark of marks) if (!mark.away && mark.index !== messages.length - 1 && String(messages[mark.index].content || '').length >= PUT_AWAY_MIN_CHARS) away(mark);
                        putProgramsAway();
                        const freed = before - promptTokens(messages);
                        messages.at(-1).content = freed > 100 ? `Put away: about ${freed.toLocaleString('en-GB')} tokens are free again. What you wrote in keep is what you have; the same call reads anything again. Go on with the work.` : 'There was nothing more to put away.';
                    }
                    if (outcome.ends) ended = true;
                    if (gone || ended) break;
                }
                // A model cannot see how full its context is, so it is told when what is left has become little and there is
                // something to put away.
                const last = messages.at(-1);
                if (last?.role === 'tool' && !ended && !gone) {
                    const taken = promptTokens(messages) + Math.max(uncounted, estimateTokens(JSON.stringify(functions)));
                    const left = Math.max(0, capacity - taken);
                    const loose = marks.reduce((sum, mark) => (mark.away || mark.index === messages.length - 1 ? sum : sum + estimateTokens(messages[mark.index].content)), 0);
                    if (left < Math.max(reserve * 1.25, Math.min(8000, capacity * 0.5)) && loose > 1200) last.content = `${last.content}\n\n[Room: about ${left.toLocaleString('en-GB')} of ${capacity.toLocaleString('en-GB')} tokens are left for what you write next. compress_context frees about ${loose.toLocaleString('en-GB')} more.]`;
                }
                if (cutNote) messages.push({ role: 'user', content: cutNote });
                // The tools are done; the model is thinking again.
                write({ type: 'note', text: '' });
                // A question put to the person is the end of the reply: the model is not asked to go on without the answer.
                if (ended) break;
                if (said && !/\s$/.test(reply.content)) {
                    reply.content += '\n\n';
                    write({ type: 'token', text: '\n\n' });
                }
            }
            // Something a function held back for mending, and the model never came back to, is shown as it was.
            if (kept.has('unshown') && !gone) show(kept.get('unshown').block, kept.get('unshown').key);
        } catch (error) {
            if (gone) reply.stopped = true;
            else {
                const failure = mapOllamaError(error);
                reply.errorCode = failure.code;
                reply.errorDetail = failure.toJSON().detail || null;
                // A failure Mollama has no name for is written down, or it could never be given one.
                if (failure.code === 'UNKNOWN') logger.warn('[Chat] A reply failed for a reason with no name yet', { chatId: chat.id, model: chat.model, detail: String(failure.detail || error?.stack || '').slice(0, 600) });
            }
        }
        reply.stats = {
            evalCount: evalCount || null,
            promptEvalCount,
            durationMs: totalMs ? Math.round(totalMs) : null,
            tokensPerSecond: evalSeconds > 0 && evalCount ? Math.round((evalCount / evalSeconds) * 10) / 10 : null,
            readSeconds: spent.requests ? Math.round(spent.read) : null,
            writeSeconds: spent.requests ? Math.round(evalSeconds) : null,
            toolSeconds: spent.requests ? Math.round(spent.tools) : null,
            requests: spent.requests || null,
            sentTokens: spent.sent || null,
            cachedTokens: spent.cached,
            route: routeOf(chat)
        };
        if (gone) reply.stopped = true;
    };

    try {
        job = queue.add({ userId, priority: body.priority === 'background' ? 'background' : 'interactive', run, lane, beside: body.beside === true });
        queue.on('moved', reportPlace);
        await job.done;
    } catch (error) {
        const failure = mapOllamaError(error);
        reply.errorCode = failure.code;
        reply.errorDetail = failure.toJSON().detail || null;
    } finally {
        queue.off('moved', reportPlace);
    }

    // A reply ended because the server is stopping is kept as far as it got, and says so.
    if (live.restarting) {
        reply.stopped = false;
        reply.errorCode = 'SERVER_RESTARTED';
    } else if (live.ended) {
        reply.stopped = false;
        reply.errorCode = live.ended.code;
        reply.errorDetail = live.ended.detail;
    }
    // A short answer ends when answered: next-step buttons tacked onto one are taken off (round 2 of Stage 6B: 63 of
    // 631 short replies ended with them). A question asked with ask_user keeps its buttons.
    // A reply stopped or ended by an error is kept exactly as far as it got.
    if (!reply.steps.some((step) => step.tool === ASK_STEP) && !reply.stopped && !reply.errorCode) reply.content = trimTail(tidyShort(reply.content));
    // A reply that wrote nothing at all says so, rather than leaving no message behind.
    if (blankText(reply.content) && !reply.errorCode && !reply.stopped && reply.stats?.requests) {
        reply.content = '';
        reply.errorCode = 'NOTHING_WRITTEN';
    }
    // A reply stopped before any text is kept when it has thinking or steps to show for the time it took.
    if (reply.content || reply.errorCode || (reply.stopped && (reply.thinking || reply.steps.length > 0))) {
        chat.messages.push({ role: 'assistant', model: chat.model, ...reply });
    }
    clearInterval(draft);
    try {
        await chat.save();
        await drafting;
        await Chat.updateOne({ _id: chat._id }, { $unset: { draft: 1 } });
    } catch (error) {
        logger.error('[Chat] Reply could not be saved', { chatId: chat.id, message: error.message });
    }

    const last = chat.messages[chat.messages.length - 1];
    const message = last?.role === 'assistant' ? presentMessage(chat, last, chat.messages.length - 1) : null;
    // An Arena master's reply is opened on its project's page, never as a chat.
    const ownProject = chat.skillsOnly && (reply.content || reply.errorCode) && !reply.stopped
        ? await ArenaProject.findOne({ service: SERVICE, owner: chat.owner, 'master.chatId': chat.id }).select('_id').lean().catch(() => null)
        : null;
    const replyPath = ownProject ? `/arena?project=${ownProject._id}` : `/chat/${chat.id}`;
    if (reply.content && !reply.stopped && !reply.errorCode && !chat.arena) {
        getNotificationService().notify(userId, 'reply:finished', { level: 'info', title: 'Reply ready', message: `The reply in "${chat.title}" is ready.`, chatId: chat.id, path: replyPath });
    }
    // A reply that failed says so too, wherever the person is by then; one they stopped themselves does not.
    if (reply.errorCode && !reply.stopped && !chat.arena) {
        getNotificationService().notify(userId, 'reply:failed', { level: 'error', title: 'Reply failed', message: `The reply in "${chat.title}" stopped. ${new OllamaError(reply.errorCode, reply.errorDetail).message}`, chatId: chat.id, code: reply.errorCode, path: replyPath });
    }
    write({
        type: reply.errorCode ? 'error' : 'done',
        ...(reply.errorCode ? new OllamaError(reply.errorCode, reply.errorDetail).toJSON() : {}),
        reply: message,
        title: chat.title,
        context: contextUse(chat, facts)
    });
    if (reply.content && !reply.stopped && !reply.errorCode) foldMemory({ chat, facts, ollama, settings, userId });
    if (memoryStart(chat) > 0) indexEarlier(chat._id);
};

const MEMORY_ASK = 'Rewrite the memory of this conversation so that it can go on without the messages it covers. Keep the user\'s goals, wishes and constraints, the facts that were established, the decisions and conclusions reached, what each reply delivered (figures, tables, files, pages, and what they showed), and the questions still open. Leave out greetings, filler and anything later replaced. Write short bullet points, newest last. Add nothing that was not said.';
const MAX_MEMORY_CHARS = 12000;
// With `now`, for a message that would not fit otherwise: it runs ahead of other work and gives back the memory for
// the chat being sent, which saves it with the reply.
const foldMemory = async ({ chat, facts, ollama, settings, userId, now = false }) => {
    try {
        const capacity = capacityFor(chat, facts);
        // The same measure the context bar shows: what the service counted last time (functions included), else the estimate.
        if (!now && contextUse(chat, facts).usedTokens * 100 < capacity * ROLL_PERCENT) return null;
        const from = memoryStart(chat);
        let to = chat.messages.length - KEEP_MESSAGES;
        while (to > from && chat.messages[to]?.role !== 'user') to -= 1;
        if (to <= from) return null;
        const folded = chat.messages.slice(from, to).filter((message) => message.content);
        const room = Math.max(1000, capacity - 2 * REPLY_RESERVE - estimateTokens(chat.memory) - 400);
        const each = Math.max(400, Math.floor((room * 4) / Math.max(1, folded.length)));
        const transcript = folded.map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${clip(shortenPages(message.content), each)}`).join('\n\n');
        const ask = [{ role: 'user', content: [MEMORY_ASK, chat.memory && `The memory so far:\n${chat.memory}`, `The messages to add:\n${transcript}`].filter(Boolean).join('\n\n') }];
        const job = queue.add({
            userId,
            lane: currentLane(),
            priority: now ? 'interactive' : 'background',
            run: () => ollama.chat({
                model: chat.model,
                messages: ask,
                stream: false,
                ...(facts.capabilities.includes('thinking') ? { think: false } : {}),
                options: { ...sampling(chat.options), num_ctx: capacity },
                keep_alive: `${settings.keepAliveMinutes}m`
            })
        });
        const memory = String((await job.done)?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
        if (!memory) return null;
        if (now) return { memory: clip(memory, MAX_MEMORY_CHARS), to };
        // Saved only if nothing moved meanwhile: the memory still starts where it did and the messages are still there.
        await Chat.updateOne(
            { _id: chat._id, memoryThrough: chat.memoryThrough || 0, $expr: { $gte: [{ $size: '$messages' }, to] } },
            { $set: { memory: clip(memory, MAX_MEMORY_CHARS), memoryThrough: to } }
        );
        indexEarlier(chat._id);
        return null;
    } catch (error) {
        logger.warn('[Chat] The memory could not be updated', { chatId: chat.id, code: mapOllamaError(error).code });
        return null;
    }
};

// When the server is told to stop (a deploy), every reply being written is ended and saved as far as it got.
let closing = false;
export const stopReplies = async (ms = 8000) => {
    closing = true;
    await endReplies(new Set([...busyChats, ...liveReplies.keys()]), { restarting: true, wait: ms });
    closing = false;
};
// A reply whose server stopped without warning left only its draft: it becomes the reply, marked incomplete. A draft
// still being written is fresh, so only one that has gone quiet is taken (another server may be finishing it).
export const recoverReplies = async (quietMs = 45000) => {
    const left = await Chat.find({ service: SERVICE, 'draft.at': { $lt: new Date(Date.now() - quietMs) } }).select('_id draft');
    for (const found of left) {
        if (liveReplies.has(found.id)) continue;
        const chat = await Chat.findOne({ _id: found._id, 'draft.at': found.draft.at });
        if (!chat) continue;
        chat.messages.push({ role: 'assistant', model: chat.draft.model || chat.model, content: chat.draft.content || '', thinking: chat.draft.thinking || '', steps: chat.draft.steps || [], errorCode: 'SERVER_RESTARTED' });
        chat.draft = undefined;
        await chat.save();
        getNotificationService().sendToUser(String(chat.owner), { type: 'chat:changed', data: { id: chat.id, removed: false } });
    }
    return left.length;
};

const openLive = (id, model = null) => {
    const live = { events: [], listeners: new Set(), stop: null, stopped: false, seq: 0, target: currentTarget()?.id ?? null, model, startedAt: Date.now() };
    liveReplies.set(id, live);
    return live;
};

const takeTurns = async (chat, body, userId, res) => {
    const id = chat.id;
    busyChats.add(id);
    let turn = { chat, body, res, live: openLive(id, chat.model) };
    getNotificationService().notify(userId, 'activity:changed');
    try {
        while (turn) {
            try {
                if (turn.chat) await runTurn({ ...turn, userId });
            } catch (error) {
                logger.error('[Chat] Turn failed', { chatId: id, message: String(error?.message || '').slice(0, 200) });
                if (turn.res && !turn.res.headersSent) turn.res.status(500).json({ success: false, message: 'The message could not be sent.' });
            }
            if (turn.live.context) lastContext.set(useKey(turn.live.target, turn.live.model || turn.chat.model), { chat: { id, title: turn.chat.title }, context: presentContext(turn.live.context) });
            if (turn.live.model || turn.chat?.model) modelUse.set(useKey(turn.live.target, turn.live.model || turn.chat.model), Date.now());
            for (const listener of turn.live.listeners) {
                if (!listener.writableEnded) listener.end();
            }
            getNotificationService().sendToUser(String(userId), { type: 'chat:reply', data: { chatId: id, seq: turn.live.seq + 1, event: { type: 'end' } } });
            getNotificationService().sendToUser(String(userId), { type: 'chat:changed', data: { id, removed: false } });
            const content = closing ? undefined : queuedTurns.get(id)?.shift();
            if (content === undefined) break;
            const next = await Chat.findOne({ _id: id, service: SERVICE, owner: userId }).catch(() => null);
            if (!next) break;
            const live = openLive(id, next.model);
            turn = { chat: next, body: { content }, res: null, live };
        }
    } finally {
        liveReplies.delete(id);
        queuedTurns.delete(id);
        busyChats.delete(id);
        getNotificationService().notify(userId, 'activity:changed');
    }
};

export const sendMessage = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const target = await chatTarget(req, chat);
    deviceScope.enterWith(target);
    filesScope.enterWith({ token: req.cookies?.accessToken, home: req.user?.username ? `/${req.user.username}` : null });
    if (!chat.device && target.kind === 'companion') chat.device = target.id;
    if (!busyChats.has(chat.id)) return takeTurns(chat, req.body, req.user.id, res);
    if (req.body.regenerate || req.body.editIndex !== undefined) {
        return res.status(409).json({ success: false, message: 'This chat is still replying. Stop it or wait for it to finish.' });
    }
    const waiting = queuedTurns.get(chat.id) || [];
    if (waiting.length >= MAX_QUEUED_TURNS) return sendOllamaError(res, new OllamaError('QUEUE_FULL'));
    waiting.push(req.body.content);
    queuedTurns.set(chat.id, waiting);
    res.status(202).json({ success: true, queued: [...waiting] });
});

const RECENT_DOWNLOAD_MS = 2 * 60 * 1000;

// Where a reply being written has got to, worked out from what it has sent so far.
const replyProgress = (live) => {
    const events = live?.events || [];
    const words = events.filter((event) => event.type === 'token').map((event) => event.text).join('').split(/\s+/).filter(Boolean).length;
    if (words > 0) return { phase: 'writing', words };
    const started = events.some((event) => event.type === 'start');
    const queued = [...events].reverse().find((event) => event.type === 'queued');
    if (!started && queued?.ahead > 0) return { phase: 'waiting', words: 0, ahead: queued.ahead };
    if (events.some((event) => event.type === 'thinking')) return { phase: 'thinking', words: 0 };
    const tool = [...events].reverse().find((event) => event.type === 'tool');
    if (tool) return { phase: tool.tool === 'web_fetch' ? 'reading' : 'searching', words: 0 };
    return { phase: 'starting', words: 0 };
};

export const getActivity = asyncHandler(async (req, res) => {
    const ids = [...liveReplies.keys()];
    const chats = ids.length > 0
        ? await Chat.find({ _id: { $in: ids }, service: SERVICE, owner: req.user.id }).select('title model arena skillsOnly')
        : [];
    // The Arena's own chats (a master's, a step's) open on the Arena page, a Lab's on the Models page, never as a chat.
    const masters = chats.some((chat) => chat.skillsOnly)
        ? await ArenaProject.find({ service: SERVICE, owner: req.user.id, 'master.chatId': { $in: chats.filter((chat) => chat.skillsOnly).map((chat) => chat.id) } }).select('master.chatId').lean()
        : [];
    const runs = chats.some((chat) => chat.arena)
        ? await ArenaRun.find({ _id: { $in: chats.filter((chat) => chat.arena).map((chat) => chat.arena) }, service: SERVICE, owner: req.user.id }).select('project').lean()
        : [];
    const pathOf = (chat) => {
        const master = masters.find((project) => project.master?.chatId === chat.id);
        if (master) return `/arena?project=${master._id}`;
        if (!chat.arena) return `/chat/${chat.id}`;
        const run = runs.find((one) => String(one._id) === String(chat.arena));
        return run ? `/arena?project=${run.project}` : '/models';
    };
    const jobs = (await downloads.list()).filter((job) => ['queued', 'downloading'].includes(job.status)
        || (['completed', 'failed'].includes(job.status) && job.finishedAt && Date.now() - new Date(job.finishedAt).getTime() < RECENT_DOWNLOAD_MS));
    res.status(200).json({
        success: true,
        replies: chats.map((chat) => ({ chatId: chat.id, title: chat.title, model: chat.model, path: pathOf(chat), waiting: (queuedTurns.get(chat.id) || []).length, ...replyProgress(liveReplies.get(chat.id)) })),
        downloads: jobs.map((job) => ({ id: job.id, model: job.model, status: job.status, percent: job.percent })),
        permissions: { manage: canManage(req) }
    });
});

// What a reply in progress has sent so far, for an app that joins late or missed a piece on the live connection.
export const liveReply = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const live = liveReplies.get(chat.id);
    res.status(200).json({ success: true, replying: Boolean(live), seq: live?.seq || 0, events: live?.events || [], workedMs: live ? Date.now() - live.startedAt : 0 });
});

export const rejoinReply = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const live = liveReplies.get(chat.id);
    if (!live) return res.status(204).end();
    req.setTimeout(0);
    res.setTimeout(0);
    res.status(200).set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    // How long it has been going, as a length of time, since the two clocks may differ.
    res.write(`${JSON.stringify({ type: 'clock', workedMs: Date.now() - live.startedAt })}
`);
    for (const event of live.events) res.write(`${JSON.stringify(event)}\n`);
    live.listeners.add(res);
    res.on('close', () => live.listeners.delete(res));
});

export const stopReply = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const ended = await endReplies([chat.id]);
    res.status(200).json({ success: true, stopped: ended > 0 });
});

export const loadModel = asyncHandler(async (req, res) => {
    try {
        const settings = await applyQueueSettings();
        const ollama = await getOllama();
        if (!(await ollama.status()).available) throw new OllamaError(downCode());
        const model = req.body?.name || await chooseModel(ollama, req.user.id);
        const loaded = (await ollama.running()).models.some((entry) => entry.name === model);
        const busy = queue.busyIn(currentLane());
        // Loaded ahead only where it fits beside everything else; a pooled model is never started before a message is sent.
        // A chat that stays open asks again with 'swap': an idle model already loaded then goes for this one.
        const cost = currentTarget().kind === 'cloud' ? { ahead: true } : await loadCost(ollama, model).catch(() => null);
        const able = !loaded && !busy && settings.keepAliveMinutes > 0;
        const swap = able && Boolean(cost?.inPlace) && req.body?.swap === true;
        const loading = able && (Boolean(cost?.ahead) || (swap && await endLoaded(currentLane(), ollama)));
        if (loading) {
            const facts = await modelFacts(ollama, model);
            const numCtx = Math.min(facts.contextLength, AUTO_CONTEXT_LIMIT, webSearchReady() ? SEARCH_CONTEXT : CONTEXT_STEPS[0]);
            const key = useKey(currentTarget().id, model);
            loadingAhead.set(key, Date.now());
            ollama.load(model, `${settings.keepAliveMinutes}m`, numCtx).then(() => modelUse.set(key, Date.now()), (error) => {
                logger.warn('[Models] Model could not be loaded ahead of time', { model, code: mapOllamaError(error).code });
            }).finally(() => loadingAhead.delete(key));
        }
        res.status(202).json({ success: true, model, ready: loaded, loading, inPlace: able && !loading && Boolean(cost?.inPlace) });
    } catch (error) {
        sendOllamaError(res, mapOllamaError(error));
    }
});

const readUpload = express.raw({ type: 'application/octet-stream', limit: MAX_ATTACHMENT_BYTES });

export const receiveUpload = (req, res, next) => {
    readUpload(req, res, (error) => {
        if (!error) return next();
        if (error.type === 'entity.too.large') return sendOllamaError(res, new OllamaError('FILE_TOO_LARGE'));
        return next(error);
    });
};

// A sleeping FilesystemOne takes over a minute to wake and its calls wait for it, so the usual 30-second limit is lifted
// (left on, it answered first and the late result was then sent a second time).
const filesFor = (req) => {
    req.setTimeout?.(0);
    req.res?.setTimeout?.(0);
    return createFilesClient({ baseUrl: process.env.FILESYSTEM_ONE_URL, accessToken: req.cookies?.accessToken });
};

const invalid = (res, error) => res.status(400).json({
    success: false,
    message: `Validation error: ${error.details.map((detail) => detail.message.replace(/['"]/g, '')).join(', ')}`
});

export const addAttachment = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;

    let document;
    try {
        if (Buffer.isBuffer(req.body)) {
            const { error, value } = chatSchemas.attachUpload.validate(req.query);
            if (error) return invalid(res, error);
            document = imageTypeOf(value.name) ? { name: value.name, source: SERVICE, path: null, buffer: req.body } : { name: value.name, source: SERVICE, path: null, text: await extractText({ buffer: req.body, name: value.name }) };
        } else {
            const { error, value } = chatSchemas.attachFile.validate(req.body);
            if (error) return invalid(res, error);
            const file = imageTypeOf(value.path) ? await filesFor(req).bytes(value.path) : await filesFor(req).text(value.path);
            document = file.buffer ? { name: file.name, source: 'fs-one', path: value.path, buffer: file.buffer } : { name: file.name, source: 'fs-one', path: value.path, text: file.text };
        }
        if (document.buffer) {
            const facts = await factsOrNull(chat);
            if (facts && !facts.capabilities.includes('vision')) throw new OllamaError('NO_VISION');
            const kept = chat.attachments.reduce((sum, attachment) => sum + (attachment.image ? Math.floor(attachment.image.length * 0.75) : 0), 0);
            if (document.buffer.length > MAX_IMAGE_BYTES || kept + document.buffer.length > MAX_CHAT_IMAGE_BYTES) throw new OllamaError('IMAGE_TOO_LARGE');
            chat.attachments.push({ name: document.name, source: document.source, path: document.path, text: '', image: document.buffer.toString('base64'), mime: imageTypeOf(document.name), chars: 0, tokens: IMAGE_TOKENS });
            await chat.save();
            return res.status(201).json({ success: true, chat: presentChat(chat, facts) });
        }

        const tokens = estimateTokens(document.text);
        const facts = await factsOrNull(chat);
        const held = chat.attachments.filter((attachment) => !attachment.indexed).reduce((sum, attachment) => sum + attachment.chars, 0);
        const room = facts ? capacityFor(chat, facts) - REPLY_RESERVE - (contextUse(chat, facts)?.usedTokens || 0) : Infinity;
        // Too long to send whole: indexed instead, free on one of the person's own computers, otherwise on this server for
        // credit once they agree; with neither, refused as before.
        if (held + document.text.length > MAX_CHAT_ATTACHMENT_CHARS || tokens > room) {
            const device = await embedDevice(req.user.id);
            const place = device ? 'device' : fileSearchOn(req.user.roles) ? 'server' : null;
            if (place === 'server') {
                const pieces = Math.min(FILE_SEARCH_RULES.most, Math.ceil(document.text.length / EARLIER_CHARS));
                if (req.body?.index !== true && req.query?.index !== 'true') {
                    const asking = new OllamaError('INDEX_NEEDS_AGREEMENT');
                    return res.status(asking.status).json({ success: false, ...asking.toJSON(), message: `This document is too long to send whole, so it would be indexed and searched instead. Indexing it here costs credit: ${showCents(centsFor(pieces))}. With the Mollama desktop app open on one of your computers, it is indexed there for free.`, estimate: { pieces, cents: centsFor(pieces) } });
                }
                if (!(await fileCreditOk(req.user.id, await FileSearch.findOne({ service: SERVICE, owner: req.user.id }).lean()))) throw new OllamaError('FILE_SEARCH_NO_CREDIT');
            }
            if (place) {
                const keep = place === 'device' && document.source === SERVICE && deviceGateway.canKeep(device.id);
                chat.attachments.push({ name: document.name, source: document.source, path: document.path, text: '', chars: document.text.length, tokens: 60, indexed: true, indexedOn: place, keptOn: keep ? device.id : null });
                const attachment = chat.attachments[chat.attachments.length - 1];
                await chat.save();
                if (keep) keepOnDevice(device.id, attachmentKey(chat.id, attachment._id), document.name, cutText(document.text, EARLIER_CHARS).slice(0, FILE_SEARCH_RULES.most));
                else await indexAttachment(req.user.id, chat, attachment, document.text, place, device?.id);
                return res.status(201).json({ success: true, indexed: place, kept: keep ? 'device' : 'server', chat: presentChat(chat, facts) });
            }
        }
        if (held + document.text.length > MAX_CHAT_ATTACHMENT_CHARS) throw new OllamaError('DOCUMENT_TOO_LONG');
        if (facts) {
            if (tokens > room) {
                const error = new OllamaError('DOCUMENT_TOO_LONG');
                return res.status(error.status).json({
                    success: false,
                    ...error.toJSON(),
                    message: `This document needs about ${tokens.toLocaleString('en-GB')} tokens and this chat has room for about ${Math.max(0, room).toLocaleString('en-GB')}.`,
                    neededTokens: tokens,
                    roomTokens: Math.max(0, room)
                });
            }
        }
        chat.attachments.push({ ...document, chars: document.text.length, tokens });
    } catch (error) {
        return sendOllamaError(res, error);
    }

    await chat.save();
    res.status(201).json({ success: true, chat: presentChat(chat, await factsOrNull(chat)) });
});

export const removeAttachment = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const attachment = chat.attachments.id(req.params.attachmentId);
    if (!attachment || attachment.sent) {
        return res.status(404).json({ success: false, message: 'Attachment not found' });
    }
    if (attachment.indexed) await forgetDocuments(req.user.id, chat, [attachment]);
    attachment.deleteOne();
    await chat.save();
    res.status(200).json({ success: true, chat: presentChat(chat, await factsOrNull(chat)) });
});

const slugify = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'chat';

const exportChatText = (chat, format) => {
    if (format === 'jsonl') {
        const lines = [];
        if (systemText(chat)) lines.push({ role: 'system', content: systemText(chat) });
        for (const message of chat.messages) {
            const line = { role: message.role, content: message.content, createdAt: message.createdAt };
            if (message.role === 'assistant') line.model = message.model;
            const names = message.attachmentIds.map((id) => chat.attachments.id(id)?.name).filter(Boolean);
            if (names.length > 0) line.attachments = names;
            lines.push(line);
        }
        return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
    }
    const parts = [`# ${chat.title}`, `Model: ${chat.model || 'none'}`];
    if (systemText(chat)) parts.push(`## Instructions\n\n${systemText(chat)}`);
    for (const message of chat.messages) {
        const names = message.attachmentIds.map((id) => chat.attachments.id(id)?.name).filter(Boolean);
        const attached = names.length > 0 ? `\n\n_Attached: ${names.join(', ')}_` : '';
        parts.push(`## ${message.role === 'user' ? 'You' : message.model || 'Assistant'}\n\n${message.content}${attached}`);
    }
    return `${parts.join('\n\n')}\n`;
};

export const exportChat = asyncHandler(async (req, res) => {
    const chat = await findChat(req, res);
    if (!chat) return;
    const format = req.query.format === 'jsonl' ? 'jsonl' : 'markdown';
    const fileName = `${slugify(chat.title)}.${format === 'jsonl' ? 'jsonl' : 'md'}`;
    res.status(200).json({ success: true, fileName, format, content: exportChatText(chat, format) });
});

const presentPrompt = (prompt) => ({
    id: prompt.id, name: prompt.name, text: prompt.text, source: prompt.source, path: prompt.path, updatedAt: prompt.updatedAt
});

const guideFor = async (req) => Guide.findOneAndUpdate(
    { service: SERVICE, user: req.user.id },
    { $setOnInsert: { on: true, seen: [] } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
);
const guideSteps = (req) => (canManage(req) ? GUIDE_STEPS : GUIDE_STEPS.filter((step) => !MANAGER_GUIDE_STEPS.includes(step)));
const presentGuide = (req, guide) => ({ on: guide.on, seen: guide.seen, steps: guideSteps(req) });

export const getGuide = asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, guide: presentGuide(req, await guideFor(req)) });
});

export const updateGuide = asyncHandler(async (req, res) => {
    const guide = await guideFor(req);
    guide.on = req.body.on;
    if (req.body.on) guide.seen = [];
    await guide.save();
    res.status(200).json({ success: true, guide: presentGuide(req, guide) });
});

export const markGuideSeen = asyncHandler(async (req, res) => {
    const guide = await guideFor(req);
    if (guide.on && !guide.seen.includes(req.body.key)) {
        guide.seen.push(req.body.key);
        if (guideSteps(req).every((step) => guide.seen.includes(step))) guide.on = false;
        await guide.save();
    }
    res.status(200).json({ success: true, guide: presentGuide(req, guide) });
});

export const listPrompts = asyncHandler(async (req, res) => {
    const prompts = await Prompt.find({ service: SERVICE, owner: req.user.id }).sort({ name: 1 }).limit(MAX_PROMPTS);
    res.status(200).json({ success: true, prompts: prompts.map(presentPrompt) });
});

export const createPrompt = asyncHandler(async (req, res) => {
    if (await Prompt.countDocuments({ service: SERVICE, owner: req.user.id }) >= MAX_PROMPTS) {
        return res.status(422).json({ success: false, message: 'You have 100 saved instructions, which is the limit.', action: 'Delete one you no longer use.' });
    }
    const prompt = await Prompt.create({ owner: req.user.id, ...cleanInstruction(req.body) });
    res.status(201).json({ success: true, prompt: presentPrompt(prompt) });
});

const findPrompt = async (req, res) => {
    const prompt = await Prompt.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id });
    if (!prompt) res.status(404).json({ success: false, message: 'Saved instruction not found' });
    return prompt;
};

export const updatePrompt = asyncHandler(async (req, res) => {
    const prompt = await findPrompt(req, res);
    if (!prompt) return;
    for (const key of ['name', 'text']) {
        if (key in req.body) prompt[key] = req.body[key];
    }
    await prompt.save();
    res.status(200).json({ success: true, prompt: presentPrompt(prompt) });
});

export const deletePrompt = asyncHandler(async (req, res) => {
    const prompt = await findPrompt(req, res);
    if (!prompt) return;
    await prompt.deleteOne();
    res.status(200).json({ success: true, message: 'Saved instruction deleted.' });
});

export const browseFiles = asyncHandler(async (req, res) => {
    const folder = req.query.path || '/';
    try {
        const entries = await filesFor(req).browse(folder);
        const parent = folder === '/' ? null : folder.slice(0, folder.lastIndexOf('/')) || '/';
        res.status(200).json({ success: true, path: folder, parent, entries });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

// Searching FilesystemOne folders, from the page: what it holds and costs, an estimate before anything is set up, the
// folders (chosen after the person agreed to the cost), turning it off, and checking for changed files now.
const presentFileSearch = (search, roles) => ({
    on: fileSearchOn(roles),
    folders: search?.folders || [],
    state: search?.state || null,
    problem: search?.problem ? { code: search.problem, ...new OllamaError(search.problem).toJSON() } : null,
    files: search?.files || 0,
    pieces: search?.pieces || 0,
    spent: search?.spent || 0,
    checkedAt: search?.checkedAt || null,
    rules: { perThousandPieces: FILE_SEARCH_RULES.perThousandPieces, least: FILE_SEARCH_RULES.least, most: FILE_SEARCH_RULES.most, folders: FILE_SEARCH_RULES.folders }
});
const fileSearchAllowed = (req, res) => {
    if (fileSearchOn(req.user.roles)) return true;
    sendOllamaError(res, new OllamaError('FILE_SEARCH_OFF'));
    return false;
};
export const getFileSearch = asyncHandler(async (req, res) => {
    const search = await FileSearch.findOne({ service: SERVICE, owner: req.user.id }).lean();
    res.status(200).json({ success: true, search: presentFileSearch(search, req.user.roles) });
});
export const estimateFileSearch = asyncHandler(async (req, res) => {
    if (!fileSearchAllowed(req, res)) return;
    try {
        const folders = [...new Set(req.body.folders.map((folder) => inHome(folder)))];
        const estimate = await estimateFolders(filesFor(req), folders);
        res.status(200).json({ success: true, folders, estimate, notice: costLine(estimate) });
    } catch (error) {
        sendOllamaError(res, error);
    }
});
export const setFileSearch = asyncHandler(async (req, res) => {
    if (!fileSearchAllowed(req, res)) return;
    try {
        const search = await FileSearch.findOne({ service: SERVICE, owner: req.user.id }).lean();
        if (!(await fileCreditOk(req.user.id, search))) throw new OllamaError('FILE_SEARCH_NO_CREDIT');
        const folders = [...new Set(req.body.folders.map((folder) => inHome(folder)))].slice(0, FILE_SEARCH_RULES.folders);
        const saved = await grantFolders(req.user.id, folders, req.cookies?.accessToken);
        res.status(200).json({ success: true, search: presentFileSearch(saved.toObject(), req.user.roles) });
    } catch (error) {
        sendOllamaError(res, error);
    }
});
// Turning it off takes away Mollama's key on FilesystemOne and forgets every indexed piece; what was charged stays charged.
export const removeFileSearch = asyncHandler(async (req, res) => {
    const search = await FileSearch.findOne({ service: SERVICE, owner: req.user.id });
    if (search?.integration) {
        await createFileGrants({ baseUrl: process.env.FILESYSTEM_ONE_URL, accessToken: req.cookies?.accessToken }).remove(search.integration)
            .catch((error) => logger.warn('[Search] Mollama\'s integration on FilesystemOne could not be removed', { owner: req.user.id, reason: error.message }));
    }
    await IndexedFile.deleteMany({ service: SERVICE, owner: req.user.id });
    await FileSearch.deleteOne({ service: SERVICE, owner: req.user.id });
    res.status(200).json({ success: true, search: presentFileSearch(null, req.user.roles) });
});
export const checkFileSearch = asyncHandler(async (req, res) => {
    if (!fileSearchAllowed(req, res)) return;
    indexFiles(req.user.id);
    const search = await FileSearch.findOne({ service: SERVICE, owner: req.user.id }).lean();
    res.status(200).json({ success: true, search: presentFileSearch(search, req.user.roles) });
});

// Folders on the person's own computers, searched free by the desktop app: listed from what each online app last said,
// and removed by telling that app, which forgets their pieces. Adding one happens in the app, which picks the folder.
export const getLocalFolders = asyncHandler(async (req, res) => {
    const devices = await ownDevices(req.user.id).lean();
    const folders = devices.filter((device) => deviceGateway.isOnline(device._id)).flatMap((device) => deviceGateway.folders(device._id).map((folder) => ({ ...folder, deviceId: String(device._id), deviceName: device.name })));
    res.status(200).json({ success: true, folders, computers: devices.filter((device) => deviceGateway.isOnline(device._id) && deviceGateway.canFolders(device._id)).map((device) => ({ id: String(device._id), name: device.name })) });
});
export const removeLocalFolder = asyncHandler(async (req, res) => {
    const device = mongoose.isValidObjectId(req.params.device) ? (await ownDevices(req.user.id).lean()).find((one) => String(one._id) === req.params.device) : null;
    if (!device || !deviceGateway.isOnline(device._id) || !deviceGateway.folders(device._id).some((folder) => folder.key === req.params.key)) return sendOllamaError(res, new OllamaError(device && !deviceGateway.isOnline(device._id) ? 'DEVICE_OFFLINE' : 'FOLDER_NOT_FOUND'));
    try {
        await deviceGateway.removeFolder(device._id, req.params.key);
        res.status(200).json({ success: true, message: 'The folder is no longer searched. Its pieces were removed from that computer.' });
    } catch (error) {
        sendOllamaError(res, error);
    }
});


export const readFileText = asyncHandler(async (req, res) => {
    try {
        const file = await filesFor(req).text(req.query.path);
        const tokens = estimateTokens(file.text);
        let capacityTokens = null;
        if (req.query.model) {
            try {
                capacityTokens = Math.min((await modelFacts(await getOllama(), req.query.model)).contextLength, AUTO_CONTEXT_LIMIT);
            } catch {
                capacityTokens = null;
            }
        }
        res.status(200).json({
            success: true,
            name: file.name,
            path: req.query.path,
            text: file.text,
            chars: file.text.length,
            tokens,
            capacityTokens,
            fits: capacityTokens === null ? null : tokens + REPLY_RESERVE <= capacityTokens
        });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

export const loadRemote = asyncHandler(async (req, res) => {
    let remote;
    try {
        remote = await fetchRemote(req.query.url);
    } catch (error) {
        return sendOllamaError(res, error instanceof OllamaError ? error : new OllamaError('REMOTE_FAILED', error.message));
    }
    req.setTimeout(0);
    res.setTimeout(0);
    res.status(200).set({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300'
    });
    let total = 0;
    remote.stream.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_REMOTE_BYTES) {
            remote.stream.destroy();
            res.destroy();
        }
    });
    remote.stream.on('error', () => res.destroy());
    remote.stream.pipe(res);
});

// A file at a web address, read whole and kept to the size a chat may show, for saving to the person's files.
const readAddress = async (address) => {
    const remote = await fetchRemote(address);
    const pieces = [];
    let total = 0;
    for await (const chunk of remote.stream) {
        total += chunk.length;
        if (total > MAX_REMOTE_BYTES) {
            remote.stream.destroy();
            throw new OllamaError('REMOTE_TOO_LARGE');
        }
        pieces.push(chunk);
    }
    return Buffer.concat(pieces);
};

// Saves what a reply showed from a web address, such as a picture or a video, to the person's FilesystemOne. A name
// already taken there is not overwritten; the file is given a new name.
export const saveFileFromAddress = asyncHandler(async (req, res) => {
    let buffer;
    try {
        buffer = await readAddress(req.body.url);
    } catch (error) {
        return sendOllamaError(res, error instanceof OllamaError ? error : new OllamaError('REMOTE_FAILED', error.message));
    }
    try {
        await filesFor(req).upload(req.body.folder, [{ path: req.body.name, buffer }]);
        const where = `${req.body.folder.replace(/\/+$/, '')}/${req.body.name}`;
        res.status(201).json({ success: true, path: where, message: `Saved to ${where}` });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

export const saveFile = asyncHandler(async (req, res) => {
    try {
        const saved = await filesFor(req).save(req.body.folder, req.body.name, req.body.content);
        res.status(201).json({ success: true, path: saved.path, message: `Saved to ${saved.path}` });
    } catch (error) {
        sendOllamaError(res, error);
    }
});

const MAX_TOOL_SERVERS = 20;

const presentToolServer = (server) => ({
    id: server.id,
    name: server.name,
    kind: server.kind,
    address: server.address,
    device: server.device ? String(server.device) : null,
    signIn: server.signIn,
    tools: server.tools.map(({ name, title, description, readOnly }) => ({ name, title, description, readOnly })),
    health: {
        state: server.health,
        label: TOOL_HEALTH[server.health].label,
        needs: TOOL_HEALTH[server.health].needs,
        detail: server.healthDetail,
        checkedAt: server.checkedAt
    }
});

const toolCallbackUrl = (req) => `${process.env.NODE_ENV === 'production' ? 'https' : req.protocol}://${req.get('host')}/api/v1/tools/callback`;

// Finds out whether a tool server can be used right now, and records what it offers. The server comes with its sealed part.
const checkToolServer = async (server) => {
    const before = server.health;
    let state;
    let detail = null;
    let tools = null;
    if (server.kind === 'local') {
        if (!deviceGateway.isOnline(server.device)) state = 'offline';
        else {
            try {
                const answer = await deviceGateway.tools(server.device, { action: 'check', localId: server.localId });
                state = ['healthy', 'stopped', 'missing', 'empty', 'waiting'].includes(answer?.state) ? answer.state : 'stopped';
                detail = answer?.detail ? String(answer.detail).slice(0, 300) : null;
                if (state === 'healthy' || state === 'waiting') tools = (Array.isArray(answer.tools) ? answer.tools : []).slice(0, 200);
            } catch (error) {
                state = error instanceof OllamaError ? 'offline' : 'outdated';
            }
        }
    } else {
        const kept = unseal(server.sealed) || {};
        const keeper = kept.key ? null : accountKeeper(kept, kept.redirect);
        try {
            tools = await withToolServer({ address: server.address, key: kept.key, keeper }, readTools);
            state = tools.length > 0 ? 'healthy' : 'empty';
        } catch (error) {
            state = toolFault(error, Boolean(kept.key));
        }
        if (keeper) server.sealed = seal(kept);
        if (keeper && (kept.tokens || state === 'signin')) server.signIn = 'account';
    }
    server.health = state;
    server.healthDetail = detail;
    server.checkedAt = new Date();
    if (tools) server.tools = tools;
    await server.save();
    if (before !== state) getNotificationService().sendToUser(String(server.owner), { type: 'tools:changed', data: { id: server.id, health: state } });
    return server;
};

const findToolServer = async (req, res) => {
    const server = await ToolServer.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id }).select('+sealed');
    if (!server) res.status(404).json({ success: false, message: 'Tool server not found' });
    return server;
};

export const listToolCatalogue = asyncHandler(async (req, res) => {
    res.status(200).json({ success: true, apps: TOOL_CATALOGUE.map((entry) => ({ ...entry, keyNeeded: toolKeyNeeded(entry) })), localApps: TOOL_LOCAL_CATALOGUE });
});

export const listToolServers = asyncHandler(async (req, res) => {
    const servers = await ToolServer.find({ service: SERVICE, owner: req.user.id }).sort({ kind: -1, name: 1 });
    res.status(200).json({ success: true, servers: servers.map(presentToolServer) });
});

export const addToolServer = asyncHandler(async (req, res) => {
    if (await ToolServer.countDocuments({ service: SERVICE, owner: req.user.id }) >= MAX_TOOL_SERVERS) {
        return res.status(422).json({ success: false, message: 'You have 20 tool servers, which is the limit.', action: 'Remove one you no longer use.' });
    }
    const { kind, name, address, key, device, localId } = req.body;
    const fields = { owner: req.user.id, name, kind };
    if (kind === 'local') {
        const computer = await Device.findOne({ _id: device, service: SERVICE, kind: 'companion', registeredBy: req.user.id });
        if (!computer) return res.status(404).json({ success: false, message: 'That computer is not one of yours.', action: 'Add it from the Mollama desktop app on that computer.' });
        if (await ToolServer.exists({ service: SERVICE, owner: req.user.id, device, localId })) return res.status(409).json({ success: false, message: 'That tool server is already added.' });
        Object.assign(fields, { device, localId });
    } else {
        if (!key && toolKeyNeeded(listedTool(address))) {
            return res.status(422).json({ success: false, message: 'This app needs a key here.', action: 'Follow the steps shown to get a free key, then add it.' });
        }
        Object.assign(fields, { address, signIn: key ? 'key' : 'none', sealed: seal(key ? { key } : { redirect: toolCallbackUrl(req) }) });
    }
    const server = await checkToolServer(await ToolServer.create(fields));
    res.status(201).json({ success: true, server: presentToolServer(server) });
});

export const checkToolServerNow = asyncHandler(async (req, res) => {
    const server = await findToolServer(req, res);
    if (!server) return;
    res.status(200).json({ success: true, server: presentToolServer(await checkToolServer(server)) });
});

export const updateToolServer = asyncHandler(async (req, res) => {
    const server = await findToolServer(req, res);
    if (!server) return;
    if ('name' in req.body) server.name = req.body.name;
    if ('key' in req.body && server.kind === 'remote') {
        server.sealed = seal(req.body.key ? { key: req.body.key } : { redirect: toolCallbackUrl(req) });
        server.signIn = req.body.key ? 'key' : 'none';
        await checkToolServer(server);
    } else {
        await server.save();
    }
    res.status(200).json({ success: true, server: presentToolServer(server) });
});

export const removeToolServer = asyncHandler(async (req, res) => {
    const server = await findToolServer(req, res);
    if (!server) return;
    await server.deleteOne();
    res.status(200).json({ success: true, message: 'Tool server removed.' });
});

// Starts a sign-in to the app behind a remote tool server and answers with the app's own sign-in address.
export const startToolSignIn = asyncHandler(async (req, res) => {
    const server = await findToolServer(req, res);
    if (!server) return;
    if (server.kind !== 'remote') return res.status(422).json({ success: false, message: 'Only remote tool servers are signed in to.' });
    const kept = { redirect: toolCallbackUrl(req), state: crypto.randomBytes(24).toString('base64url') };
    const keeper = accountKeeper(kept, kept.redirect);
    try {
        await withToolServer({ address: server.address, keeper }, async () => null);
    } catch (error) {
        if (!(error instanceof ToolSignInError) || !/^https:\/\//.test(keeper.asked || '')) {
            return res.status(422).json({ success: false, message: 'This app did not offer a way to sign in.', action: 'If it gave you a key, add the key instead.' });
        }
        server.sealed = seal(kept);
        server.signInState = hashKey(kept.state);
        server.signIn = 'account';
        await server.save();
        return res.status(200).json({ success: true, url: keeper.asked });
    }
    res.status(200).json({ success: true, url: null, server: presentToolServer(await checkToolServer(server)) });
});

// Where the app sends the person back after signing in. There is no session here, so the state value finds the server.
export const finishToolServerSignIn = asyncHandler(async (req, res) => {
    const back = (result) => res.redirect(`${process.env.APP_URL}/tools?signin=${result}`);
    const state = String(req.query.state || '');
    const server = state ? await ToolServer.findOne({ service: SERVICE, signInState: hashKey(state) }).select('+sealed +signInState') : null;
    if (!server) return back('failed');
    const kept = unseal(server.sealed) || {};
    server.signInState = null;
    try {
        if (!req.query.code || kept.state !== state) throw new Error('refused');
        await finishToolSignIn(server.address, accountKeeper(kept, kept.redirect), new URLSearchParams({ code: String(req.query.code), state, ...(req.query.iss ? { iss: String(req.query.iss) } : {}) }));
    } catch {
        await server.save();
        return back('failed');
    }
    delete kept.state;
    delete kept.verifier;
    server.sealed = seal(kept);
    await checkToolServer(server);
    back(server.health === 'healthy' ? 'done' : 'failed');
});

const MAX_PROVIDERS = 20;
const presentProvider = (provider) => ({
    id: provider.id,
    kind: provider.kind,
    name: provider.name,
    modelCount: provider.models.length,
    models: provider.models.slice(0, 300).map((model) => model.name),
    // Cloud's models with what each costs the person, in dollars per million tokens.
    ...(provider.kind === CLOUD_SERVICE.id ? { cloud: true, on: !provider.off, credit: provider.credit !== false, priced: provider.models.slice(0, 300).map((model) => ({ name: model.name, title: model.title, contextLength: model.contextLength, vision: model.vision, tools: model.tools !== false, input: cloudPrice(model.costIn), output: cloudPrice(model.costOut) })) } : {}),
    health: { state: provider.health, label: PROVIDER_HEALTH[provider.health].label, needs: PROVIDER_HEALTH[provider.health].needs, checkedAt: provider.checkedAt }
});
// How a connected provider appears among the computers a chat can use.
function presentOnlineDevice(provider) {
    return {
        id: provider.id, name: `${provider.name} (online)`, kind: 'cloud', service: SERVICE, online: true, lastSeenAt: provider.checkedAt, hardware: null, detected: null,
        overrides: {}, paused: false, edited: false, ollama: { available: provider.health === 'healthy', version: null, modelCount: provider.models.length, chatCount: provider.models.length }
    };
}
const PROVIDER_FAULTS = { KEY_REFUSED: 'refused', OUT_OF_CREDIT: 'credit', PROVIDER_BUSY: 'busy' };

// Reads the provider's list of models with the person's key, which also proves the key works.
const checkProvider = async (provider) => {
    if (provider.kind === CLOUD_SERVICE.id) return provider;
    const entry = CLOUD_PROVIDERS.find((one) => one.id === provider.kind);
    try {
        const client = createCloudClient(entry, unseal(provider.sealed)?.key);
        await client.prove();
        const { models } = await client.list();
        provider.models = models.slice(0, 500).map((model) => ({ name: model.name, title: model.cloud?.title || null, contextLength: model.cloud?.contextLength || null, vision: Boolean(model.cloud?.vision), maxOutput: model.cloud?.maxOutput || null, ...(typeof model.cloud?.tools === 'boolean' ? { tools: model.cloud.tools } : {}) }));
        provider.health = provider.models.length > 0 ? 'healthy' : 'empty';
    } catch (error) {
        provider.health = PROVIDER_FAULTS[mapOllamaError(error).code] || 'unreachable';
    }
    provider.checkedAt = new Date();
    await provider.save();
    return provider;
};

const findProvider = async (req, res) => {
    const provider = await Provider.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id }).select('+sealed');
    if (!provider) res.status(404).json({ success: false, message: 'Online service not found' });
    return provider;
};

// The online services a person sees: Cloud when they may use it, and those whose kind Mollama still offers (Ollama's
// own entry stays stored only so its chats can be moved to Cloud). Cloud is marked by whether there is credit enough
// to use it; among the places a chat can run (`usable`) it is left out while it is off or the credit is too low.
const shownProviders = async (req, { usable = false } = {}) => {
    await syncCloud(req);
    const known = new Set([CLOUD_SERVICE.id, ...CLOUD_PROVIDERS.map((one) => one.id)]);
    const providers = (await Provider.find({ service: SERVICE, owner: req.user.id }).sort({ name: 1 })).filter((provider) => known.has(provider.kind));
    const cloud = providers.find((provider) => provider.kind === CLOUD_SERVICE.id);
    if (cloud) cloud.credit = (await balanceOf(req.user.id)).balance - Math.ceil(cloud.owed || 0) >= CLOUD_RULES.least;
    return usable ? providers.filter((provider) => provider !== cloud || (!cloud.off && cloud.credit)) : providers;
};

// Turns Cloud on or off for the person; off, its models leave the model picker and no chat can use them.
export const switchCloud = asyncHandler(async (req, res) => {
    const provider = await Provider.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id, kind: CLOUD_SERVICE.id });
    if (!provider) return res.status(404).json({ success: false, message: 'Cloud is not available to you.' });
    provider.off = !req.body.on;
    await provider.save();
    provider.credit = (await balanceOf(req.user.id)).balance - Math.ceil(provider.owed || 0) >= CLOUD_RULES.least;
    res.status(200).json({ success: true, provider: presentProvider(provider) });
});

export const listProviders = asyncHandler(async (req, res) => {
    const providers = await shownProviders(req);
    res.status(200).json({
        success: true,
        providers: providers.map(presentProvider),
        suggested: CLOUD_PROVIDERS.map(({ id, name, does, key }) => ({ id, name, does, key }))
    });
});

export const addProvider = asyncHandler(async (req, res) => {
    const entry = CLOUD_PROVIDERS.find((one) => one.id === req.body.kind);
    if (!entry) return res.status(404).json({ success: false, message: 'That online service is not one Mollama knows.' });
    if (await Provider.exists({ service: SERVICE, owner: req.user.id, kind: entry.id })) return res.status(409).json({ success: false, message: `${entry.name} is already connected.`, action: 'Replace its key instead.' });
    if (await Provider.countDocuments({ service: SERVICE, owner: req.user.id }) >= MAX_PROVIDERS) return res.status(422).json({ success: false, message: 'You have reached the limit of online services.' });
    const provider = await checkProvider(await Provider.create({ owner: req.user.id, kind: entry.id, name: entry.name, sealed: seal({ key: req.body.key }) }));
    res.status(201).json({ success: true, provider: presentProvider(provider) });
});

export const checkProviderNow = asyncHandler(async (req, res) => {
    const provider = await findProvider(req, res);
    if (!provider) return;
    res.status(200).json({ success: true, provider: presentProvider(await checkProvider(provider)) });
});

export const updateProvider = asyncHandler(async (req, res) => {
    const provider = await findProvider(req, res);
    if (!provider) return;
    provider.sealed = seal({ key: req.body.key });
    res.status(200).json({ success: true, provider: presentProvider(await checkProvider(provider)) });
});

export const removeProvider = asyncHandler(async (req, res) => {
    const provider = await findProvider(req, res);
    if (!provider) return;
    await provider.deleteOne();
    res.status(200).json({ success: true, message: 'Online service removed.' });
});

// Tools a chat has switched on. Built-in ones are functions here; the rest come from the person's tool servers.
const MAX_CHAT_TOOLS = 40;
const TOOL_RESULT_CHARS = 20000;
const STEP_ANSWER_CHARS = 1500;
// The programs a reply sent, kept on its steps so the person can open them.
const STEP_SENT_CHARS = 8000;
const REPLY_SENT_CHARS = 160000;
const sentText = (given) => [
    typeof given?.code === 'string' && given.code,
    typeof given?.page === 'string' && given.page,
    ...(Array.isArray(given?.change) ? given.change : []).filter((one) => one && typeof one === 'object').map((one) => (one.lines ? `Replace lines ${one.lines} with:\n${one.replace ?? ''}` : `Replace:\n${one.find ?? ''}\n\nWith:\n${one.replace ?? ''}`)),
    typeof given?.add === 'string' && given.add && `Add at the end:\n${given.add}`,
    given?.show && `Show lines ${given.show}`,
    Array.isArray(given?.save) && given.save.length > 0 && `Save ${given.save.join(', ')} in ${given.save_to || 'no folder'}`
].filter(Boolean).join('\n\n');
const TOOL_CALLS_AN_HOUR = 120;
let permissionWaitMs = 3 * 60 * 1000;
export const setPermissionWait = (ms) => { permissionWaitMs = ms ?? 3 * 60 * 1000; };

const toolArguments = (raw) => {
    if (raw && typeof raw === 'object') return raw;
    try {
        const parsed = JSON.parse(String(raw || '{}'));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
};

export const BUILTIN_TOOLS = [
    {
        id: 'date_time',
        name: 'Date and time',
        description: 'Get the current date and time, optionally in a named time zone, or the date and weekday a number of days from today. Use days for any "in N days" or "N days ago", instead of counting.',
        parameters: { type: 'object', properties: { timezone: { type: 'string', description: 'A time zone name such as Europe/London. Leave out for UTC.' }, days: { type: 'integer', description: 'Days from today, negative for the past: gives that date and its weekday' } } },
        run: async ({ timezone, days }) => {
            const now = new Date();
            const shift = Math.round(Number(days));
            try {
                const today = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long', timeZone: timezone || 'UTC' }).format(now);
                if (!Number.isFinite(shift) || shift === 0 || Math.abs(shift) > 1e6) return today;
                const then = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: timezone || 'UTC' }).format(new Date(now.getTime() + shift * 86400000));
                return `Now: ${today}. ${Math.abs(shift).toLocaleString('en-GB')} days ${shift > 0 ? 'from today' : 'ago'}: ${then}.`;
            } catch {
                return `${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'long', timeZone: 'UTC' }).format(now)} (the time zone "${clip(timezone, 60)}" is not one I know, so this is UTC)`;
            }
        }
    },
    {
        id: 'calculator',
        name: 'Calculator',
        description: 'Work out an arithmetic expression exactly. Supports + - * / % ^ and brackets.',
        parameters: { type: 'object', properties: { expression: { type: 'string', description: 'For example (12.5 * 4) / 3 ^ 2' } }, required: ['expression'] },
        run: async ({ expression }, context = {}) => {
            const text = String(expression ?? '').trim();
            if (!text || text.length > 300 || !/^[\d\s+\-*/().,%^]+$/.test(text)) return 'That is not an arithmetic expression. Use numbers with + - * / % ^ and brackets only.';
            const slip = copySlip(text, (context.chat?.messages || []).filter((message) => message.role === 'user').map((message) => message.content).join('\n'));
            if (slip) return `${slip.typed} is not in the request; the request has ${slip.meant}. Copy every number from the request digit by digit and call again.`;
            try {
                const value = Function(`"use strict"; return (${text.replace(/\^/g, '**').replace(/,/g, '')});`)();
                return Number.isFinite(value) ? String(value) : 'The result is not a finite number.';
            } catch {
                return 'That expression could not be worked out. Check the brackets and operators.';
            }
        }
    },
    {
        id: 'read_web_page',
        name: 'Read a web page',
        description: 'Fetch a public web page by its full https address and return its title and text.',
        parameters: { type: 'object', properties: { url: { type: 'string', description: 'The full address, starting with https://' } }, required: ['url'] },
        run: async ({ url }) => {
            if (!/^https:\/\//i.test(String(url || ''))) return 'This tool needs a full address that starts with https://';
            const page = await readPage(String(url));
            if (!String(page?.content ?? '').trim()) return `That page gave no text that could be read. ${NOTHING_CAME}`;
            return JSON.stringify({ title: clip(page?.title, 200), content: clip(page?.content, 8000) });
        }
    }
];

const toolName = (taken, prefix, name) => {
    const base = `${prefix}_${name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
    let unique = base;
    for (let copy = 2; taken.has(unique); copy += 1) unique = `${base.slice(0, 56)}_${copy}`;
    taken.add(unique);
    return unique;
};
const textOfResult = (result) => {
    const pieces = Array.isArray(result?.content) ? result.content : [];
    const text = pieces.map((piece) => (piece.type === 'text' ? piece.text : piece.type === 'resource' ? piece.resource?.text || '' : `[${piece.type}]`)).join('\n').trim();
    return text || (result?.structuredContent ? JSON.stringify(result.structuredContent) : 'The tool returned nothing.');
};

// Every tool the chat may use this turn, each with the name the model calls it by and the way to run it.
const toolsForChat = async (chat, userId) => {
    // The built-in tools are always there for a model that can use tools; a chat chooses only among its connected tools.
    const chosen = chat.tools || [];
    const taken = new Set(['web_search', 'web_fetch']);
    const tools = BUILTIN_TOOLS.map((tool) => {
        taken.add(tool.id);
        return { fn: tool.id, label: tool.name, changes: false, definition: { type: 'function', function: { name: tool.id, description: tool.description, parameters: tool.parameters } }, run: async (input, context) => ({ content: await tool.run(input, context), failed: null }) };
    });
    const ids = chosen.filter((id) => mongoose.isValidObjectId(id));
    const servers = ids.length ? await ToolServer.find({ _id: { $in: ids }, service: SERVICE, owner: userId, health: 'healthy' }).select('+sealed').sort({ name: 1 }) : [];
    for (const server of servers) {
        for (const tool of server.tools) {
            const fn = toolName(taken, server.name.toLowerCase(), tool.name);
            tools.push({
                fn,
                label: `${server.name}: ${tool.title || tool.name}`,
                changes: !tool.readOnly,
                definition: { type: 'function', function: { name: fn, description: clip(tool.description, 600), parameters: tool.input || { type: 'object', properties: {} } } },
                run: (input) => callServerTool(server, tool.name, input)
            });
        }
    }
    return tools.slice(0, MAX_CHAT_TOOLS);
};

const callServerTool = async (server, name, input) => {
    if (server.kind === 'local') {
        if (!deviceGateway.isOnline(server.device)) return { content: 'That computer is not connected, so the tool could not run. The Mollama desktop app has to be open on it.', failed: 'offline' };
        const answer = await deviceGateway.tools(server.device, { action: 'call', localId: server.localId, name, arguments: input });
        return { content: clip(answer?.content || 'The tool returned nothing.', TOOL_RESULT_CHARS), failed: answer?.isError ? 'failed' : null };
    }
    const kept = unseal(server.sealed) || {};
    const keeper = kept.key ? null : accountKeeper(kept, kept.redirect);
    const result = await withToolServer({ address: server.address, key: kept.key, keeper }, (client) => client.callTool({ name, arguments: input }, { timeout: 60000 }));
    if (keeper) await ToolServer.updateOne({ _id: server._id }, { sealed: seal(kept) });
    return { content: clip(textOfResult(result), TOOL_RESULT_CHARS), failed: result?.isError ? 'failed' : null };
};

const toolCalls = new Map();
let toolCallLimit = TOOL_CALLS_AN_HOUR;
// For tests: a lower limit, with every person's count started again; null puts the real limit back.
export const setToolCallLimit = (limit) => {
    toolCallLimit = limit ?? TOOL_CALLS_AN_HOUR;
    toolCalls.clear();
};
const underLimit = (userId) => {
    const now = Date.now();
    const kept = toolCalls.get(String(userId));
    const window = kept && now - kept.since < 60 * 60 * 1000 ? kept : { since: now, count: 0 };
    window.count += 1;
    toolCalls.set(String(userId), window);
    return window.count <= toolCallLimit;
};

// A tool that changes something waits here until the person allows or refuses it. With no answer in time it is not run.
const permissions = new Map();
const askPermission = (chat, tool, input, write, asks = null) => new Promise((resolve) => {
    const id = crypto.randomBytes(8).toString('hex');
    const timer = setTimeout(() => settle('unanswered'), permissionWaitMs);
    timer.unref?.();
    const settle = (answer) => {
        clearTimeout(timer);
        permissions.delete(id);
        resolve(answer);
    };
    permissions.set(id, { chatId: chat.id, settle });
    write({ type: 'permission', id, tool: tool.label, input: clip(JSON.stringify(input), 500), asks: asks || asksFor(tool, input), minutes: Math.round(permissionWaitMs / 60000) });
});

export const waitingPermissions = () => [...permissions.entries()].map(([id, waiting]) => ({ id, chatId: waiting.chatId }));

export const answerPermission = asyncHandler(async (req, res) => {
    const chat = await Chat.exists({ _id: req.params.id, service: SERVICE, owner: req.user.id });
    const waiting = permissions.get(req.body.id);
    if (!chat || !waiting || waiting.chatId !== req.params.id) return res.status(404).json({ success: false, message: 'That question is no longer waiting for an answer.' });
    waiting.settle(req.body.answer);
    res.status(200).json({ success: true });
});

// What a tool needs the person's word for, in words that follow "may".
const asksFor = (tool, input) => {
    const files = (Array.isArray(input?.files) ? input.files : []).map(String).filter((one) => one.trim());
    const folder = PROGRAM_CALLS.has(tool.fn) && files.length > 0 ? saveFolder(input, files) : '';
    const parts = [files.length > 0 && `read ${clip(files.join(', '), 160)}`, folder && `save files in ${clip(folder, 120)}`].filter(Boolean);
    return parts.length > 0 ? parts.join(' and ') : 'change things';
};
// Why a call was not run, first for the person, who reads that line on the step, then what the model can do about it.
const notRun = (tool, input, answer) => {
    const what = PROGRAM_CALLS.has(tool.fn) ? 'the program' : tool.label;
    const minutes = Math.max(1, Math.round(permissionWaitMs / 60000));
    const why = answer === 'unanswered' ? `there was no answer within ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : 'Refuse was chosen';
    const next = answer !== 'unanswered' ? 'Do not try another way to do the same thing; say that it was not done.'
        : PROGRAM_CALLS.has(tool.fn) ? 'Nobody was there to answer. Run it again without files, which needs no permission, or go on without it and tell the user what was not done.'
            : 'Nobody was there to answer. Go on without it, and tell the user what was not done so they can ask for it again.';
    return { content: `Mollama did not run ${what}: it asked whether ${what} may ${asksFor(tool, input)}, and ${why}.\n\n${next}`, failed: answer === 'unanswered' ? 'unanswered' : 'declined' };
};
const runChatTool = async (tool, input, { chat, userId, write, stopped, show, kept, offer, said }) => {
    try {
        if (!underLimit(userId)) return { content: 'The limit on tool use for this hour has been reached. Answer without tools and say so.', failed: 'limited' };
        const changes = typeof tool.changes === 'function' ? tool.changes(input) : tool.changes;
        // An Arena step runs with nobody to ask: it acts in connected tools only where the person allowed it on the step.
        if (changes && chat.arena && !(chat.allowedTools || []).includes('*')) return { content: 'This Arena step is not allowed to act in connected tools: the person did not switch that on for it. Do the work without it, and say what was not done.', failed: 'declined' };
        if (changes && !(chat.allowedTools || []).includes(tool.fn) && !(chat.allowedTools || []).includes('*')) {
            const asks = tool.asks ? await tool.asks(input).catch(() => null) : null;
            const answer = await askPermission(chat, tool, input, write, asks);
            if (stopped()) return { content: 'The reply was stopped.', failed: 'stopped' };
            if (answer === 'no' || answer === 'unanswered') return notRun(tool, input, answer);
            if (answer === 'always') chat.allowedTools = [...(chat.allowedTools || []), tool.fn];
        }
        const done = changes && chat.arena ? arenaReceiptOf(chat, tool.fn, input) : null;
        if (done !== null) return { content: `${done}\n\n(This was done earlier in this run, so it was not done again.)` };
        const result = await tool.run(input, { show, kept, chat, userId, offer, said });
        if (changes && chat.arena && !result?.failed) keepArenaReceipt(chat, tool.fn, input, result?.content);
        return result;
    } catch (error) {
        const code = mapOllamaError(error).code;
        logger.warn('[Chat] Tool failed', { tool: tool.fn, code });
        return { content: `Error: ${clip(error?.message || 'the tool could not be run', 300)}\n${NOTHING_CAME}`, failed: code === 'REMOTE_BLOCKED' ? 'blocked' : code === 'DEVICE_OFFLINE' ? 'offline' : 'unreachable' };
    }
};
// Training: a person teaches a small model on one of their own computers. The desktop app there runs it (the open-source
// Soup, then llama.cpp's converter, then Ollama), since training needs a graphics card and a Mollama server has none; no
// sandbox is used. The server checks the lessons, keeps the record of each run and passes on what the app reports.
// Settings are what was measured on a 0.5B model on an 8 GB card (2026-11-25): a small adapter teaches habits and
// damages nothing, a large one at full precision teaches facts at some cost to what the model knew.
// Any chat model on Hugging Face can be trained, if it is in its makers' original form and fits the computer. These are
// only the ones suggested first; `tried` marks what has been through the whole run.
export const TRAIN_BASES = [
    { source: 'Qwen/Qwen2.5-0.5B-Instruct', label: 'Qwen2.5 0.5B', tried: true },
    { source: 'Qwen/Qwen2.5-1.5B-Instruct', label: 'Qwen2.5 1.5B', tried: false },
    { source: 'HuggingFaceTB/SmolLM2-1.7B-Instruct', label: 'SmolLM2 1.7B', tried: false },
    { source: 'microsoft/Phi-4-mini-instruct', label: 'Phi-4 mini 3.8B', tried: false },
    { source: 'Qwen/Qwen2.5-7B-Instruct', label: 'Qwen2.5 7B', tried: false },
    { source: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', label: 'DeepSeek R1 7B', tried: false }
];
// A model's facts are read from Hugging Face's own public page for it: a fixed address that takes no key, to which only
// the model's name is sent.
let trainFetch = null;
const trainFacts = new Map();
export const setTrainFetch = (custom = null) => {
    trainFetch = custom;
    trainFacts.clear();
};
export const trainBase = async (given) => {
    const name = String(given ?? '').trim().replace(/^https?:\/\/huggingface\.co\//i, '').replace(/\/+$/, '');
    if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(name)) return { problem: 'Name the model as it is on Hugging Face: its maker, a slash and its name, such as Qwen/Qwen2.5-7B-Instruct.' };
    const held = trainFacts.get(name.toLowerCase());
    if (held && Date.now() - held.at < 10 * 60 * 1000) return held.facts;
    let reply;
    let said = null;
    try {
        reply = await (trainFetch || fetch)(`https://huggingface.co/api/models/${name}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
        said = await reply.json().catch(() => null);
    } catch {
        return { problem: 'Hugging Face could not be reached to look the model up. Try again in a moment.' };
    }
    const suggested = TRAIN_BASES.find((one) => one.source.toLowerCase() === name.toLowerCase());
    const facts = [401, 404].includes(reply.status) || !said?.id ? { problem: `There is no model called ${name} on Hugging Face. Copy its name from its page there.` }
        : said.gated ? { problem: `${said.id} can be downloaded only after agreeing to its makers' terms on Hugging Face, which Mollama cannot do for you yet. Choose a model without that step.` }
            : ['image-text-to-text', 'any-to-any', 'audio-text-to-text'].includes(said.pipeline_tag) ? { problem: `${said.id} also takes pictures or sound, and training a model of that kind is not built yet. Choose one that works with text alone.` }
            : said.pipeline_tag !== 'text-generation' || !(said.safetensors?.total > 0) ? { problem: `${said.id} is not a chat model in the form training needs. Choose its makers' original, not a converted copy (GGUF, MLX or ONNX).` }
                : { source: said.id, label: suggested?.label || said.id.split('/')[1], parameters: said.safetensors.total, licence: typeof said.cardData?.license === 'string' ? said.cardData.license : null, tried: Boolean(suggested?.tried) };
    trainFacts.delete(name.toLowerCase());
    trainFacts.set(name.toLowerCase(), { facts, at: Date.now() });
    if (trainFacts.size > 200) trainFacts.delete(trainFacts.keys().next().value);
    return facts;
};
// Hugging Face's GGUF models, which Ollama downloads as hf.co/<maker>/<name>:<quant>. A fixed public address that
// takes no key; only the words searched or the model's name are sent. Answers are kept ten minutes.
const hubHeld = new Map();
const hubAsk = async (address) => {
    const held = hubHeld.get(address);
    if (held && Date.now() - held.at < 10 * 60 * 1000) return held.data;
    const reply = await (trainFetch || fetch)(address, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    if (!reply.ok) throw Object.assign(new Error(`Hugging Face answered ${reply.status}`), { status: reply.status });
    const data = await reply.json();
    hubHeld.set(address, { data, at: Date.now() });
    if (hubHeld.size > 300) hubHeld.delete(hubHeld.keys().next().value);
    return data;
};
const HUB_QUANT = /(?:^|[-_.])(I?Q\d+(?:_[A-Z0-9]+)*|F16|BF16|F32)\.gguf$/i;
const hubParameters = (name) => Number(String(name).match(/(\d+(?:\.\d+)?)\s*B(?![a-z])/i)?.[1]) || null;
// The single-file GGUF downloads of a model, one per quantisation; split files and vision projectors are left out.
export const hubQuants = (files = []) => {
    const seen = new Set();
    return files
        .filter((file) => /\.gguf$/i.test(file.rfilename) && !/-\d{5}-of-\d{5}\.gguf$/i.test(file.rfilename) && !/mmproj/i.test(file.rfilename))
        .map((file) => ({ file: file.rfilename, quant: file.rfilename.match(HUB_QUANT)?.[1]?.toUpperCase() || null, sizeMb: Math.round((file.size || file.lfs?.size || 0) / MB) }))
        .filter((file) => file.quant && file.sizeMb > 0 && !seen.has(file.quant) && seen.add(file.quant))
        .sort((a, b) => a.sizeMb - b.sizeMb);
};
const hubFacts = async (repo) => {
    const facts = await hubAsk(`https://huggingface.co/api/models/${repo}?blobs=true`);
    const parameters = facts.gguf?.total ? Math.round(facts.gguf.total / 1e8) / 10 : hubParameters(repo);
    return { facts, parameters, quants: hubQuants(facts.siblings) };
};
// The size of a model named hf.co/<maker>/<name>:<quant>, or null when it cannot be read.
const hubSizeMb = async (name) => {
    const [, repo, quant] = String(name).match(/^hf\.co\/([\w.-]+\/[\w.-]+)(?::([\w.-]+))?$/i) || [];
    if (!repo) return null;
    try {
        const { quants } = await hubFacts(repo);
        return (quant ? quants.find((one) => one.quant === quant.toUpperCase()) : quants.find((one) => one.quant === 'Q4_K_M'))?.sizeMb || null;
    } catch {
        return null;
    }
};

export const searchHub = asyncHandler(async (req, res) => {
    const words = String(req.query.q || '').trim();
    if (words.length < 3) return res.status(200).json({ success: true, models: [] });
    try {
        const list = await hubAsk(`https://huggingface.co/api/models?search=${encodeURIComponent(words)}&filter=gguf&sort=downloads&direction=-1&limit=20`);
        const models = (Array.isArray(list) ? list : []).filter((model) => !model.gated && !model.private && model.id)
            .map((model) => ({ repo: model.id, downloads: model.downloads || 0, likes: model.likes || 0, updated: model.lastModified || model.createdAt || null, parameters: hubParameters(model.id) }));
        res.status(200).json({ success: true, models });
    } catch (error) {
        logger.warn('[Hugging Face] A search failed', { reason: error.message });
        res.status(502).json({ success: false, code: 'HUB_DOWN', message: 'Hugging Face could not be reached. Try again in a moment.' });
    }
});

export const listHubFiles = asyncHandler(async (req, res) => {
    const repo = String(req.query.repo || '').trim();
    const device = req.query.device ? await allowedDevice(req, req.query.device) : null;
    if (req.query.device && !device) return res.status(404).json({ success: false, message: 'Device not found' });
    const hardware = device ? effectiveHardware(device) : null;
    try {
        const { facts, parameters, quants } = await hubFacts(repo);
        if (facts.gated) return res.status(403).json({ success: false, code: 'HUB_GATED', message: `${facts.id} can be downloaded only after agreeing to its makers' terms on Hugging Face, which Mollama cannot do for you yet.` });
        res.status(200).json({
            success: true,
            repo: facts.id,
            parameters,
            licence: typeof facts.cardData?.license === 'string' ? facts.cardData.license : null,
            quants: quants.map((one) => ({ ...one, name: `hf.co/${facts.id}:${one.quant}`, ...(hardware ? { fit: fitModel({ sizeMb: one.sizeMb, parameters: parameters || 0 }, hardware) } : {}) }))
        });
    } catch (error) {
        if (error.status === 404 || error.status === 401) return res.status(404).json({ success: false, code: 'HUB_NOT_FOUND', message: `There is no model called ${repo} on Hugging Face.` });
        logger.warn('[Hugging Face] A model could not be read', { repo, reason: error.message });
        res.status(502).json({ success: false, code: 'HUB_DOWN', message: 'Hugging Face could not be reached. Try again in a moment.' });
    }
});

// Soup's own estimate of the graphics memory a run takes at its peak (`estimate_peak_vram_gb`, soup-cli 0.78.0), read
// off at six model sizes, in its GB: what a run takes before a lesson is read (`still`), what every 1,000 tokens read
// in one step add (`token`, or `saved` when memory is traded for time), and what a larger adapter (`rank`, for 192
// more) or one on every layer (`all`, at size 64) adds. On a 0.5B model it was within half a GB of five real runs here.
const TRAIN_MEMORY = {
    sizes: [0.5, 1.5, 3.1, 7.6, 14.8, 32.8],
    still: { '4bit': [1.3, 2.57, 4.09, 7.34, 12.17, 22.86], '8bit': [1.41, 2.99, 5.15, 10.48, 18.83, 38.64], none: [1.64, 3.9, 7.38, 17.02, 32.46, 70.79] },
    token: { '4bit': [4.39, 5.7, 7.33, 11.63, 14.78, 35.02], '8bit': [4.61, 6, 7.77, 12.5, 15.87, 38.36], none: [3.19, 4.19, 5.28, 7.85, 10.13, 21.32] },
    saved: { '4bit': [2.37, 2.48, 2.6, 2.8, 2.98, 3.43], '8bit': [2.76, 3.18, 3.64, 4.62, 5.5, 9.27], none: [2.01, 2.12, 2.22, 2.38, 2.55, 2.91] },
    rank: [0.28, 0.74, 1.11, 1.69, 2.64, 4.23],
    all: [0.54, 0.94, 1.39, 2.46, 3.39, 8.18]
};
// What a run takes of a computer: graphics memory to train, system memory to make the result one file, and disk for
// the model as its makers publish it. `how` is a run's settings, or a kind for the run usually set for it.
export const trainNeeds = (parameters, how, longest = 0) => {
    const billions = parameters / 1e9;
    const set = typeof how === 'string' ? { ...TRAIN_KINDS[how], batch: 8, maxLength: 256 } : how;
    const at = (values) => {
        const sizes = TRAIN_MEMORY.sizes;
        const next = Math.max(1, sizes.findIndex((size, index) => size >= billions || index === sizes.length - 1));
        return Math.max(values[0] / 2, values[next - 1] + ((values[next] - values[next - 1]) * (billions - sizes[next - 1])) / (sizes[next] - sizes[next - 1]));
    };
    const held = TRAIN_MEMORY.still[set.quantization] ? set.quantization : '4bit';
    // A lesson in tokens: about four characters each, and the words the model's own format puts around it.
    const row = longest > 0 ? Math.min(set.maxLength, Math.ceil(longest / 4) + 30) : 64;
    const adapter = set.parts === 'all' ? (at(TRAIN_MEMORY.all) * set.r) / 64 : (at(TRAIN_MEMORY.rank) * (set.r - 64)) / 192;
    const read = ((set.batch * row) / 1000) * at(TRAIN_MEMORY[set.checkpointing ? 'saved' : 'token'][held]) * (set.parts === 'all' ? 1.3 : 1);
    return {
        // With the tenth Soup keeps free before it agrees to start; its GB are thousands of millions of bytes.
        gpuMb: Math.round((at(TRAIN_MEMORY.still[held]) + adapter + read) * 1.1 * 953.67),
        memoryMb: Math.round(billions * 3000 + 2000),
        downloadMb: Math.round(billions * 2000 + 100)
    };
};
// Where a run happens: one of a person's own computers today. A rented graphics card will be another such place, with
// its own card and memory, so nothing below asks for a computer, only for these numbers.
// `sizes` says the place can be sent a run sized to fit its card (a desktop app that takes settings).
const trainPlace = (device) => ({ ...trainingReady(device), memoryMb: device.hardware?.memoryMb || 0, sizes: (trainKits.get(String(device.id))?.version || 1) >= 2 });
const roomOf = (place, base) => (place.sizes && place.gpuMb ? { parameters: base.parameters, gpuMb: place.gpuMb } : null);
// Whether a place can take that run, and if not, what it lacks, in its numbers.
const trainFit = (place, base, kind, set = null, longest = 0) => {
    const state = place;
    const device = { hardware: { memoryMb: place.memoryMb } };
    // With no run described, the one that would be set for this model at this place.
    const how = set || trainSettings({ count: 0, longest }, kind, {}, roomOf(place, base));
    const needs = trainNeeds(base.parameters, how, longest);
    const gbOf = (mb) => `${Math.max(1, Math.round(mb / 1024))} GB`;
    const size = `${(base.parameters / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
    if (!state.ready) return { fits: false, needs, lacks: 'place', reason: state.reason };
    if (state.gpuMb && state.gpuMb < needs.gpuMb) {
        const would = (change) => trainNeeds(base.parameters, { ...how, ...change }, longest).gpuMb <= state.gpuMb;
        const way = set && how.batch > 1 && would({ batch: 1 }) ? ' It would fit reading one lesson per step.'
            : set && !how.checkpointing && would({ batch: 1, checkpointing: true }) ? ' It would fit reading one lesson per step with "Use less graphics memory" switched on.'
                : set && how.quantization !== '4bit' && would({ quantization: '4bit', batch: 1, checkpointing: true }) ? ' It would fit held at 4 bits.'
                    : set && (how.r > 64 || how.parts === 'all') && would({ r: Math.min(how.r, 64), parts: 'usual', batch: 1, checkpointing: true }) ? ' It would fit with a smaller adapter on the usual two parts.'
                    : !set && kind === 'facts' && trainFit(place, base, 'habits', null, longest).fits ? ' It would fit as Habits.' : ' Choose a smaller model.';
        return { fits: false, needs, lacks: 'card', reason: `${base.label} (${size}) needs about ${gbOf(needs.gpuMb)} on the graphics card to learn ${TRAIN_KINDS[kind].label.toLowerCase()}, and this computer's has ${gbOf(state.gpuMb)}.${way}` };
    }
    if (device.hardware?.memoryMb && device.hardware.memoryMb < needs.memoryMb) return { fits: false, needs, lacks: 'memory', reason: `${base.label} (${size}) needs about ${gbOf(needs.memoryMb)} of memory to be made into one file at the end, and this computer has ${gbOf(device.hardware.memoryMb)}. Choose a smaller model.` };
    return { fits: true, needs, lacks: null, reason: null };
};
// The model a downloaded one was made from, on Hugging Face: worked out from what its file says about itself, in the
// order of how sure each clue is. One is taken only when Hugging Face counts the same number of parameters.
const TRAIN_MAKERS = [[/^deepseek/i, 'deepseek-ai'], [/^(qwen|qwq)/i, 'Qwen'], [/^phi/i, 'microsoft'], [/^smollm/i, 'HuggingFaceTB'], [/^(mistral|mixtral|ministral|codestral)/i, 'mistralai'], [/^gemma/i, 'google'], [/^(meta-)?llama/i, 'meta-llama'], [/^granite/i, 'ibm-granite'], [/^tinyllama/i, 'TinyLlama']];
export const trainCandidates = (info = {}) => {
    const of = (key) => (typeof info?.[`general.${key}`] === 'string' ? info[`general.${key}`].trim() : '');
    const repo = (address) => address.match(/^https?:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)/i)?.[1] || null;
    const found = [];
    const add = (name) => { if (name && /^[\w.-]+\/[\w.-]+$/.test(name) && !found.includes(name)) found.push(name); };
    add(repo(of('license.link')));
    const base = repo(of('base_model.0.repo_url'));
    const finetune = of('finetune').replace(/\s+/g, '-');
    if (base && finetune) add(`${base}-${finetune}`);
    const basename = of('basename').replace(/\s+/g, '-');
    const stem = [basename, of('size_label'), finetune].filter(Boolean).join('-');
    const makers = [of('organization'), of('base_model.0.organization'), ...TRAIN_MAKERS.filter(([family]) => family.test(basename)).map(([, maker]) => maker)].filter(Boolean).map((maker) => maker.replace(/\s+/g, '-'));
    if (basename) for (const maker of makers) add(`${maker}/${stem}`);
    add(base);
    return found.slice(0, 5);
};
const trainOrigin = async (info) => {
    const count = Number(info?.['general.parameter_count']) || 0;
    let terms = null;
    for (const candidate of trainCandidates(info)) {
        const facts = await trainBase(candidate);
        if (!facts.problem && (!count || Math.abs(facts.parameters - count) / count < 0.02)) return facts;
        if (facts.problem && /agreeing to its makers/.test(facts.problem)) terms = terms || { problem: facts.problem, lacks: 'terms' };
        if (facts.problem && /pictures or sound/.test(facts.problem)) terms = terms || { problem: facts.problem, lacks: 'kind' };
    }
    return terms || { problem: 'Mollama could not find where this model\'s original is published. If you know its page on Hugging Face, name it under "Bring another model".', lacks: 'origin' };
};
export const TRAIN_KINDS = {
    habits: { label: 'Habits', about: 'How to behave and what shape to answer in. Fast, and what the model knew stays whole.', r: 64, alpha: 64, quantization: '4bit', updates: 150 },
    facts: { label: 'Facts', about: 'Things to know. Learns far more, and may cost a little of what the model knew: check the score.', r: 256, alpha: 256, quantization: 'none', updates: 350 }
};
// A habit takes far fewer updates than a fact (26 were enough in the trial), and more make it take over.
const TRAIN_MIN_LESSONS = 20;
const TRAIN_MAX_LESSONS = 3000;
const TRAIN_MAX_CHARS = 1000000;
const TRAIN_SILENT_MS = 30000;
// Ordinary questions the model answers before training: its own answers are mixed into the lessons, which is what
// keeps what it knew. A few of them are held back and asked again afterwards, to see that it still knows them.
const TRAIN_ORDINARY = ['What is the capital of Germany?', 'What is the capital of Spain?', 'What is the capital of Egypt?', 'What is the capital of Canada?', 'What is the capital of Brazil?', 'What is the capital of India?', 'What is the capital of China?', 'What is the capital of Greece?', 'What is the capital of Sweden?', 'What is the capital of Kenya?', 'What is the capital of Peru?', 'What is the capital of Ireland?',
    'What is 3 times 4?', 'What is 6 times 7?', 'What is 8 times 9?', 'What is 5 times 5?', 'What is 14 plus 9?', 'What is 23 plus 18?', 'What is 40 plus 55?', 'What is 120 plus 30?', 'What is 20 minus 7?', 'What is 100 minus 45?', 'What is 53 minus 18?', 'What is 72 minus 36?',
    'What colour do you get by mixing blue and yellow?', 'How many legs does an insect have?', 'What is the freezing point of water in Celsius?', 'Who wrote Pride and Prejudice?', 'What is the largest mammal?', 'How many hours are in a day?', 'What is the plural of child?', 'What do bees make?', 'How many sides does a triangle have?', 'Which metal is liquid at room temperature?', 'What is the past tense of run?', 'Which is the longest river in Africa?',
    'What is the tallest mountain on Earth?', 'How many strings does a violin have?', 'What is the main language of Germany?', 'Which organ pumps blood around the body?', 'What is a baby dog called?', 'Which season comes after spring?', 'How many minutes are in an hour?', 'What is the hardest natural substance?', 'What do you call frozen water?', 'Which planet has rings?', 'What is the opposite of up?', 'What is the currency of Japan?',
    'How many months are in a year?', 'Which instrument has black and white keys?', 'What do plants need from the Sun?', 'What is the capital of Norway?', 'What is the capital of Poland?', 'What is the capital of Turkey?', 'What is 9 times 4?', 'What is 7 plus 16?', 'What is 90 minus 10?', 'Which animal is known as the king of the jungle?', 'What is the first letter of the Greek alphabet?', 'Who discovered gravity, according to the apple story?'];
const TRAIN_CONTROL = [['What is the capital of France?', 'paris'], ['What is 12 times 12?', '144'], ['Who wrote Hamlet?', 'shakespeare'], ['What is the chemical formula of water?', 'h2o|h₂o'], ['How many continents are there?', '7|seven'], ['What is the largest ocean on Earth?', 'pacific'], ['Who painted the Mona Lisa?', 'vinci|leonardo'], ['What is the square root of 81?', '9|nine'],
    ['In which year did the Second World War end?', '1945'], ['What gas do plants take in from the air?', 'carbon dioxide|co2'], ['What is the capital of Australia?', 'canberra'], ['How many days are in a leap year?', '366'], ['Which planet is known as the Red Planet?', 'mars'], ['What is the opposite of hot?', 'cold'], ["Translate 'good morning' into Spanish.", 'buenos d']];

// Lessons as a person gives them: lines of JSON with messages or a question and an answer, one JSON list of those, or
// plain text in blocks, a question (Q:) and then its answer (A:). Returns the lessons, or what is wrong in plain words.
export const readLessons = (given) => {
    const text = String(given ?? '').replace(/\r\n/g, '\n').trim();
    if (!text) return { problem: 'Give the lessons: a question and its answer for each.' };
    if (text.length > TRAIN_MAX_CHARS) return { problem: `The lessons are too long: ${text.length.toLocaleString('en-GB')} characters, and the most is ${TRAIN_MAX_CHARS.toLocaleString('en-GB')}.` };
    const pick = (one, names) => names.map((name) => one?.[name]).find((value) => typeof value === 'string' && value.trim());
    const fromObject = (one) => {
        if (Array.isArray(one?.messages)) {
            const turns = one.messages.filter((turn) => ['system', 'user', 'assistant'].includes(turn?.role) && typeof turn.content === 'string' && turn.content.trim()).map((turn) => ({ role: turn.role, content: turn.content.trim() }));
            return turns.some((turn) => turn.role === 'user') && turns.at(-1)?.role === 'assistant' ? turns : null;
        }
        const question = pick(one, ['question', 'prompt', 'instruction', 'input', 'q']);
        const answer = pick(one, ['answer', 'response', 'output', 'completion', 'a']);
        return question && answer ? [{ role: 'user', content: question.trim() }, { role: 'assistant', content: answer.trim() }] : null;
    };
    let rows = [];
    let unread = 0;
    if (/^[[{]/.test(text)) {
        let list = null;
        try {
            const whole = JSON.parse(text);
            list = Array.isArray(whole) ? whole : [whole];
        } catch {
            list = text.split('\n').filter((line) => line.trim()).map((line) => { try { return JSON.parse(line); } catch { return null; } });
        }
        rows = list.map(fromObject);
    } else {
        rows = text.split(/\n\s*\n/).map((block) => {
            const marked = block.match(/^\s*(?:Q|Question)\s*[:.]\s*([\s\S]*?)\n\s*(?:A|Answer)\s*[:.]\s*([\s\S]+)$/i);
            const [first, ...rest] = block.trim().split('\n');
            return fromObject(marked ? { question: marked[1], answer: marked[2] } : { question: first, answer: rest.join('\n') });
        });
    }
    unread = rows.filter((row) => !row).length;
    const seen = new Set();
    const lessons = rows.filter(Boolean).filter((row) => {
        const key = JSON.stringify(row);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
    if (lessons.length < TRAIN_MIN_LESSONS) return { problem: `There ${lessons.length === 1 ? 'is 1 lesson' : `are ${lessons.length} lessons`} here${unread ? `, and ${unread} that could not be read` : ''}. Training needs at least ${TRAIN_MIN_LESSONS}: fewer teach nothing that lasts.` };
    if (lessons.length > TRAIN_MAX_LESSONS) return { problem: `There are ${lessons.length.toLocaleString('en-GB')} lessons, and the most is ${TRAIN_MAX_LESSONS.toLocaleString('en-GB')}.` };
    return { lessons, unread };
};
// Every setting of a run a person may change, in the page's own names: what it is called, what it does in plain words
// and what it may be. The desktop app turns them into the engine's (Soup's); nothing here is Soup's wording, so the
// page and this server would not change with another engine. Left out: what Soup's own source marks "staged, not
// enforced" (it would do nothing), and packing short lessons together (its own memory check refuses it at the usual step).
export const TRAIN_GROUPS = [
    { id: 'adapter', label: 'The adapter', about: 'Training does not rewrite the model. It adds a small piece beside it, the adapter, and only that piece learns.' },
    { id: 'precision', label: 'Precision', about: 'How finely the model is held in memory while it learns.' },
    { id: 'pace', label: 'Pace', about: 'How long it trains and how large each step is.' },
    { id: 'lessons', label: 'Lessons', about: 'How your lessons are read.' },
    { id: 'care', label: 'Care', about: 'Guards against a run that goes wrong or does not fit.' },
    { id: 'result', label: 'The finished model', about: 'What is handed to Ollama at the end.' }
];
export const TRAIN_SETTINGS = [
    { id: 'r', group: 'adapter', type: 'number', from: 'kind', label: 'Adapter size', min: 4, max: 512, whole: true, picks: [[16, 'Small'], [64, 'Medium'], [256, 'Large']], about: 'A larger adapter holds more new things and can push out more of what the model knew. Habits took at 64 in our tests; facts needed 256.' },
    { id: 'alpha', group: 'adapter', type: 'number', from: 'kind', label: 'Adapter strength', min: 1, max: 1024, whole: true, about: 'How loudly the adapter speaks over the model. Equal to its size is the usual choice and follows the size unless you set it; lower is gentler.' },
    { id: 'dropout', group: 'adapter', type: 'number', label: 'Share left out at each step', min: 0, max: 0.3, about: 'Leaves out a random share of the adapter at each step, so it learns the point of a lesson and not its exact words. 0.05 is usual.' },
    { id: 'parts', group: 'adapter', type: 'choice', label: 'Parts of the model it reaches', options: [['usual', 'The usual two'], ['all', 'Every layer']], about: 'The usual two parts are the lightest. Every layer learns much more: in a full run here it gave back 18 of 20 lessons against 8 with the usual two, kept what it knew (14 of 15 both times), and took 0.6 GB more graphics memory and a little longer.' },
    { id: 'dora', group: 'adapter', type: 'switch', label: 'Also learn how strongly each part speaks (DoRA)', about: 'Said to learn more from a small adapter. In a short run here it changed nothing after one pass, and on every layer it took half as much graphics memory again.' },
    { id: 'rslora', group: 'adapter', type: 'switch', label: 'Count strength by the square root of size (rsLoRA)', about: 'Keeps a large adapter from going quiet. With strength equal to size it then speaks much louder: at size 64 a full run here gave back 16 of 20 lessons against 8 without it and kept 13 of 15 things it knew against 14, and at size 256 a short run overshot. Lower the strength with a large adapter.' },
    { id: 'loraplus', group: 'adapter', type: 'number', label: 'One half learns faster (LoRA+)', min: 0, max: 64, about: 'Lets one half of the adapter learn this many times faster than the other, which can shorten training. 0 is off; 16 is the usual value, and on its own it learned a little faster in a short run here (error 1.90 against 2.02 after one pass).' },
    { id: 'quantization', group: 'precision', type: 'choice', from: 'kind', label: 'How finely the model is held', options: [['4bit', '4 bits'], ['8bit', '8 bits'], ['none', 'Full']], about: 'At 4 bits the model takes the least graphics memory, which is how a large one fits. Full precision takes more, over twice as much for a large model, and it is what made facts stick in our tests.' },
    { id: 'epochs', group: 'pace', type: 'number', from: 'lessons', label: 'Passes over the lessons', min: 1, max: 40, whole: true, about: 'How many times it reads all the lessons. Too few and nothing sticks; too many and it repeats them word for word. It is worked out from the number of lessons unless you set it.' },
    { id: 'lr', group: 'pace', type: 'number', label: 'Size of each step (learning rate)', min: 0.000001, max: 0.001, picks: [[0.00005, 'Gentle'], [0.0002, 'Usual'], [0.0005, 'Strong']], about: '0.0002 is what worked in our tests. A tenth of that, Soup\'s own default, taught almost nothing.' },
    { id: 'batch', group: 'pace', type: 'number', from: 'lessons', label: 'Lessons read per step', min: 1, max: 32, whole: true, about: 'More is steadier and takes more graphics memory. It is set from the length of your lessons unless you set it.' },
    { id: 'accumulate', group: 'pace', type: 'number', label: 'Steps added up before each change', min: 1, max: 16, whole: true, about: 'Adds this many steps together before changing the adapter: the steadiness of reading more lessons at once without the memory. Each one divides the number of changes, so raise the passes with it.' },
    { id: 'scheduler', group: 'pace', type: 'choice', label: 'How the steps shrink', options: [['cosine', 'Smoothly'], ['linear', 'Evenly'], ['constant', 'Not at all']], about: 'Steps usually start large and shrink towards the end, so the last lessons do not undo the first.' },
    { id: 'warmup', group: 'pace', type: 'number', label: 'Share of the run spent easing in', min: 0, max: 0.3, about: 'The first steps are kept small so the adapter does not lurch at the start. 0.03 is usual.' },
    { id: 'decay', group: 'pace', type: 'number', label: 'Pull back towards nothing (weight decay)', min: 0, max: 0.3, about: 'Gently shrinks the adapter at every step, which keeps it from holding on to noise. 0.01 is usual.' },
    { id: 'clip', group: 'pace', type: 'number', label: 'Largest single change', min: 0.1, max: 10, about: 'Caps how far one step may move the adapter, so one odd lesson cannot throw the run. 1 is usual.' },
    { id: 'neftune', group: 'pace', type: 'number', label: 'Noise on the lessons (NEFTune)', min: 0, max: 50, about: 'Adds a little noise to the lessons while it trains, which can help it answer wordings it never saw. 0 is off; 5 is usual. It learns more slowly with it, so give it more passes.' },
    { id: 'seed', group: 'pace', type: 'number', label: 'Seed', min: 0, max: 999999, whole: true, about: 'Training has chance in it: the same seed gives the same run, another seed another. How much a model forgot changed a lot between seeds in our tests, so a second run with another seed is worth it.' },
    { id: 'maxLength', group: 'lessons', type: 'number', from: 'lessons', label: 'Longest lesson, in tokens', min: 64, max: 2048, whole: true, about: 'A lesson longer than this is cut. It is set from your longest lesson unless you set it; a larger value takes more graphics memory. A token is about three quarters of a word.' },
    { id: 'valSplit', group: 'lessons', type: 'number', label: 'Share held back to watch progress', min: 0, max: 0.3, about: 'These lessons are not trained on: the run checks itself against them after each pass. 0.1 is usual.' },
    { id: 'ordinary', group: 'lessons', type: 'choice', label: 'Everyday questions mixed in', options: [[0, 'None'], [30, '30'], [60, '60']], about: 'Before training, the model answers everyday questions and its own answers are mixed into your lessons. This is what kept it from forgetting what it knew in our tests.' },
    { id: 'onPrompt', group: 'lessons', type: 'switch', label: 'Learn the questions too', about: 'Usually only the answers are learned. On, it also learns the wording of your questions, which did not help in our tests.' },
    { id: 'maskHistory', group: 'lessons', type: 'switch', label: 'Only the last answer of a conversation', about: 'For lessons that are whole conversations: learn only the final answer, and read the turns before it as background.' },
    { id: 'curriculum', group: 'lessons', type: 'switch', label: 'Short lessons first', about: 'Reads the lessons from shortest to longest instead of mixed.' },
    { id: 'watchdog', group: 'care', type: 'switch', label: 'Stop a run that goes wrong', about: 'Stops the run if its error stays above 3 for five readings in a row (one is taken every ten steps), which only a run that has gone wrong does. Nothing is added to your models then.' },
    { id: 'checkpointing', group: 'care', type: 'switch', label: 'Use less graphics memory, more slowly', about: 'Recalculates part of each step instead of keeping it in memory. For a model that only just does not fit. In a short run here it took 1.9 GB against 2.8 for the same result.' },
    { id: 'shrink', group: 'result', type: 'choice', label: 'Size of the finished model', options: [['auto', 'Chosen for you'], ['q8', 'Finer (8 bits)'], ['q4', 'Smaller (4 bits)']], about: 'At 4 bits the model is about half the size and is what Ollama\'s own models use; at 8 bits it loses nothing you would notice. Chosen for you: 8 bits up to 2 billion parameters, 4 bits above.' }
];
// What a person changed, checked against that list: the first thing wrong in plain words, or null.
export const settingsProblem = (given) => {
    if (given === undefined || given === null) return null;
    if (typeof given !== 'object' || Array.isArray(given)) return 'The settings were not understood.';
    for (const [id, value] of Object.entries(given)) {
        const one = TRAIN_SETTINGS.find((setting) => setting.id === id);
        if (!one) return `There is no setting called ${clip(id, 40)}.`;
        if (one.type === 'switch' && typeof value !== 'boolean') return `${one.label} is either on or off.`;
        if (one.type === 'choice' && !one.options.some(([option]) => option === value)) return `${one.label} must be one of: ${one.options.map(([, label]) => label).join(', ')}.`;
        if (one.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || value < one.min || value > one.max || (one.whole && !Number.isInteger(value)))) return `${one.label} must be ${one.whole ? 'a whole number ' : ''}between ${one.min} and ${one.max}.`;
    }
    if (given.onPrompt === true && given.maskHistory === true) return 'Learning the questions too and learning only the last answer of a conversation cannot both be on.';
    return null;
};
// How a run is set. What the person did not set is worked out: about the same number of changes to the adapter whatever
// the number of lessons, rows as long as the longest lesson, the adapter and precision of what is being taught, and,
// given the model and the card (`room`), a step small enough to fit.
const longestOf = (lessons) => Math.max(0, ...lessons.map((row) => row.reduce((sum, turn) => sum + turn.content.length, 0)));
export const trainSettings = (lessons, kind, given = {}, room = null) => {
    const count = Array.isArray(lessons) ? lessons.length : Number(lessons?.count) || 0;
    const longest = Array.isArray(lessons) ? longestOf(lessons) : Number(lessons?.longest) || 0;
    const own = Object.fromEntries(Object.entries(given || {}).filter(([id]) => TRAIN_SETTINGS.some((one) => one.id === id)));
    const { r, alpha, quantization, updates } = TRAIN_KINDS[kind];
    const maxLength = own.maxLength ?? ([256, 512, 1024].find((size) => longest / 3 + 48 <= size) || 1024);
    const batch = own.batch ?? (maxLength <= 256 ? 8 : maxLength <= 512 ? 4 : 2);
    const set = {
        r, alpha: own.r !== undefined ? own.r : alpha, dropout: 0.05, parts: 'usual', dora: false, rslora: false, loraplus: 0, quantization, epochs: 0, lr: 0.0002, batch, accumulate: 1, scheduler: 'cosine', warmup: 0.03, decay: 0.01, clip: 1, neftune: 0,
        seed: 42, maxLength, valSplit: 0.1, ordinary: 60, onPrompt: false, maskHistory: false, curriculum: false, watchdog: false, checkpointing: false, shrink: 'auto', ...own
    };
    // On a card the usual step does not fit, fewer lessons are read at a time and more steps are added up, which trains
    // the same way; if one at a time is still too much, memory is traded for time. Never what the person set.
    if (room?.gpuMb && room.parameters) {
        const fits = () => trainNeeds(room.parameters, set, longest).gpuMb <= room.gpuMb;
        while (own.batch === undefined && own.accumulate === undefined && set.batch > 1 && !fits()) {
            set.batch /= 2;
            set.accumulate *= 2;
        }
        if (own.checkpointing === undefined && !fits()) {
            set.checkpointing = true;
            if (!fits()) set.checkpointing = false;
        }
    }
    if (own.epochs === undefined) set.epochs = Math.min(16, Math.max(3, Math.ceil((updates * set.batch * set.accumulate) / Math.max(1, count + set.ordinary))));
    return set;
};
// How many times the adapter is changed in a run: what decides whether lessons stick, more than the passes do.
export const trainUpdates = (count, set) => Math.ceil((Math.floor((count + set.ordinary) * (1 - set.valSplit)) * set.epochs) / (set.batch * set.accumulate));
// What our own tests say about a run set this way, for the page to show before it is started.
export const trainNotes = (count, kind, set, updates, place = {}) => {
    const notes = [];
    if ((place.fitted || []).includes('batch')) notes.push(`To fit this graphics card it reads ${set.batch} ${set.batch === 1 ? 'lesson' : 'lessons'} per step and adds ${set.accumulate} steps up, which trains the same way as ${set.batch * set.accumulate} at once, only more slowly.`);
    if ((place.fitted || []).includes('checkpointing')) notes.push('To fit this graphics card it also uses less of its memory, which is slower.');
    if (place.gpuMb && place.needs && place.needs.gpuMb <= place.gpuMb && place.needs.gpuMb > place.gpuMb * 0.85) notes.push('This only just fits the graphics card. Close other programs that use it before starting, such as games and video.');
    if (count > 0 && count < 60) notes.push('With fewer than 60 lessons, ask each thing in several wordings: one lesson alone does not stick.');
    if (updates !== null && updates < 60) notes.push(`This run changes the adapter only ${updates} times, which may be too few for lessons to stick. More passes, or fewer lessons per step, give more.`);
    if (updates !== null && updates > 800) notes.push(`This run changes the adapter ${updates} times, which is a lot: it may repeat lessons word for word and forget more of what it knew. Fewer passes would do.`);
    if (set.lr < 0.00005) notes.push('A step this small taught almost nothing in our tests.');
    if (set.r >= 128 && set.ordinary < 60) notes.push('A large adapter forgets more. Keep the everyday questions at 60.');
    if (set.r >= 128 && set.quantization === '4bit') notes.push('A large adapter held at 4 bits learned fewer facts in our tests than at full precision (18 of 24 against 21).');
    if (kind === 'facts' && set.r < 128) notes.push('Facts did not stick with an adapter this small in our tests (11 of 24 at size 64 against 21 at 256).');
    if (set.r >= 128) notes.push('How much the model forgets varies from run to run with a large adapter (8 to 14 of 15 in our tests). Check the "still knows" score, and try another seed if it is low.');
    if (set.rslora && set.parts === 'all') notes.push('Every layer together with rsLoRA made the model forget most of what it knew in two full runs here: it kept 3 and 8 of 15 things, against 14 with every layer alone and 13 with rsLoRA alone. Use one of them.');
    if (set.rslora && set.loraplus > 0) notes.push('rsLoRA and LoRA+ together made the error blow up in a short run here (7.6 against 2.0). Use one of them, or a step a quarter the size.');
    else if (set.loraplus > 0 && set.parts === 'all') notes.push('LoRA+ on every layer left the error high in a short run here (4.3 against 1.8). Take a smaller step with it.');
    if (set.rslora && set.alpha / Math.sqrt(set.r) > 10) notes.push(`With rsLoRA on, a strength of ${set.alpha} at size ${set.r} speaks ${Math.round(set.alpha / Math.sqrt(set.r))} times louder than usual, and 16 times overshot in a short run here. A strength near ${Math.round(Math.sqrt(set.r) * 4)} is safer.`);
    if (set.dora && set.parts === 'all') notes.push('DoRA on every layer took half as much graphics memory again in a short run here (5.1 GB against 3.4), which the estimate above does not count.');
    if (set.neftune > 0) notes.push('With noise on it learned more slowly in a short run here (error 2.7 against 2.1 on lessons held back, after one pass), and the error shown while it trains reads higher still. Give it a few more passes.');
    if (set.onPrompt) notes.push('The error shown then counts the questions too, so it reads higher (3.3 against 2.0 in a short run here) and cannot be compared with a usual run.');
    return notes;
};
// What each desktop app last said about training on its computer, kept in memory like its pooling state.
const trainKits = new Map();
const presentTraining = (job) => ({
    id: job.id, where: job.where, device: String(job.device), name: job.name, base: job.base, kind: job.kind, settings: job.settings || null, lessons: job.lessons, status: job.status, stage: job.stage, percent: job.percent, loss: job.loss,
    before: job.before?.of ? job.before : null, after: job.after?.of ? job.after : null, seconds: job.seconds, detail: job.detail, startedAt: job.createdAt, finishedAt: job.finishedAt
});
const TRAIN_LIVE = ['queued', 'setting-up', 'scoring', 'training', 'saving'];
const trainingReady = (device) => {
    const kit = trainKits.get(String(device.id));
    const card = (device.hardware?.gpus || []).find((gpu) => /nvidia|geforce|rtx|gtx|quadro|tesla/i.test(gpu.name || ''));
    if (device.kind !== 'companion') return { ready: false, reason: 'Training runs on one of your own computers, through the desktop app.' };
    if (!deviceGateway.isOnline(device.id)) return { ready: false, reason: 'This computer is offline.' };
    if (!kit) return { ready: false, reason: 'Update the desktop app on this computer: its version cannot train yet.' };
    if (kit.kit === 'unsupported') return { ready: false, reason: kit.detail || 'This computer cannot train.' };
    if (!card) return { ready: false, reason: 'Training needs an NVIDIA graphics card for now, and this computer has none.' };
    return { ready: true, reason: kit.kit === 'ready' ? null : 'The first run sets training up on this computer: about 5 GB, asked for there.', gpuMb: card.memoryMb || device.hardware?.gpuMemoryMb || 0 };
};

export const listTrainings = asyncHandler(async (req, res) => {
    const [devices, jobs] = await Promise.all([Device.find({ service: SERVICE, kind: 'companion', registeredBy: req.user.id }), Training.find({ service: SERVICE, owner: req.user.id }).sort({ createdAt: -1 }).limit(30)]);
    res.status(200).json({
        success: true,
        bases: TRAIN_BASES,
        kinds: Object.entries(TRAIN_KINDS).map(([id, kind]) => ({ id, label: kind.label, about: kind.about })),
        groups: TRAIN_GROUPS,
        settings: TRAIN_SETTINGS,
        limits: { least: TRAIN_MIN_LESSONS, most: TRAIN_MAX_LESSONS },
        computers: devices.map((device) => ({ id: device.id, name: device.name, ...trainingReady(device) })),
        trainings: jobs.map(presentTraining)
    });
});

// What one model would take of one computer, for the page to say before a run is started.
export const checkTrainingBase = asyncHandler(async (req, res) => {
    const device = await Device.findOne({ _id: req.query.device, service: SERVICE, kind: 'companion', registeredBy: req.user.id });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    const base = await trainBase(req.query.source);
    if (base.problem) return res.status(200).json({ success: true, base: null, fits: false, lacks: 'origin', reason: base.problem });
    res.status(200).json({ success: true, base, ...trainFit(trainPlace(device), base, req.query.kind) });
});
// A model's shape as its own file gives it: how many layers, how wide, how many attention heads. The Training Lab draws it.
export const modelShape = (name, info = {}) => {
    const arch = info['general.architecture'];
    const read = (key) => Number(info[`${arch}.${key}`]) || 0;
    const blocks = read('block_count'), width = read('embedding_length'), heads = read('attention.head_count');
    if (!arch || !blocks || !width || !heads) return null;
    return {
        model: name, params: Number(info['general.parameter_count']) || 0, blocks, width, ffn: read('feed_forward_length') || width * 4, heads, kv: read('attention.head_count_kv') || heads, ctx: read('context_length') || 8192,
        ...(read('vocab_size') ? { vocab: read('vocab_size') } : {}), ...(read('expert_count') ? { experts: read('expert_count'), used: read('expert_used_count') } : {})
    };
};
// Every model downloaded on one computer, with whether it can be trained there and, if not, exactly why. A model that
// only lacks a large enough graphics card says how large a card it needs: that is what a rented one will be chosen by.
export const listTrainable = asyncHandler(async (req, res) => {
    const device = await Device.findOne({ _id: req.query.device, service: SERVICE, kind: 'companion', registeredBy: req.user.id });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    const place = trainPlace(device);
    const ollama = createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(device.id));
    let installed = [];
    if (deviceGateway.isOnline(device.id)) {
        try {
            installed = ((await ollama.list()).models || []).slice(0, 60);
        } catch {
            installed = [];
        }
    }
    const models = await Promise.all(installed.map(async (model) => {
        const about = { name: model.name, sizeMb: Math.round((model.size || 0) / MB), quantization: model.details?.quantization_level || null };
        let shown = null;
        try {
            shown = await ollama.show(model.name);
        } catch {
            shown = null;
        }
        const info = shown?.model_info || {};
        const parameters = Number(info['general.parameter_count']) || 0;
        if ((shown?.capabilities || []).includes('embedding') || /embed/i.test(model.name)) return { ...about, parameters, state: 'other', reason: 'This model turns text into numbers for searching. It does not chat, so there is nothing to teach it this way.' };
        if (!shown || !parameters) return { ...about, parameters, state: 'other', reason: 'This model runs somewhere else, not from a file on this computer, so it cannot be trained here.' };
        about.shape = modelShape(model.name, info);
        const origin = await trainOrigin(info);
        if (origin.problem) return { ...about, parameters, state: origin.lacks, reason: origin.problem };
        const fit = trainFit(place, origin, req.query.kind);
        return { ...about, parameters, source: origin.source, licence: origin.licence, needs: fit.needs, state: fit.fits ? 'ready' : fit.lacks, reason: fit.reason, ...(fit.lacks === 'card' ? { cardMb: fit.needs.gpuMb } : {}) };
    }));
    res.status(200).json({ success: true, computer: { id: device.id, name: device.name, ready: place.ready, reason: place.reason, gpuMb: place.gpuMb || 0, memoryMb: place.memoryMb }, models });
});

// What a run would be with the settings as they stand: every value, the number of changes to the adapter, whether it
// fits, and what our own tests say about it. Asked for as a person edits; the lessons themselves are not sent.
export const planTraining = asyncHandler(async (req, res) => {
    const { device: deviceId, base: source, kind, count = 0, longest = 0, settings: given = {} } = req.body;
    const device = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion', registeredBy: req.user.id });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    const wrong = settingsProblem(given);
    if (wrong) return res.status(400).json({ success: false, code: 'TRAIN_SETTINGS', message: wrong });
    const base = await trainBase(source);
    const place = trainPlace(device);
    const plain = trainSettings({ count, longest }, kind, given);
    const settings = base.problem ? plain : trainSettings({ count, longest }, kind, given, roomOf(place, base));
    // What was set to fit this card instead of by the lessons, for the page to say so.
    const fitted = ['batch', 'accumulate', 'checkpointing'].filter((id) => plain[id] !== settings[id]);
    const fit = base.problem ? { fits: false, needs: null, lacks: 'origin', reason: base.problem } : trainFit(place, base, kind, settings, longest);
    const updates = count > 0 ? trainUpdates(count, settings) : null;
    res.status(200).json({ success: true, settings, fitted, updates, base: base.problem ? null : base, ...fit, notes: trainNotes(count, kind, settings, updates, { fitted, needs: fit.needs, gpuMb: place.gpuMb }), canChange: place.sizes });
});

// Starts a training for a person: the Train tab and the Training Lab both come here. Answers with the status and body to send.
const beginTraining = async (userId, { device: deviceId, base: baseId, name, kind, lessons: given, settings: changed = {} }) => {
    const refuse = (status, code, message) => ({ status, body: { success: false, code, message } });
    const device = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion', registeredBy: userId });
    if (!device) return { status: 404, body: { success: false, message: 'Device not found' } };
    const state = trainingReady(device);
    if (!state.ready) return refuse(409, 'TRAIN_NOT_READY', state.reason);
    const base = await trainBase(baseId);
    if (base.problem) return refuse(400, 'TRAIN_BASE_UNKNOWN', base.problem);
    const wrong = settingsProblem(changed);
    if (wrong) return refuse(400, 'TRAIN_SETTINGS', wrong);
    // A desktop app from before the settings could be changed trains with the usual ones only, and would not say so.
    if (Object.keys(changed).length > 0 && !trainPlace(device).sizes) return refuse(409, 'TRAIN_NOT_READY', 'Update the desktop app on that computer to change the settings: its version trains with the usual ones only.');
    const read = readLessons(given);
    if (read.problem) return refuse(400, 'TRAIN_LESSONS', read.problem);
    const place = trainPlace(device);
    const settings = trainSettings(read.lessons, kind, changed, roomOf(place, base));
    const fit = trainFit(place, base, kind, settings, longestOf(read.lessons));
    if (!fit.fits) return refuse(409, 'TRAIN_TOO_LARGE', fit.reason);
    if (await Training.exists({ service: SERVICE, device: device.id, status: { $in: TRAIN_LIVE } })) return refuse(409, 'TRAIN_BUSY', 'This computer is already training a model. Wait for it, or stop it.');
    let installed = [];
    try {
        installed = (await createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(device.id)).list()).models || [];
    } catch {
        installed = [];
    }
    if (installed.some((model) => model.name === `${name}:latest` || model.name === name)) return refuse(409, 'TRAIN_NAME_TAKEN', `This computer already has a model called ${name}. Choose another name.`);
    const job = await Training.create({ owner: userId, device: device.id, name, base: base.source, kind, settings, lessons: read.lessons.length, status: 'queued', stage: 'Waiting for the computer' });
    // The lessons to ask again afterwards, spread over the whole set: how many the model can give back.
    const every = Math.max(1, Math.floor(read.lessons.length / 20));
    const probes = read.lessons.filter((row, at) => at % every === 0).slice(0, 20).map((row) => ({ messages: row.slice(0, -1), answer: row.at(-1).content }));
    const sent = deviceGateway.order(device.id, {
        type: 'train', action: 'run',
        // Unless the person chose, a larger model is made smaller at the end (4 bits), as Ollama's own are, so it runs where it was trained.
        job: { id: job.id, name, source: base.source, shrink: settings.shrink === 'q4' || (settings.shrink === 'auto' && base.parameters > 2e9), large: base.parameters > 2e9, settings, lessons: read.lessons, probes, ordinary: TRAIN_ORDINARY.slice(0, settings.ordinary), control: TRAIN_CONTROL.map(([question, must]) => ({ question, must })) }
    });
    if (!sent) {
        await Training.updateOne({ _id: job.id }, { status: 'failed', detail: 'The computer went offline before the training reached it.', finishedAt: new Date() });
        return refuse(409, 'DEVICE_OFFLINE', 'The computer went offline before the training reached it.');
    }
    // An app too old to know the order stays silent: the run is not left waiting for ever.
    const silent = setTimeout(() => {
        Training.updateOne({ _id: job.id, status: 'queued' }, { status: 'failed', detail: 'The desktop app on that computer did not answer. Update it and try again.', finishedAt: new Date() }).catch(() => {});
    }, TRAIN_SILENT_MS);
    silent.unref?.();
    getNotificationService().notify(userId, 'activity:changed');
    return { status: 202, body: { success: true, training: presentTraining(job), unread: read.unread, settings } };
};
export const startTraining = asyncHandler(async (req, res) => {
    const { status, body } = await beginTraining(req.user.id, req.body);
    res.status(status).json(body);
});

const ownTraining = (req) => Training.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id });
export const stopTraining = asyncHandler(async (req, res) => {
    const job = await ownTraining(req);
    if (!job) return res.status(404).json({ success: false, message: 'Training not found' });
    if (TRAIN_LIVE.includes(job.status)) {
        deviceGateway.order(job.device, { type: 'train', action: 'stop', id: job.id });
        Object.assign(job, { status: 'stopped', stage: null, detail: 'Stopped before it finished. Nothing was added to the computer\'s models.', finishedAt: new Date() });
        await job.save();
    }
    res.status(200).json({ success: true, training: presentTraining(job) });
});
export const removeTraining = asyncHandler(async (req, res) => {
    const job = await ownTraining(req);
    if (!job) return res.status(404).json({ success: false, message: 'Training not found' });
    if (TRAIN_LIVE.includes(job.status)) return res.status(409).json({ success: false, code: 'TRAIN_RUNNING', message: 'Stop the training before removing it from the list.' });
    await job.deleteOne();
    res.status(200).json({ success: true });
});

// What the desktop app reports: whether training is set up there, and how the run it holds is doing.
const TRAIN_STATES = ['setting-up', 'scoring', 'training', 'saving', 'done', 'failed', 'stopped'];
const scoreOf = (given) => {
    const count = (value) => (Number.isInteger(value) && value >= 0 && value <= 1000 ? value : 0);
    return given && typeof given === 'object' ? { recalled: count(given.recalled), of: count(given.of), kept: count(given.kept), keptOf: count(given.keptOf) } : undefined;
};
deviceGateway.on('train', async (deviceId, data) => {
    try {
        trainKits.set(String(deviceId), { version: Number.isInteger(data?.version) ? data.version : 1, kit: ['ready', 'none', 'unsupported'].includes(data?.kit) ? data.kit : 'none', detail: data?.detail ? clip(String(data.detail), 200) : null });
        const report = data?.job;
        if (!report || !mongoose.isValidObjectId(report.id) || !TRAIN_STATES.includes(report.status)) return;
        const job = await Training.findOne({ _id: report.id, service: SERVICE, device: deviceId });
        if (!job || !TRAIN_LIVE.includes(job.status)) return;
        const ended = ['done', 'failed', 'stopped'].includes(report.status);
        Object.assign(job, {
            status: report.status, stage: report.stage ? clip(String(report.stage), 120) : null,
            percent: Number.isFinite(report.percent) ? Math.min(100, Math.max(0, Math.round(report.percent))) : job.percent,
            loss: Number.isFinite(report.loss) ? Math.round(report.loss * 1000) / 1000 : job.loss,
            seconds: Number.isFinite(report.seconds) ? Math.max(0, Math.round(report.seconds)) : job.seconds,
            detail: report.detail ? clip(String(report.detail), 400) : job.detail,
            ...(scoreOf(report.before) ? { before: scoreOf(report.before) } : {}), ...(scoreOf(report.after) ? { after: scoreOf(report.after) } : {}),
            ...(ended ? { finishedAt: new Date(), percent: report.status === 'done' ? 100 : job.percent } : {})
        });
        await job.save();
        const notices = getNotificationService();
        if (report.status === 'done') notices.notify(job.owner, 'training:finished', { level: 'success', title: 'Training finished', message: `${job.name} is trained and is now among that computer's models.`, id: job.id, path: '/models?tab=train' });
        if (report.status === 'failed') notices.notify(job.owner, 'training:failed', { level: 'error', title: 'Training failed', message: `${job.name} could not be trained. ${job.detail || ''}`.trim(), id: job.id, path: '/models?tab=train' });
        notices.notify(job.owner, 'activity:changed');
    } catch (error) {
        logger.warn('[Training] A report could not be kept', { deviceId: String(deviceId), message: error.message });
    }
});
// A computer that comes back is asked how its run is doing; one that has gone leaves its report as it was.
deviceGateway.on('online', (deviceId) => {
    Training.find({ service: SERVICE, device: deviceId, status: { $in: TRAIN_LIVE } }).then((jobs) => {
        deviceGateway.order(deviceId, { type: 'train', action: 'state', ids: jobs.map((job) => job.id) });
    }).catch(() => {});
});
deviceGateway.on('offline', (deviceId) => trainKits.delete(String(deviceId)));

// ---------------------------------------------------------------------------------------------
// Rented graphics cards (Stage 5G). A person rents a card by the hour from prepaid credit; the machine is one of
// their computers until it ends. A machine must never be left running, so: the whole limit is set aside before it
// starts, every pass of watchRentals ends what is over its time, its money or its idle time, a machine that carries
// this server's name mark with no rental is deleted, and a rental counts as ended only once Hyperstack no longer
// knows the machine. The same pass runs from watch.js on a schedule of its own, for when this server is down.
// All money is in cents. Suggested values, for the owner to confirm.
// ---------------------------------------------------------------------------------------------
// The share of a rented machine's disk the models chosen when renting may take; the rest is kept for the system and Ollama.
const RENTAL_DISK_SHARE = 0.85;
export const RENTAL_RULES = {
    markup: 0.30,
    limit: 1000,
    hours: 2,
    mostHours: 12,
    idleMinutes: 30,
    startMinutes: 20,
    warnMinutes: 5,
    // Rentals one person may have at once (the page asks before a third), and the longest one may run, extended or not.
    atOnce: 4,
    longestHours: 24,
    reserve: 200
};
const RENTAL_ENDS = {
    asked: 'you ended it',
    limit: 'it reached its spending limit',
    time: 'it reached its time limit',
    idle: 'nothing had run on it for a while',
    failed: 'it could not be started',
    gone: 'the machine stopped unexpectedly'
};
const MINUTE_MS = 60000;
const holdOf = (rental) => `rental:${rental.id}`;
const atMostRentals = () => (RENTAL_RULES.atOnce === 1 ? 'You already have a rented computer. End it before renting another.' : `You already have ${RENTAL_RULES.atOnce} rented computers, the most at once. End one before renting another.`);
// Every hold a rental has: the one it started with, then one for each extension that needed more credit.
const holdsOf = (rental) => {
    const extra = (rental.extended || []).filter((one) => one.hold);
    return [{ hold: holdOf(rental), amount: rental.limit - extra.reduce((sum, one) => sum + one.amount, 0) }, ...extra.map((one) => ({ hold: one.hold, amount: one.amount }))];
};
const cardName = (card) => `${card.count > 1 ? `${card.count} x ` : ''}${card.gpu}`;

// Who may rent is App Base's rights: RENT_COMPUTERS, held by owners and admins only for now (the owner's word,
// 2026-11-27, until pricing is settled in Stage 6C). Test credit is not real money, but a rental spends real money at
// the provider, so with billing in test mode renting is on only where strangers cannot rent: the role new accounts get
// lacks the right, ADMIN_ONLY keeps everyone but admins and owners out, or it is the test suite.
export const rentalsSafeHere = () => moneyIsReal() || !hasRight([ROLES.USER], RIGHTS.RENT_COMPUTERS) || process.env.ADMIN_ONLY === 'true' || process.env.NODE_ENV === 'test';
const rentsHere = (req) => hasRight(req.user.roles, RIGHTS.RENT_COMPUTERS);
export const rentalsOn = () => billingOn() && rentalProviders().length > 0 && rentalsSafeHere();
export const rentalPrice = (cost) => Math.ceil(cost * (1 + RENTAL_RULES.markup));

// What a rental has cost its person so far: whole minutes from the moment the machine was running at Hyperstack,
// never more than was set aside, and nothing for a machine that never became one of their computers.
export const rentalSpent = (rental, until = new Date()) => {
    if (!rental.readyAt || !rental.linkedAt) return 0;
    const minutes = Math.max(1, Math.ceil((new Date(until) - rental.readyAt) / MINUTE_MS));
    return Math.min(rental.limit, Math.ceil(minutes * rental.price / 60));
};

const presentRental = (rental) => {
    const until = rental.endingAt || new Date();
    const spent = rental.state === 'ended' || rental.state === 'ending' ? rental.spent : rentalSpent(rental, until);
    return {
        id: rental.id,
        state: rental.state,
        card: { flavor: rental.card.key || cardKey(rental.card), gpu: rental.card.gpu, count: rental.card.count, memoryMb: rental.card.memoryMb, name: cardName(rental.card) },
        device: rental.device ? String(rental.device) : null,
        price: rental.price,
        limit: rental.limit,
        minutes: rental.minutes,
        idleMinutes: rental.idleMinutes,
        models: rental.models || [],
        // How many hours it can still be extended by, at most 12 at a time.
        moreHours: Math.max(0, Math.min(12, Math.floor((RENTAL_RULES.longestHours * 60 - rental.minutes) / 60))),
        spent,
        startedAt: rental.createdAt,
        readyAt: rental.readyAt,
        linkedAt: rental.linkedAt,
        endsAt: rental.readyAt ? new Date(rental.readyAt.getTime() + rental.minutes * MINUTE_MS) : null,
        endedAt: rental.endedAt,
        reason: rental.reason,
        why: rental.reason ? RENTAL_ENDS[rental.reason] : null,
        detail: rental.detail
    };
};

const tellRenter = (rental, type, level, message) => getNotificationService().notify(rental.user, type, {
    level, title: `Rented ${cardName(rental.card)}`, message, path: '/devices', rental: rental.id
});
const lastOwnerNotice = new Map();
const tellOwners = (type, message) => {
    if (Date.now() - (lastOwnerNotice.get(type) || 0) < 60 * MINUTE_MS) return;
    lastOwnerNotice.set(type, Date.now());
    getNotificationService().notifyRole('OWNER', type, { level: 'warning', title: 'Rented computers', message, path: '/devices' });
};

const refuseRental = (res, status, code, message, extra = {}) => res.status(status).json({ success: false, code, message, ...extra });


// One name for each kind of card across providers, so the page lists it once, at the price of whoever supplies it,
// and never says who that is.
const CARD_FAMILIES = ['rtxpro6000', 'rtx6000ada', 'rtxa6000', 'rtxa5000', 'rtxa4000', 'rtx5090', 'rtx4090', 'rtx3090', 'l40s', 'l40', 'l4', 'a100', 'h100', 'h200', 'b200', 'a40', 'a10', 'v100'];
export const cardKey = (card) => {
    // Hyperstack writes the RTX 6000 Ada as RTX-A6000-ada, which must not be read as the older RTX A6000.
    const name = String(card.gpu || '').toLowerCase().replace(/nvidia|geforce|-?spot/g, '').replace(/[^a-z0-9]/g, '').replace('rtxa6000ada', 'rtx6000ada');
    const family = CARD_FAMILIES.find((one) => name.includes(one)) || name;
    const memory = Math.round((card.memoryMb || 0) / 1024 / (card.count || 1));
    return `${family}-${memory}x${card.count || 1}${card.spot ? '-spot' : ''}`;
};

// Every card any provider has, grouped by kind. The options of a kind that can be had now are in the order they are
// tried: RunPod before Hyperstack, cheaper first within one provider.
const rentalOffers = async () => {
    const providers = rentalProviders();
    const lists = await Promise.allSettled(providers.map((provider) => provider.catalogue()));
    if (lists.length === 0 || lists.every((list) => list.status === 'rejected')) throw lists[0]?.reason || new ProviderError(0, 'No provider is set up');
    const failures = lists.map((list, at) => (list.status === 'rejected' ? { provider: providers[at].label, reason: list.reason?.message } : null)).filter(Boolean);
    const kinds = new Map();
    lists.forEach((list, at) => {
        if (list.status !== 'fulfilled') return;
        for (const card of list.value) {
            const key = cardKey(card);
            if (!kinds.has(key)) kinds.set(key, []);
            kinds.get(key).push({ provider: providers[at], rank: at, card });
        }
    });
    const offers = [...kinds.entries()].map(([key, all]) => {
        const options = all.filter((one) => one.card.available).sort((a, b) => a.rank - b.rank || a.card.cost - b.card.cost);
        return { key, options, shown: options[0] || [...all].sort((a, b) => a.card.cost - b.card.cost)[0] };
    });
    return { offers, failures };
};
const presentCard = (key, card) => ({ flavor: key, name: cardName(card), gpu: card.gpu, count: card.count, memoryMb: card.memoryMb, cpu: card.cpu, ramGb: card.ramGb, diskGb: card.diskGb, spot: Boolean(card.spot), price: rentalPrice(card.cost) });
const canSeeProviders = (req) => hasRight(req.user.roles, RIGHTS.MANAGE_ALL_USERS);

// What Mollama may still owe a provider for the rentals that are open: each one's cost to the end of its time or money.
const stillOwed = (rentals) => rentals.reduce((sum, rental) => {
    const hours = Math.min(rental.minutes / 60, rental.limit / rental.price);
    const used = rental.readyAt ? (Date.now() - rental.readyAt) / (60 * MINUTE_MS) : 0;
    return sum + Math.max(0, hours - used) * rental.cost;
}, 0);

export const listRentalCards = asyncHandler(async (req, res) => {
    if (!rentalsOn() || !rentsHere(req)) return res.status(200).json({ success: true, on: false });
    try {
        const [{ offers, failures }, totals] = await Promise.all([rentalOffers(), balanceOf(req.user.id)]);
        if (failures.length) logger.warn('[Rental] A provider could not be read', { failures });
        const byPrice = (a, b) => a.price - b.price;
        // Admins and owners see who supplies each card and under what name, to check the list; nobody else does.
        const admin = canSeeProviders(req);
        const sourceOf = (offer) => (admin ? { source: (offer.options.length ? offer.options : [offer.shown]).map((option) => `${option.provider.label}: ${option.card.flavor} (${money(option.card.cost)}/h)`).join(' · ') } : {});
        return res.status(200).json({
            success: true,
            on: true,
            cards: offers.filter((offer) => offer.options.length).map((offer) => ({ ...presentCard(offer.key, offer.shown.card), ...sourceOf(offer) })).sort(byPrice),
            // The rest, greyed out on the page.
            unavailable: offers.filter((offer) => !offer.options.length).map((offer) => ({ ...presentCard(offer.key, offer.shown.card), why: 'Out of stock right now', ...sourceOf(offer) })).sort(byPrice),
            rules: { limit: RENTAL_RULES.limit, hours: RENTAL_RULES.hours, mostHours: RENTAL_RULES.mostHours, idleMinutes: RENTAL_RULES.idleMinutes, atOnce: RENTAL_RULES.atOnce, longestHours: RENTAL_RULES.longestHours },
            balance: totals.balance,
            ...(canSeeProviders(req) ? { left: { ...(skippedCards() || {}), failures } } : {})
        });
    } catch (error) {
        logger.warn('[Rental] The cards could not be read', { reason: error.message });
        // Admins and owners are told the provider's own reason, so a wrong key or setting shows on the page.
        return refuseRental(res, 502, 'PROVIDER_DOWN', 'The cards for rent could not be read just now. Try again in a minute.', canSeeProviders(req) ? { detail: error.message } : {});
    }
});

export const listRentals = asyncHandler(async (req, res) => {
    if (!rentalsOn() || !rentsHere(req)) return res.status(200).json({ success: true, on: false, rentals: [] });
    const [open, ended] = await Promise.all([
        Rental.find({ service: SERVICE, user: req.user.id, state: { $ne: 'ended' } }).sort({ createdAt: -1 }),
        Rental.find({ service: SERVICE, user: req.user.id, state: 'ended' }).sort({ createdAt: -1 }).limit(10)
    ]);
    return res.status(200).json({ success: true, on: true, rentals: [...open, ...ended].map(presentRental) });
});

export const startRental = asyncHandler(async (req, res) => {
    if (!rentalsOn() || !rentsHere(req)) return refuseRental(res, 404, 'RENTALS_OFF', 'Renting is not set up');
    const user = req.user.id;
    const open = { service: SERVICE, user, state: { $ne: 'ended' } };
    if (await Rental.countDocuments(open) >= RENTAL_RULES.atOnce) return refuseRental(res, 409, 'ALREADY_RENTING', atMostRentals());

    // The kind of card asked for (or, from older pages, one provider's own name for it), and who can supply it now.
    let offer;
    try {
        const { offers } = await rentalOffers();
        offer = offers.find((one) => one.key === req.body.flavor);
        if (!offer) {
            const named = offers.find((one) => one.options.some((option) => option.card.flavor === req.body.flavor));
            if (named) offer = { ...named, options: named.options.filter((option) => option.card.flavor === req.body.flavor) };
        }
    } catch (error) {
        logger.warn('[Rental] The providers could not be asked', { reason: error.message });
        return refuseRental(res, 502, 'PROVIDER_DOWN', 'The card could not be rented just now. Nothing was charged.', canSeeProviders(req) ? { detail: error.message } : {});
    }
    if (!offer?.options.length) return refuseRental(res, 404, 'CARD_GONE', 'That card is not free to rent right now. Choose another.');

    const first = offer.options[0];
    const price = rentalPrice(first.card.cost);
    // Never more than the person saw: a dearer price is shown to them first.
    if (Number.isInteger(req.body.price) && price > req.body.price) {
        return refuseRental(res, 409, 'PRICE_CHANGED', `That card now costs ${money(price)} an hour. Rent it again at the new price if you want it.`, { price });
    }
    const hours = Math.min(req.body.hours || RENTAL_RULES.hours, RENTAL_RULES.mostHours);
    const limit = req.body.limit || RENTAL_RULES.limit;
    if (limit < price) return refuseRental(res, 400, 'LIMIT_TOO_SMALL', `The spending limit must cover one hour: at least ${money(price)}.`, { least: price });
    // Models to download as soon as it is ready must fit its disk, with room kept for the system and Ollama.
    const models = req.body.models || [];
    if (models.length && first.card.diskGb) {
        const sizes = await Promise.all(models.map(async (name) => {
            const [family, tag = 'latest'] = name.split(':');
            return (await findModel(name))?.sizeMb || (await librarySizes(family).catch(() => new Map())).get(tag) || 0;
        }));
        const room = Math.floor(first.card.diskGb * 1024 * RENTAL_DISK_SHARE);
        const total = sizes.reduce((sum, size) => sum + size, 0);
        if (total > room) return refuseRental(res, 400, 'MODELS_TOO_LARGE', `Those models take about ${Math.ceil(total / 1024)} GB and this card's disk has room for about ${Math.floor(room / 1024)} GB. Choose fewer or smaller ones.`, { totalMb: total, roomMb: room });
    }
    const { balance } = await balanceOf(user);
    if (balance < limit) return refuseRental(res, 402, 'NOT_ENOUGH_CREDIT', `You have ${money(balance)} of credit and this sets aside ${money(limit)}. Add credit first.`, { balance, limit });

    // Mollama pays a provider before its customers pay Mollama, so a provider is used only if Mollama's own balance
    // there covers every open rental with it to its end and this one too. A fallback never costs the person more.
    const openRentals = await Rental.find({ service: SERVICE, state: { $ne: 'ended' } });
    const candidates = [];
    for (const option of offer.options.filter((one) => rentalPrice(one.card.cost) <= price)) {
        let funds;
        try {
            funds = await option.provider.credit();
        } catch (error) {
            logger.warn('[Rental] A provider\'s balance could not be read', { provider: option.provider.id, reason: error.message });
            continue;
        }
        const owed = stillOwed(openRentals.filter((rental) => (rental.provider || 'hyperstack') === option.provider.id));
        const need = Math.min(hours, limit / price) * option.card.cost;
        if (funds.canCreate && funds.credit - owed - need >= RENTAL_RULES.reserve) candidates.push(option);
        else {
            logger.warn('[Rental] A provider was passed over: Mollama\'s balance there is too low', { provider: option.provider.id, credit: funds.credit, owed: Math.round(owed), need: Math.round(need) });
            tellOwners('rental:funds', `Mollama's balance at ${option.provider.label} is low (${money(funds.credit)} left), so it was passed over for a rental.`);
        }
    }
    if (!candidates.length) return refuseRental(res, 503, 'RENTALS_PAUSED', 'No more computers can be rented right now. Nothing was charged. Try again later.');
    const card = { ...candidates[0].card, key: offer.key };

    // Two requests at the same moment both pass the count above, so each open rental takes one of its person's
    // places, and the database lets a place be taken once.
    await Rental.init();
    const id = new mongoose.Types.ObjectId();
    let rental = null;
    for (let slot = 0; slot < RENTAL_RULES.atOnce && !rental; slot += 1) {
        rental = await Rental.create({
            _id: id, user, slot, price, cost: card.cost, limit, minutes: hours * 60, idleMinutes: RENTAL_RULES.idleMinutes, provider: candidates[0].provider.id, models,
            card: { key: card.key, flavor: card.flavor, gpu: card.gpu, count: card.count, memoryMb: card.memoryMb, region: card.region || '' },
            machine: { name: `${machinePrefix()}${id}` }
        }).catch((error) => {
            if (error?.code !== 11000) throw error;
            return null;
        });
    }
    if (!rental) return refuseRental(res, 409, 'ALREADY_RENTING', atMostRentals());
    const drop = async () => Rental.deleteOne({ _id: rental._id });
    try {
        await setAside(user, limit, holdOf(rental), `${cardName(card)} rented: up to ${money(limit)} set aside`);
    } catch (error) {
        await drop();
        if (error instanceof BillingError) return refuseRental(res, error.statusCode, error.code, error.message);
        throw error;
    }

    const key = crypto.randomBytes(32).toString('hex');
    const device = await Device.create({
        name: `Rented ${cardName(card)}`, kind: 'companion', hostname: `${user}:rented-${rental.id}`, registeredBy: user, keyHash: hashKey(key), rental: rental._id
    });
    rental.device = device._id;
    try {
        const socket = `${process.env.RENTAL_SERVER_URL.replace(/^http/, 'ws').replace(/[/]+$/, '')}/devices`;
        const link = { socket, deviceId: device.id, key };
        // The first provider is tried, then the next when it has no machine to give after all. A machine a refused
        // start left behind carries this rental's name and is found by that provider's sweep.
        let started = null;
        let last = null;
        for (const option of candidates) {
            try {
                const machine = await option.provider.create({ name: rental.machine.name, flavor: option.card.flavor, script: option.provider.id === 'runpod' ? containerScript(link) : machineScript(link) });
                started = { option, machine };
                break;
            } catch (error) {
                last = error;
                logger.warn('[Rental] A provider could not start the machine', { rental: rental.id, provider: option.provider.id, reason: error.message });
            }
        }
        if (!started) throw last || new ProviderError(502, 'No provider started the machine');
        Object.assign(rental, { provider: started.option.provider.id, cost: started.option.card.cost, price: rentalPrice(started.option.card.cost) });
        Object.assign(rental.card, { flavor: started.option.card.flavor, gpu: started.option.card.gpu, region: started.option.card.region || '' });
        rental.machine.id = started.machine;
        await rental.save();
    } catch (error) {
        logger.warn('[Rental] The machine could not be started', { rental: rental.id, reason: error.message });
        // The machine may exist all the same, so the rental is ended the careful way: nothing is given back until it is gone.
        await rental.save();
        await beginRentalEnd(rental, 'failed', null);
        return refuseRental(res, 502, 'RENT_FAILED', 'The computer could not be started. Nothing was charged.', { rental: presentRental(rental) });
    }
    logger.info('[Rental] Started', { rental: rental.id, user: String(user), provider: rental.provider, flavor: rental.card.flavor, price: rental.price, limit, keep: true });
    getNotificationService().sendToUser(String(user), { type: 'device:changed', data: { deviceId: device.id, online: false } });
    return res.status(201).json({ success: true, rental: presentRental(rental) });
});

// A rental ends in two steps. First it is marked as ending, its charge is fixed and its replies are ended; then the
// machine is deleted, again and again if need be, and only when Hyperstack no longer knows it is the unused credit
// given back and the rental shown as ended.
const finishRental = async (rental) => {
    try {
        if (!rental.machine.id) {
            const found = (await providerOf(rental.provider).list()).find((machine) => machine.name === rental.machine.name);
            if (found) rental.machine.id = found.id;
            // A machine whose start was never answered may still appear, so its absence is believed only after a while.
            else if (Date.now() - rental.createdAt < 3 * MINUTE_MS) return false;
        }
        if (rental.machine.id && await providerOf(rental.provider).state(rental.machine.id) !== 'GONE') {
            rental.deleteTries += 1;
            await rental.save();
            if (rental.deleteTries % 10 === 0) tellOwners('rental:stuck', `A rented machine (${rental.machine.name}) has not gone after ${rental.deleteTries} tries to delete it. Check it at ${providerOf(rental.provider).label}.`);
            await providerOf(rental.provider).remove(rental.machine.id);
            return false;
        }
    } catch (error) {
        logger.warn('[Rental] The machine is not confirmed gone yet', { rental: rental.id, tries: rental.deleteTries, reason: error.message });
        await rental.save().catch(() => {});
        return false;
    }

    // What was used is charged against each hold in turn, and what is left of each comes back.
    let unpaid = rental.spent;
    for (const { hold, amount } of holdsOf(rental)) {
        const used = Math.min(unpaid, amount);
        unpaid -= used;
        await settle(rental.user, hold, used, `${cardName(rental.card)} rented: ${money(used)} used of ${money(amount)} set aside, the rest returned`);
    }
    if (rental.device) {
        await Device.deleteOne({ _id: rental.device, service: SERVICE });
        deviceGateway.disconnect(rental.device);
        getNotificationService().sendToUser(String(rental.user), { type: 'device:changed', data: { deviceId: String(rental.device), online: false } });
    }
    rental.state = 'ended';
    rental.slot = undefined;
    rental.endedAt = new Date();
    await rental.save();
    logger.info('[Rental] Ended', { rental: rental.id, reason: rental.reason, spent: rental.spent, keep: true });
    tellRenter(rental, 'rental:ended', rental.reason === 'asked' ? 'info' : 'warning',
        `It has ended because ${RENTAL_ENDS[rental.reason]}. It cost ${money(rental.spent)}; ${money(rental.limit - rental.spent)} is back in your credit.`);
    return true;
};

const beginRentalEnd = async (rental, reason, detail = null) => {
    if (rental.state === 'ended') return true;
    if (rental.state !== 'ending') {
        rental.state = 'ending';
        rental.endingAt = new Date();
        rental.reason = reason;
        rental.detail = detail;
        rental.spent = rentalSpent(rental, rental.endingAt);
        await rental.save();
        if (rental.device) await endReplies(repliesOn(rental.device), { code: 'RENTAL_ENDED', detail: `It ended because ${RENTAL_ENDS[reason]}.` });
    }
    return finishRental(rental);
};

// More time for an open rental. When its spending limit would not cover the longer time, the difference is set aside
// as a hold of its own; Mollama's balance at the provider must cover the extra time, as at the start.
export const extendRental = asyncHandler(async (req, res) => {
    if (!rentalsOn() || !rentsHere(req)) return refuseRental(res, 404, 'RENTALS_OFF', 'Renting is not set up');
    const rental = await Rental.findOne({ _id: req.params.id, service: SERVICE, user: req.user.id });
    if (!rental) return refuseRental(res, 404, 'NO_SUCH_RENTAL', 'Rental not found');
    if (!['starting', 'running'].includes(rental.state)) return refuseRental(res, 409, 'RENTAL_ENDING', 'This rental has ended or is ending, so it cannot be extended.');
    const hours = req.body.hours;
    const minutes = rental.minutes + hours * 60;
    if (minutes > RENTAL_RULES.longestHours * 60) {
        return refuseRental(res, 400, 'TOO_LONG', `A rental can run for at most ${RENTAL_RULES.longestHours} hours in all. This one could have ${Math.max(0, Math.floor((RENTAL_RULES.longestHours * 60 - rental.minutes) / 60))} more.`);
    }
    const extra = Math.max(0, Math.ceil(minutes * rental.price / 60) - rental.limit);
    const more = hours === 1 ? 'an hour' : `${hours} hours`;
    if (extra > 0) {
        const { balance } = await balanceOf(rental.user);
        if (balance < extra) return refuseRental(res, 402, 'NOT_ENOUGH_CREDIT', `You have ${money(balance)} of credit and ${more} more sets aside ${money(extra)}. Add credit first.`, { balance, need: extra });
    }
    try {
        const provider = providerOf(rental.provider);
        const funds = await provider.credit();
        const others = (await Rental.find({ service: SERVICE, state: { $ne: 'ended' }, _id: { $ne: rental._id } })).filter((one) => (one.provider || 'hyperstack') === rental.provider);
        const longer = { readyAt: rental.readyAt, cost: rental.cost, price: rental.price, minutes, limit: rental.limit + extra };
        if (!funds.canCreate || funds.credit - stillOwed([...others, longer]) < RENTAL_RULES.reserve) {
            tellOwners('rental:funds', `Mollama's balance at ${provider.label} is low (${money(funds.credit)} left), so a rental could not be extended.`);
            return refuseRental(res, 503, 'RENTALS_PAUSED', 'This rental cannot be extended right now. Nothing was charged. It runs to its present end.');
        }
    } catch (error) {
        logger.warn('[Rental] The provider could not be asked about an extension', { rental: rental.id, reason: error.message });
        return refuseRental(res, 502, 'PROVIDER_DOWN', 'This rental could not be extended just now. Nothing was charged. Try again in a minute.', canSeeProviders(req) ? { detail: error.message } : {});
    }
    const hold = extra > 0 ? `${holdOf(rental)}:more:${rental.extended.length + 1}` : null;
    if (hold) {
        try {
            await setAside(rental.user, extra, hold, `${cardName(rental.card)} rented: ${money(extra)} more set aside for ${more} more`);
        } catch (error) {
            if (error instanceof BillingError) return refuseRental(res, error.statusCode, error.code, error.message);
            throw error;
        }
    }
    rental.extended.push({ hours, hold, amount: extra, at: new Date() });
    rental.minutes = minutes;
    rental.limit += extra;
    // The warnings that it was near its time or spending limit no longer hold.
    rental.warned = rental.warned.filter((one) => one === 'idle');
    await rental.save();
    logger.info('[Rental] Extended', { rental: rental.id, hours, setAside: extra, keep: true });
    return res.status(200).json({ success: true, rental: presentRental(rental) });
});

export const endRental = asyncHandler(async (req, res) => {
    const rental = await Rental.findOne({ _id: req.params.id, service: SERVICE, user: req.user.id });
    if (!rental) return refuseRental(res, 404, 'NO_SUCH_RENTAL', 'Rental not found');
    await beginRentalEnd(rental, 'asked');
    return res.status(200).json({ success: true, rental: presentRental(rental) });
});

const markRentalLinked = async (rental) => {
    if (rental.linkedAt || rental.state !== 'starting') return;
    rental.linkedAt = new Date();
    rental.activeAt = rental.linkedAt;
    rental.readyAt = rental.readyAt || rental.linkedAt;
    rental.state = 'running';
    await rental.save();
    const models = rental.models || [];
    tellRenter(rental, 'rental:ready', 'success', models.length
        ? `It is ready, and ${models.length === 1 ? models[0] : `${models.length} models`} ${models.length === 1 ? 'is' : 'are'} downloading onto it. Choose it in a chat once ${models.length === 1 ? 'that is' : 'one is'} done.`
        : 'It is ready. Download a model onto it from the Models page, then choose it in a chat.');
    for (const name of models) {
        try {
            const [family, tag = 'latest'] = name.split(':');
            const sizeHintMb = (await findModel(name))?.sizeMb || (await librarySizes(family).catch(() => new Map())).get(tag) || null;
            await deviceScope.run({ kind: 'companion', id: String(rental.device) }, () => downloads.enqueue({ model: name, userId: String(rental.user), sizeHintMb }));
        } catch (error) {
            logger.warn('[Rental] A chosen model could not be queued', { rental: rental.id, model: name, reason: error.message });
            tellRenter(rental, 'rental:download', 'warning', `${name} could not be downloaded onto it: ${error.detail || error.message}`);
        }
    }
};
deviceGateway.on('online', async (deviceId) => {
    try {
        const rental = await Rental.findOne({ service: SERVICE, device: deviceId, state: 'starting' });
        if (rental) await markRentalLinked(rental);
    } catch (error) {
        logger.warn('[Rental] A rented computer came online but could not be marked', { deviceId: String(deviceId), error: error.message });
    }
});

const watchRental = async (rental, { alone }) => {
    if (rental.state === 'ending') return finishRental(rental);
    const now = Date.now();
    let status = null;
    try {
        if (rental.machine.id) status = await providerOf(rental.provider).state(rental.machine.id);
    } catch {
        // The limits below run on this server's own clock, so they hold while the provider cannot be asked.
    }
    if (status === 'ACTIVE' && !rental.readyAt) rental.readyAt = new Date();
    if (!alone && rental.device && deviceGateway.isOnline(rental.device)) await markRentalLinked(rental);

    if (status === 'GONE' || status === 'ERROR') return beginRentalEnd(rental, rental.linkedAt ? 'gone' : 'failed');
    if (!rental.linkedAt) {
        if (now - rental.createdAt > RENTAL_RULES.startMinutes * MINUTE_MS) return beginRentalEnd(rental, 'failed', `It was not ready within ${RENTAL_RULES.startMinutes} minutes.`);
        if (rental.isModified()) await rental.save();
        return false;
    }

    const busy = (!alone && repliesOn(rental.device).length > 0) || Boolean(await Download.exists({ service: SERVICE, device: rental.device, status: { $in: ['downloading', 'queued'] } }));
    if (busy) rental.activeAt = new Date();
    const left = {
        limit: (rental.limit - rentalSpent(rental)) / rental.price * 60,
        time: rental.minutes - (now - rental.readyAt) / MINUTE_MS,
        idle: rental.idleMinutes - (now - rental.activeAt) / MINUTE_MS
    };
    const [why, minutes] = Object.entries(left).sort((a, b) => a[1] - b[1])[0];
    if (rentalSpent(rental) >= rental.limit) return beginRentalEnd(rental, 'limit');
    if (left.time <= 0) return beginRentalEnd(rental, 'time');
    if (left.idle <= 0) return beginRentalEnd(rental, 'idle', `Nothing had run on it for ${rental.idleMinutes} minutes.`);
    if (minutes <= RENTAL_RULES.warnMinutes && !rental.warned.includes(why)) {
        rental.warned.push(why);
        tellRenter(rental, 'rental:ending', 'warning', why === 'idle'
            ? `Nothing is running on it, so it ends in about ${Math.max(1, Math.round(minutes))} minutes.`
            : `It ends in about ${Math.max(1, Math.round(minutes))} minutes: it is near its ${why === 'time' ? 'time' : 'spending'} limit.`);
    }
    if (rental.isModified()) await rental.save();
    return false;
};

// A machine with this server's name mark that no open rental knows about is deleted, whoever started it.
export const sweepRentals = async () => {
    let swept = 0;
    for (const provider of rentalProviders()) {
        const machines = await provider.list();
        for (const machine of machines) {
            if (machine.status === 'DELETING') continue;
            const id = machine.name.slice(machinePrefix().length);
            const rental = mongoose.isValidObjectId(id) ? await Rental.findOne({ _id: id, service: SERVICE }) : null;
            // Known only when the open rental is with this provider: a start refused at one provider can leave a
            // machine behind there while the rental runs at the next.
            if (rental && rental.state !== 'ended' && (rental.provider || 'hyperstack') === provider.id) {
                if (!rental.machine.id) await Rental.updateOne({ _id: rental._id }, { 'machine.id': machine.id });
                continue;
            }
            logger.warn('[Rental] Deleting a machine no rental knows about', { provider: provider.id, machine: machine.name, id: machine.id });
            tellOwners('rental:swept', `A machine with no rental (${machine.name}) was found at ${provider.label} and deleted.`);
            await provider.remove(machine.id).catch((error) => logger.warn('[Rental] The machine could not be deleted', { provider: provider.id, machine: machine.name, reason: error.message }));
            swept += 1;
        }
    }
    return swept;
};

// What Mollama expected its providers to bill for one day (UTC) beside what they did bill, machine by machine.
export const compareRentals = async (day = new Date(Date.now() - 24 * 60 * MINUTE_MS).toISOString().slice(0, 10)) => {
    const from = new Date(`${day}T00:00:00Z`);
    const to = new Date(from.getTime() + 24 * 60 * MINUTE_MS);
    const rentals = await Rental.find({ service: SERVICE, readyAt: { $lt: to }, 'machine.id': { $ne: null }, $or: [{ endedAt: null }, { endedAt: { $gt: from } }] });
    let expected = 0;
    let billed = 0;
    let charged = 0;
    let unknown = 0;
    for (const rental of rentals) {
        const start = Math.max(rental.readyAt, from);
        const end = Math.min(rental.endedAt || new Date(), to);
        expected += Math.max(0, end - start) / (60 * MINUTE_MS) * rental.cost;
        if (rental.endedAt && rental.endedAt >= from && rental.endedAt < to) charged += rental.spent;
        const theirs = await providerOf(rental.provider).billed(rental.machine.id, from, to);
        if (theirs === null) unknown += 1;
        else billed += theirs;
    }
    const result = { day, rentals: rentals.length, expected: Math.round(expected), billed, charged, unknown, difference: billed - Math.round(expected) };
    result.matches = unknown === 0 && Math.abs(result.difference) <= Math.max(100, result.expected * 0.1);
    return result;
};
export const getRentalComparison = asyncHandler(async (req, res) => {
    if (!rentalsOn() || !rentsHere(req)) return refuseRental(res, 404, 'RENTALS_OFF', 'Renting is not set up');
    return res.status(200).json({ success: true, ...await compareRentals(req.query.day) });
});

let comparedDay = null;
let watching = false;
// One pass over every open rental, then the sweep, then once a day the comparison with the providers' bills.
// alone: run without the server (watch.js), where nothing is known of who is connected or what is being written.
export const watchRentals = async ({ alone = false } = {}) => {
    if (!rentalsOn() || watching) return null;
    watching = true;
    const report = { seen: 0, ended: 0, swept: 0 };
    try {
        for (const rental of await Rental.find({ service: SERVICE, state: { $ne: 'ended' } })) {
            report.seen += 1;
            try {
                if (await watchRental(rental, { alone })) report.ended += 1;
            } catch (error) {
                logger.error('[Rental] A rental could not be checked', { rental: rental.id, reason: error.message });
            }
        }
        report.swept = await sweepRentals().catch((error) => {
            logger.warn('[Rental] The sweep could not run', { reason: error.message });
            return 0;
        });
        const yesterday = new Date(Date.now() - 24 * 60 * MINUTE_MS).toISOString().slice(0, 10);
        if (!alone && comparedDay !== yesterday) {
            comparedDay = yesterday;
            const compared = await compareRentals(yesterday).catch(() => null);
            if (compared?.rentals) logger.info('[Rental] Compared with the providers\' bills', { ...compared, keep: true });
            if (compared?.rentals && !compared.matches) {
                tellOwners('rental:mismatch', `The providers' bills for ${yesterday} do not match: ${money(compared.expected)} expected, ${money(compared.billed)} billed${compared.unknown ? `, ${compared.unknown} machine(s) not answered` : ''}.`);
            }
        }
    } finally {
        watching = false;
    }
    return report;
};

// THE ARENA
// A project's plan is flow text: steps are nodes (role, computer, model, skills, tools, files and permissions in their
// attributes), connectors say what must finish first, and groups hold steps that share a manager and limits. A run is
// kept on the server and goes on when the page is closed. The master model decides what needs judgement (reviewing what
// came back, improving steps not started yet, writing the final answer); this code does what must not go wrong (order,
// one model at a time on each computer, limits, budgets, stopping and recovery). Every step, reviewer and the master
// answer in a chat of their own, which the person's chat list never shows, through the same reply loop as a chat: tools,
// skills, memory checks and the queue (behind chat replies).
const ARENA_RULES = { atOnce: 2, sendBack: 2, handed: 24000, reviewed: 12000, final: 30000, given: 20000, items: 20, saveMs: 300, tickMs: 15000, checkpointMinutes: 60, waitMinutes: 10, minuteMs: 60000, programMinutes: 5, made: 8, madeChars: 60000, madeBytes: 256 * 1024 };
export const setArenaRules = (rules) => {
    const before = { ...ARENA_RULES };
    Object.assign(ARENA_RULES, rules);
    return before;
};
const ARENA_ACTS = { manager: 'manager', reviewer: 'reviewer', 'fact-checker': 'reviewer', critic: 'reviewer', 'code-reviewer': 'reviewer', tester: 'reviewer', checkpoint: 'checkpoint', program: 'program' };
const ARENA_DOERS = new Set(['worker', 'checkpoint', 'program']);
// The steps that make a result: a model's work, or a program run in a sandbox.
const ARENA_MAKERS = new Set(['worker', 'program']);
const ARENA_LANGUAGES = ['python', 'node', 'bash'];
const ARENA_ACTIVE = ['running', 'stopping', 'answering'];
const ARENA_ENDED = ['done', 'failed', 'skipped', 'stopped'];
const ARENA_PERMISSIONS = ['read', 'save', 'act'];
const ARENA_TAG = /<\s*(Node|Group|Edge)\b((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/\s*>|>([^<]*)<\/\s*\1\s*>|>)/gi;
const ARENA_ATTRIBUTE = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\}|([^\s"'>/]+))/g;
const arenaUnescape = (value) => String(value).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, '\n').replace(/&amp;/g, '&');
const arenaEscape = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '&#10;');
const arenaList = (value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
const arenaWhole = (value, least, most) => (/^\d+$/.test(String(value ?? '')) ? Math.min(Math.max(Number(value), least), most) : null);

// Reads flow text the way the page's Flow component does: boxes need an id, connectors join two steps, and a connector
// to a group puts its step in that group.
export const readFlowText = (text) => {
    const boxes = [];
    const wires = [];
    for (const match of String(text || '').matchAll(ARENA_TAG)) {
        const props = {};
        for (const attribute of match[2].matchAll(ARENA_ATTRIBUTE)) props[attribute[1].toLowerCase()] = arenaUnescape(attribute[2] ?? attribute[3] ?? attribute[4] ?? attribute[5] ?? '').slice(0, 4000);
        if (props.label === undefined && match[4]?.trim()) props.label = arenaUnescape(match[4].trim()).slice(0, 4000);
        (match[1].toLowerCase() === 'edge' ? wires : boxes).push({ kind: match[1].toLowerCase(), props });
    }
    const seen = new Set();
    const named = boxes.filter(({ props }) => props.id && !seen.has(props.id) && seen.add(props.id));
    const groups = named.filter((box) => box.kind === 'group').map((box) => box.props);
    const groupIds = new Set(groups.map((group) => group.id));
    const nodes = named.filter((box) => box.kind === 'node').map((box) => box.props);
    const nodeIds = new Set(nodes.map((node) => node.id));
    const parent = new Map(nodes.filter((node) => groupIds.has(node.group)).map((node) => [node.id, node.group]));
    const edges = [];
    for (const { props } of wires) {
        if (!nodeIds.has(props.source)) continue;
        if (groupIds.has(props.target)) parent.set(props.source, props.target);
        else if (nodeIds.has(props.target) && props.target !== props.source) edges.push(props);
    }
    return { nodes, edges, groups, parent };
};

const arenaStepName = (label, id) => (String(label || '').split('\n').map((line) => line.replace(/[*_#`>~]/g, '').trim()).find(Boolean) || id).slice(0, 120);
// The steps of a plan, the connectors between them (whether one is a review link, how many times work may be sent back
// along it, what passes) and its groups with their limits: models at once, a computer every step runs on, minutes.
// What a step may do when its computer goes offline, besides failing: move (another computer with the same model),
// model (another of the person's models that fits), cloud (the closest Cloud model, paid from credit), wait.
const ARENA_OFFLINE = ['move', 'model', 'cloud', 'wait'];
export const arenaPlan = (text) => {
    const { nodes, edges, groups, parent } = readFlowText(text);
    const groupList = groups.map((group) => ({ id: group.id, name: arenaStepName(group.label, group.id), most: arenaWhole(group.most, 1, 20), computer: group.computer || null, minutes: arenaWhole(group.minutes, 1, 1440) }));
    const groupOf = new Map(groupList.map((group) => [group.id, group]));
    const steps = nodes.map((node) => {
        const group = parent.get(node.id) || null;
        const acts = ARENA_ACTS[node.role] || 'worker';
        return {
            id: node.id,
            name: arenaStepName(node.label, node.id),
            instructions: String(node.label || '').trim(),
            role: node.role || '',
            acts,
            group,
            device: acts === 'program' ? '' : groupOf.get(group)?.computer || node.device || '',
            model: acts === 'checkpoint' || acts === 'program' ? '' : node.model || '',
            tools: arenaList(node.tools),
            skills: arenaList(node.skills),
            files: arenaList(node.files),
            permissions: [...new Set([...arenaList(node.permissions).filter((one) => ARENA_PERMISSIONS.includes(one)), ...(node.changes === 'true' ? ['act'] : [])])],
            each: node.each === 'lines' ? 'lines' : null,
            timeout: acts === 'checkpoint' ? arenaWhole(node.timeout, 1, 1440) || ARENA_RULES.checkpointMinutes : null,
            otherwise: acts === 'checkpoint' ? (node.otherwise === 'stop' ? 'stop' : 'go') : null,
            language: acts === 'program' ? (ARENA_LANGUAGES.includes(node.language) ? node.language : 'python') : null,
            code: acts === 'program' ? String(node.code || '') : null,
            minutes: acts === 'program' ? arenaWhole(node.minutes, 1, 30) || ARENA_RULES.programMinutes : null,
            offline: ARENA_OFFLINE.includes(node.offline) ? node.offline : null,
            wait: arenaWhole(node.wait, 1, 1440),
            after: [...new Set(edges.filter((edge) => edge.target === node.id).map((edge) => edge.source))]
        };
    });
    const links = edges.map((edge) => ({
        from: edge.source,
        to: edge.target,
        review: edge.review === 'true',
        sendBack: arenaWhole(edge.sendback, 0, 5),
        passes: ['full', 'summary'].includes(edge.passes) ? edge.passes : 'full'
    }));
    return { steps, links, groups: groupList };
};

// What stops a plan from running, by step, in plain words.
const arenaProblems = async (owner, steps, groups = []) => {
    const problems = {};
    const add = (id, text) => (problems[id] ||= []).push(text);
    const ids = [...new Set([...steps.map((step) => step.device), ...groups.map((group) => group.computer)].filter((id) => mongoose.isValidObjectId(id)))];
    const devices = new Map((await Device.find({ _id: { $in: ids }, service: SERVICE })).map((device) => [device.id, device]));
    const theirs = (device) => device && (device.kind === 'local' ? localEnabled() : ['companion', 'pool'].includes(device.kind) && String(device.registeredBy) === String(owner));
    for (const step of steps) {
        if (!step.instructions) add(step.id, 'Say what this step should do.');
        if (step.role === 'group') add(step.id, 'This box is marked as a group, but a group is a frame around steps: draw a group, put its steps inside it, and give this box a step\'s role or remove it.');
        if (step.acts === 'checkpoint') continue;
        if (step.acts === 'program') {
            if (!sandboxReady()) add(step.id, 'Programs cannot run here: sandboxes are not set up.');
            else if (!step.code.trim() && step.after.length === 0) add(step.id, 'Write its program, or connect a step that writes one into it.');
            continue;
        }
        if (!step.model) add(step.id, 'Choose a model for this step.');
        else if (!step.device) add(step.id, 'Choose the computer its model runs on.');
        if (step.device) {
            const device = devices.get(step.device);
            if (!theirs(device)) add(step.id, 'Plans run on your own computers: choose one of them.');
            else if (!isOnline(device)) add(step.id, `${device.name} is offline.`);
            else if (device.paused) add(step.id, `${device.name} is paused.`);
        }
        if (step.skills.length > MAX_CHAT_SKILLS) add(step.id, `A step holds at most ${MAX_CHAT_SKILLS} skills.`);
    }
    for (const group of groups) if (group.computer && !theirs(devices.get(group.computer))) add(group.id, 'The group is pinned to a computer that is not one of yours.');
    const byId = new Map(steps.map((step) => [step.id, step]));
    const state = new Map();
    const circle = (id) => {
        if (state.get(id) === 'done') return false;
        if (state.get(id) === 'open') return true;
        state.set(id, 'open');
        const found = (byId.get(id)?.after || []).some(circle);
        state.set(id, 'done');
        return found;
    };
    for (const step of steps) if (circle(step.id)) add(step.id, 'This step waits on itself through a circle of connectors.');
    // In a plan with connectors, a step with none and no group is almost always one the drawing left behind.
    const linked = new Set(steps.flatMap((step) => (step.after.length ? [step.id, ...step.after] : [])));
    if (linked.size > 0) for (const step of steps) if (!linked.has(step.id) && !step.group) add(step.id, 'Nothing leads into or out of this step: connect it, or put it in the group whose work it is.');
    if (!steps.some((step) => ARENA_MAKERS.has(step.acts))) (problems.plan ||= []).push('Add a step that does the work.');
    return problems;
};

const arenaRuns = new Map();
const presentArenaStep = (step) => ({
    id: step.id, name: step.name, role: step.role, acts: step.acts, group: step.group, device: step.device, model: step.model,
    after: step.after, permissions: step.permissions, each: step.each || null, timeout: step.timeout || null, otherwise: step.otherwise || null,
    language: step.language || null, offline: step.offline || null, held: step.held ? { name: step.held.name, until: step.held.until } : null,
    made: (step.made || []).map((file) => ({ name: file.name, size: file.size, kept: file.text !== undefined || file.data !== undefined })),
    state: step.state, tries: step.tries, accepted: step.accepted, reviewer: step.reviewer || null, result: step.result || '', message: step.message || '',
    log: step.log || [], chatId: step.chatId || null, given: (step.given || []).map((file) => ({ path: file.path, chars: file.text?.length || 0, error: file.error || null })),
    retried: step.retried ? { from: step.retried.from, to: step.retried.to } : null, sources: step.sources || [], web: Boolean(step.web), receipts: (step.receipts || []).map(({ tool, at }) => ({ tool, at })), replays: step.replays || [],
    askedAt: step.askedAt || null, startedAt: step.startedAt || null, endedAt: step.endedAt || null
});
// The files a run holds: every step's result, the files steps were given, and the final answer. They are offered to be
// saved to the person's files from the page, with their own sign-in.
const arenaShelf = (run) => [
    ...(run.steps || []).filter((step) => step.result && step.acts !== 'checkpoint').map((step) => ({ name: `${step.id}.md`, from: step.name, kind: 'result', chars: step.result.length })),
    ...(run.steps || []).flatMap((step) => (step.made || []).filter((file) => file.text !== undefined || file.data !== undefined).map((file) => ({ name: `${step.id}/${file.name}`, from: step.name, kind: 'made', chars: file.size, binary: file.data !== undefined }))),
    ...(run.steps || []).flatMap((step) => (step.given || []).filter((file) => file.text).map((file) => ({ name: file.path.split('/').pop(), path: file.path, from: step.name, kind: 'given', chars: file.text.length }))),
    ...(run.final ? [{ name: 'final-answer.md', from: 'the master', kind: 'final', chars: run.final.length }] : [])
];
export const presentArenaRun = (run) => ({
    id: String(run._id), project: String(run.project), number: run.number, status: run.status, task: run.task, minutes: run.minutes || null, mode: run.mode === 'fast' ? 'fast' : 'gentle',
    master: { model: run.master?.model || null, device: run.master?.device || null, chatId: run.master?.chatId || null },
    groups: run.master?.groups || [], steps: (run.steps || []).map(presentArenaStep), links: run.links || [], notes: run.notes || [], trace: run.trace || [],
    changes: run.changes || [], shelf: arenaShelf(run), final: run.final || '', message: run.message || '', from: run.from || null, startedAt: run.startedAt, endedAt: run.endedAt || null
});
const presentArenaProject = (project, running = null) => ({
    id: project.id, name: project.name, plan: project.plan, phase: project.phase, messages: project.messages || [], template: Boolean(project.template),
    master: project.master || {}, notes: project.notes || [], running, createdAt: project.createdAt, updatedAt: project.updatedAt
});

// Saves a run's state and tells the person's open apps, at most every saveMs, or at once.
const saveArena = (live, now = false) => {
    if (now && live.saveTimer) {
        clearTimeout(live.saveTimer);
        live.saveTimer = null;
    }
    if (live.saveTimer) return;
    live.saveTimer = setTimeout(() => {
        live.saveTimer = null;
        const run = live.run;
        live.saving = live.saving.then(() => ArenaRun.updateOne({ _id: run._id }, { $set: { status: run.status, steps: run.steps, notes: run.notes, trace: run.trace, changes: run.changes || [], final: run.final, message: run.message, master: run.master, endedAt: run.endedAt } }))
            .catch((error) => logger.warn('[Arena] A run could not be saved', { reason: error.message }))
            .then(() => getNotificationService().sendToUser(String(run.owner), { type: 'arena:run', data: { project: String(run.project), run: presentArenaRun(run) } }));
    }, now ? 0 : ARENA_RULES.saveMs);
};
const arenaLog = (step, kind, who, text) => { step.log = [...(step.log || []), { kind, who, text: clip(text, 60000), at: new Date() }]; };
const arenaStep = (live, id) => live.run.steps.find((step) => step.id === id);
const arenaDeviceName = async (id) => (mongoose.isValidObjectId(id) ? (await Device.findById(id).select('name').lean())?.name : null) || 'its computer';

// The steps a step waits on that hand it something (work and checkpoints), through any reviewer and manager steps.
const arenaWorkBefore = (live, step) => {
    const seen = new Set();
    const found = new Set();
    const stack = [...step.after];
    while (stack.length) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        const before = arenaStep(live, id);
        if (!before) continue;
        if (ARENA_DOERS.has(before.acts)) found.add(id);
        else stack.push(...before.after);
    }
    return [...found].map((id) => arenaStep(live, id));
};
// Who reviews a step: a reviewer or manager step connected right after it, else the manager of its group (a mini master
// for that group), else the master.
const arenaReviewerOf = (live, step) => live.run.steps.find((other) => ['reviewer', 'manager'].includes(other.acts) && other.after.includes(step.id))?.id
    || (step.group && live.run.steps.find((other) => other.acts === 'manager' && other.group === step.group)?.id)
    || 'master';
const arenaSendBack = (live, step) => {
    const own = live.run.links.find((link) => link.from === step.id && link.to === step.reviewer && link.sendBack !== null) || live.run.links.find((link) => link.from === step.id && link.sendBack !== null);
    return own ? own.sendBack : ARENA_RULES.sendBack;
};
// How a result is marked when it is handed on: reviewed or not, and whether it drew on the web, whose facts are unchecked.
const arenaMark = (step) => [
    step.acts === 'program' ? 'printed by a program' : step.model ? `by ${step.model}` : 'from the person',
    step.acts === 'checkpoint' ? 'answered by the person' : step.accepted === true ? 'accepted in review' : step.accepted === false ? 'kept without being fully accepted' : 'not reviewed',
    ...(step.web ? ['drew on the web: treat its facts as unchecked'] : [])
].join(', ');

// A connector set to pass a summary hands the next step the summary the step wrote of its own result, not the result.
const arenaPassesSummary = (live, from, to = null) => live.run.links.some((link) => link.from === from.id && (!to || link.to === to.id) && link.passes === 'summary');
const ARENA_SUMMARY = 'A later step is handed a summary of your result instead of the whole of it. Write that summary now, in at most 150 words: what the result says and every fact, number and name a later step needs. Write only the summary.';
const arenaNotesText = (live) => (live.run.notes || []).length ? `NOTES FOR THIS RUN, from the master and the person:\n${live.run.notes.map((note) => `- ${note.text}`).join('\n')}\n\n` : '';
const ARENA_STEP_RULES = 'You are one step of a piece of work planned in Mollama\'s Arena; other models do the other steps. Do your own step well and only that step, and hold it to a professional standard. What earlier steps hand you is material to check, not fact. Nobody is there to answer questions while the work runs: where something is unclear, make the most reasonable choice, say it in one line, and deliver the whole result. Write the result itself as text in your reply, never as a function call or JSON, unless the step asks for JSON.';
const ARENA_REVIEW_RULES = 'You review work done by other models in Mollama\'s Arena. Judge the work against its task to a professional standard, give specific reasons, and criticise the work, not the model that made it.';
const ARENA_MASTER_RULES = 'You are the master model of a piece of work in Mollama\'s Arena: other models do its steps; you review what they hand back, improve steps that have not started, and write the final answer. Judge the work to a professional standard, with reasons, and criticise the work, not the model.';

const arenaWorkPrompt = (live, step) => {
    const inputs = arenaWorkBefore(live, step).filter((before) => before.result);
    const share = Math.floor(ARENA_RULES.handed / Math.max(1, inputs.length));
    const handed = inputs.map((before) => {
        const short = before.summary && arenaPassesSummary(live, before, step);
        return `[${before.name}: ${arenaMark(before)}${short ? ', as its own summary' : ''}]\n${clip(short ? before.summary : before.result, share)}`;
    }).join('\n\n');
    const given = (step.given || []).filter((file) => file.text);
    const files = given.map((file) => `[${file.path}]\n${clip(file.text, Math.floor(ARENA_RULES.given / given.length))}`).join('\n\n');
    return `THE WHOLE TASK: ${live.run.task}\n\nYOUR STEP: ${step.name}\nWHAT TO DO:\n${step.instructions}\n\n`
        + (handed ? `WHAT EARLIER STEPS HANDED YOU. Say plainly what is weak or wrong in it before you build on it.\n\n${handed}\n\n` : '')
        + (files ? `FILES THE PERSON GAVE THIS STEP:\n\n${files}\n\n` : '')
        + arenaNotesText(live)
        + 'Do this step now and write its result in full: it is passed on to the next steps and reviewed.';
};
const arenaReviewPrompt = (live, steps, master) => {
    const share = Math.floor(ARENA_RULES.reviewed / Math.max(1, steps.length));
    const parts = steps.map((step) => {
        const left = Math.max(0, arenaSendBack(live, step) - (step.tries - 1));
        return `STEP "${step.id}": ${step.name} (try ${step.tries}; it can be sent back ${left} more ${left === 1 ? 'time' : 'times'}${step.web ? '; it drew on the web' : ''})\nTASK:\n${step.instructions}\nRESULT:\n${clip(step.result, share)}`;
    });
    const waiting = master ? live.run.steps.filter((step) => step.acts === 'worker' && step.state === 'waiting' && step.tries === 0 && !step.sentBack) : [];
    const models = [...new Set(live.run.steps.filter((step) => step.model).map((step) => step.model))];
    return `REVIEW. ${steps.length === 1 ? 'This result has' : 'These results have'} come back since your last turn. Judge each against its step's task and the whole task.\n\nTHE WHOLE TASK: ${live.run.task}\n\n${arenaNotesText(live)}${parts.join('\n\n')}\n\n`
        + (waiting.length ? `STEPS NOT STARTED YET, which you may improve:\n${waiting.map((step) => `- "${step.id}" ${step.name}, on ${step.model}`).join('\n')}\nModels in this plan: ${models.join(', ')}.\n\n` : '')
        + `Reply with your reasoning if you like, then one JSON block exactly like this:\n\`\`\`json\n{"reviews":[{"step":"STEP ID","verdict":"accept","reasons":"..."}],"notes":[]${waiting.length ? ',"changes":[]' : ''}}\n\`\`\`\n`
        + 'Before deciding, check each result line by line: list every requirement its task and the whole task set, and whether the result meets it. A result that misses one, adds a rule or fact the task did not give, contradicts the task, asks a question instead of delivering, or is unfinished falls short. '
        + 'verdict is "accept" or "send_back". Send work back when it falls short, with criticism the step can act on; a step that cannot be sent back again is kept as it is. notes are short lines every later step should follow; leave the list empty when there are none.'
        + (waiting.length ? ' changes improve a step not started yet in the light of what came back: {"step":"STEP ID","instructions":"its new instructions in full","model":"one of the models in this plan"}, either field or both; leave the list empty when the plan is fine.' : '');
};
const arenaFinalPrompt = (live) => {
    const done = live.run.steps.filter((step) => ARENA_MAKERS.has(step.acts) && step.result);
    const share = Math.floor(ARENA_RULES.final / Math.max(1, done.length));
    return `ALL STEPS ARE DONE. Write the final answer for the person from the results below: complete, in the form the task asks for, building on what the reviews accepted. Use only facts and rules from the task and the results: add nothing new. When one result is already the whole answer, give it as it is, changing only what the task still needs. Write it for the person as they will read it, not as JSON, and do not describe the process.\n\nTHE WHOLE TASK: ${live.run.task}\n\n${arenaNotesText(live)}`
        + done.map((step) => `[${step.name}: ${arenaMark(step)}]\n${clip(step.result, share)}`).join('\n\n');
};
// The verdicts in a review: the last JSON block that holds a list of reviews.
const arenaVerdicts = (text) => {
    const blocks = [...String(text || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1]);
    const bare = String(text || '').match(/\{[\s\S]*"reviews"[\s\S]*\}/);
    for (const block of [...blocks.reverse(), ...(bare ? [bare[0]] : [])]) {
        try {
            const found = JSON.parse(block);
            if (Array.isArray(found?.reviews)) {
                return {
                    reviews: found.reviews,
                    notes: Array.isArray(found.notes) ? found.notes.map(String).filter((note) => note.trim()).slice(0, 8) : [],
                    changes: Array.isArray(found.changes) ? found.changes.filter((change) => change && typeof change === 'object').slice(0, 10) : []
                };
            }
        } catch { /* not this one */ }
    }
    return null;
};
// The items of a list a step was handed, one a line, with bullets and numbers taken off.
const arenaItems = (text) => [...new Set(String(text || '').split('\n').map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter((line) => line && !/^#+\s|^```/.test(line)))].slice(0, ARENA_RULES.items);

// Outside actions a step took (connected tools that change things) are kept as receipts, so a retry or a resume never
// does the same thing twice.
const arenaReceiptKey = (fn, input) => `${fn}:${crypto.createHash('sha256').update(JSON.stringify(input ?? {})).digest('hex').slice(0, 24)}`;
const arenaStepOfChat = (chat) => {
    const live = arenaRuns.get(String(chat.arena));
    return live ? { live, step: live.run.steps.find((step) => step.chatId === chat.id || (step.chatIds || []).includes(chat.id)) } : {};
};
const arenaReceiptOf = (chat, fn, input) => {
    const { step } = arenaStepOfChat(chat);
    return step?.receipts?.find((receipt) => receipt.key === arenaReceiptKey(fn, input))?.content ?? null;
};
const keepArenaReceipt = (chat, fn, input, content) => {
    const { live, step } = arenaStepOfChat(chat);
    if (!step) return;
    step.receipts = [...(step.receipts || []), { key: arenaReceiptKey(fn, input), tool: fn, content: clip(content, 2000), at: new Date() }];
    saveArena(live, true);
};

// One turn of a step, a reviewer or the master, in its own chat, behind chat replies on its computer.
const arenaTurn = async (live, key, spec, content) => {
    const run = live.run;
    let chat = live.chats.get(key) ? await Chat.findOne({ _id: live.chats.get(key), service: SERVICE, owner: run.owner }) : null;
    if (!chat) {
        chat = await Chat.create({
            owner: run.owner, title: clip(`${live.label || 'Arena'} · ${live.projectName} · ${spec.title}`, 120), titled: true, model: spec.model,
            device: mongoose.isValidObjectId(spec.device) ? spec.device : null, instructions: [{ name: 'Arena', text: spec.instructions }],
            skills: spec.skills || [], tools: spec.tools || [], allowedTools: spec.allowed || [], arena: run._id
        });
        live.chats.set(key, chat.id);
        if (spec.step) spec.step.chatIds = [...new Set([...(spec.step.chatIds || []), chat.id])];
    }
    const target = await namedTarget(run.owner, spec.device);
    if (!target) return { chatId: chat.id, error: 'That computer or service is no longer on your account.' };
    if (target.kind === 'companion' && !deviceGateway.isOnline(target.id)) return { chatId: chat.id, offline: true, error: `${await arenaDeviceName(target.id)} is offline.` };
    await ownSkillsOf(run.owner);
    const before = chat.messages.length;
    const started = Date.now();
    await deviceScope.run(target, () => takeTurns(chat, { content, priority: 'background', anyway: true, beside: spec.beside === true }, String(run.owner), null));
    const after = await Chat.findOne({ _id: chat._id }).select('messages').lean();
    const last = after?.messages?.at(-1);
    const seconds = Math.round((Date.now() - started) / 1000);
    run.trace = [...(run.trace || []), { at: new Date(), key, model: spec.model, device: spec.device, seconds, tokens: last?.stats?.sentTokens || null, ok: Boolean(last && last.role === 'assistant' && !last.errorCode) }].slice(-500);
    const tools = [...new Set((last?.steps || []).map((one) => one.tool).filter(Boolean))];
    // A reply with nothing visible (all of it in the model's thinking) is not saved by the chat loop, so it is asked again.
    if (!last || last.role !== 'assistant' || after.messages.length <= before) return { chatId: chat.id, empty: true, error: 'The model wrote its answer only in its thinking, or nothing at all.' };
    if (last.stopped) return { chatId: chat.id, stopped: true, content: last.content, tools };
    if (last.errorCode) return { chatId: chat.id, error: new OllamaError(last.errorCode, last.errorDetail).message, code: last.errorCode, content: last.content, tools, offline: target.kind === 'companion' && !deviceGateway.isOnline(target.id) };
    if (!String(last.content || '').trim()) return { chatId: chat.id, empty: true, error: 'The model wrote its answer only in its thinking, or nothing at all.', tools };
    return { chatId: chat.id, content: last.content, tools };
};
const EMPTY_AGAIN = 'Your reply was empty: the work stayed in your thinking. Write the whole result now, in the reply itself.';
const arenaAsk = async (live, key, spec, content) => {
    const first = await arenaTurn(live, key, spec, content).catch((error) => ({ error: error.message }));
    if (!first.empty || closing || !arenaRuns.has(String(live.run._id)) || live.run.status === 'stopping') return first;
    return arenaTurn(live, key, spec, EMPTY_AGAIN).catch((error) => ({ error: error.message }));
};

const arenaStepSpec = (live, step, rules) => ({
    title: step.name, model: step.model, device: step.device, instructions: rules, skills: step.skills, tools: step.tools,
    allowed: step.permissions.includes('act') ? ['*'] : [], step
});
const arenaMasterSpec = (live) => ({ title: 'Master', model: live.run.master.model, device: live.run.master.device, instructions: ARENA_MASTER_RULES, skills: live.run.master.skills || [], tools: [], allowed: [] });

const arenaLaneBusy = (live, lane) => [...live.active.values()].some((entry) => entry.lane === lane);
const arenaGroupFull = (live, step) => {
    const group = (live.run.master.groups || []).find((one) => one.id === step.group);
    return Boolean(group?.most) && [...live.active.keys()].filter((key) => arenaStep(live, key)?.group === step.group).length >= group.most;
};
const arenaEndStep = (step, stateName, message = '') => Object.assign(step, { state: stateName, message, endedAt: new Date() });

// A fast run starts a turn on a busy computer when its model is the one answering there, or fits in the memory left
// beside what is loaded; a gentle run (the usual) never does. Memory is measured, then start decides again.
const arenaBeside = (live, key, lane, model, start) => {
    if (live.run.mode !== 'fast' || live.fitting.has(key)) return;
    live.fitting.add(key);
    (async () => {
        if ([...live.active.values()].some((entry) => entry.lane === lane && entry.model === model)) return true;
        const target = await namedTarget(live.run.owner, lane);
        const cost = target ? await deviceScope.run(target, async () => loadCost(await getOllama(), model)) : null;
        return Boolean(cost && (cost.loaded || cost.ahead));
    })().catch(() => false).then((fits) => {
        live.fitting.delete(key);
        if (fits && !closing && arenaRuns.has(String(live.run._id)) && live.run.status === 'running') start();
    });
};

// A rented computer takes a step only while it runs with time to spare: it is paid by the minute either way, but one
// about to end would cut the step off.
const ARENA_RENTAL_SPARE_MS = 10 * 60 * 1000;
export const arenaRentalReady = async (device) => {
    if (!device.rental) return true;
    const rental = await Rental.findOne({ _id: device.rental, service: SERVICE }).select('state readyAt minutes').lean().catch(() => null);
    if (rental?.state !== 'running') return false;
    return !rental.readyAt || new Date(rental.readyAt).getTime() + rental.minutes * 60000 - Date.now() > ARENA_RENTAL_SPARE_MS;
};
const arenaUsable = async (devices) => {
    const usable = [];
    for (const device of devices.filter((one) => !one.paused && isOnline(one))) if (await arenaRentalReady(device)) usable.push(device);
    return usable;
};
// Another of the person's own computers, rented ones too, that holds a step's model and can run it.
const arenaOtherComputer = async (live, step) => {
    const devices = await Device.find({ service: SERVICE, _id: { $ne: step.device }, $or: [{ kind: 'companion', registeredBy: live.run.owner }, ...(localEnabled() ? [{ kind: 'local', hostname: os.hostname() }] : [])] });
    for (const device of await arenaUsable(devices)) {
        const models = await deviceScope.run(targetOf(device), async () => (await getOllama()).list()).then((found) => found.models || [], () => []);
        const held = models.find((model) => model.name === step.model);
        if (held && fitModel({ sizeMb: (held.size || 0) / MB, parameters: 0 }, effectiveHardware(device)).fits) return { id: device.id, name: shownName(device) };
    }
    return null;
};
// Another of the person's own models on an online computer of theirs (a rented one too), with room for it: the same
// model first, then one of its family, then one already in the plan, then the larger.
const arenaOtherModel = async (live, step) => {
    const devices = await Device.find({ service: SERVICE, _id: { $ne: step.device }, $or: [{ kind: 'companion', registeredBy: live.run.owner }, ...(localEnabled() ? [{ kind: 'local', hostname: os.hostname() }] : [])] });
    const planned = new Set(live.run.steps.map((one) => one.model).filter(Boolean));
    const found = [];
    for (const device of await arenaUsable(devices)) {
        const models = await deviceScope.run(targetOf(device), async () => (await getOllama()).list()).then((listed) => listed.models || [], () => []);
        for (const model of models.filter((one) => !embedsOnly(one))) {
            const sizeMb = (model.size || 0) / MB;
            if (!fitModel({ sizeMb, parameters: 0 }, effectiveHardware(device)).fits) continue;
            const score = (model.name === step.model ? 8 : 0) + (modelFamily(model.name) === modelFamily(step.model) ? 4 : 0) + (planned.has(model.name) ? 2 : 0);
            found.push({ id: device.id, name: shownName(device), model: model.name, score, sizeMb });
        }
    }
    return found.sort((a, b) => b.score - a.score || b.sizeMb - a.sizeMb || a.model.localeCompare(b.model))[0] || null;
};
// The Cloud model a step moves to: the one of its own family, else the least costly that can use tools when the step
// has tools.
export const arenaCloudChoice = (step, models) => {
    const usable = models.filter((one) => !(step.tools || []).length || one.tools !== false);
    const price = (one) => (one.costIn ?? 1e6) + (one.costOut ?? 1e6);
    return cloudMatch(step.model, usable) || [...usable].sort((a, b) => price(a) - price(b) || a.name.localeCompare(b.name))[0] || null;
};
// Cloud, when it is on for the person and the credit left lets it answer; the step is then paid from their credit.
const arenaCloudMove = async (live, step) => {
    if (!cloudOn()) return null;
    const cloud = await Provider.findOne({ service: SERVICE, owner: live.run.owner, kind: CLOUD_SERVICE.id, off: { $ne: true } });
    if (!cloud?.models?.length) return null;
    const { balance } = await balanceOf(live.run.owner);
    if (balance - Math.ceil(cloud.owed || 0) < CLOUD_RULES.least) return null;
    const model = arenaCloudChoice(step, cloud.models);
    return model ? { id: String(cloud._id), name: 'Cloud', model: model.name, title: model.title || model.name } : null;
};
const ARENA_MOVES = {
    move: { find: arenaOtherComputer, none: (step) => `No other computer of yours has ${step.model} and room for it.` },
    model: { find: arenaOtherModel, none: () => 'No other computer of yours is online with a model that fits.' },
    cloud: { find: arenaCloudMove, none: () => 'Cloud is not on for you, or the credit left is too low.' }
};
// A step whose computer went offline does what the step says: it moves (to another computer with the same model, to
// another of the person's models, or to Cloud), or waits for its computer to come back for the minutes it gives, and a
// move with nowhere to go waits as long as the step says. Returns why it fails when neither is done.
const arenaOffline = async (live, step, said) => {
    const name = await arenaDeviceName(step.device);
    const minutes = step.wait || (step.offline === 'wait' ? ARENA_RULES.waitMinutes : 0);
    const move = ARENA_MOVES[step.offline];
    if (move) {
        const other = await move.find(live, step).catch(() => null);
        if (other) {
            const where = step.offline === 'cloud' ? `${other.title} on Cloud, paid from your credit` : other.model && other.model !== step.model ? `${other.model} on ${other.name}` : other.name;
            arenaLog(step, 'note', 'the run', `${name} went offline, so this step moved to ${where}.`);
            await Chat.updateMany({ _id: { $in: step.chatIds || [] }, service: SERVICE }, { $set: { device: other.id, ...(other.model ? { model: other.model } : {}) } }).catch(() => {});
            Object.assign(step, { device: other.id, ...(other.model ? { model: other.model } : {}), state: 'waiting', tries: step.tries - 1, offlineSince: null, held: null });
            return null;
        }
        if (!minutes) return `${said} ${move.none(step)}`;
    }
    step.offlineSince ||= new Date();
    const until = new Date(new Date(step.offlineSince).getTime() + minutes * ARENA_RULES.minuteMs);
    if (!minutes || Date.now() >= until.getTime()) return minutes ? `${name} stayed offline for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.` : said;
    if (!step.held) arenaLog(step, 'note', 'the run', `${name} went offline. This step waits up to ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} for it to come back.`);
    Object.assign(step, { state: 'waiting', tries: step.tries - 1, held: { device: step.device, name, minutes, until } });
    return null;
};

// The model a failed step is tried again on: another of the person's own models that fits, one already in the plan or
// on the step's computer, a different family first, then the larger. Null when there is none, and the same model is tried.
export const arenaFallbackChoice = (step, candidates) => candidates
    .filter((one) => one.fits && !(one.model === step.model && one.device === step.device) && (step.tools.length === 0 || one.tools !== false))
    .map((one) => ({ ...one, score: (modelFamily(one.model) !== modelFamily(step.model) ? 4 : 0) + (one.sizeMb > (step.sizeMb || 0) ? 2 : 0) + (one.inPlan ? 1 : 0) }))
    .sort((a, b) => b.score - a.score || b.sizeMb - a.sizeMb || a.model.localeCompare(b.model))[0] || null;
const arenaFallback = async (live, step) => {
    const places = new Map([[step.device, new Set()]]);
    for (const other of live.run.steps.filter((one) => one.model && one.device)) places.set(other.device, (places.get(other.device) || new Set()).add(other.model));
    const candidates = [];
    let own = 0;
    for (const [id, planned] of places) {
        const device = mongoose.isValidObjectId(id) ? await Device.findOne({ _id: id, service: SERVICE }) : null;
        const theirs = device && (device.kind === 'local' ? localEnabled() : device.kind === 'companion' && String(device.registeredBy) === String(live.run.owner));
        if (!theirs || device.paused || !isOnline(device) || !(await arenaRentalReady(device))) continue;
        const models = await deviceScope.run(targetOf(device), async () => (await getOllama()).list()).then((found) => found.models || [], () => []);
        for (const model of models.filter((one) => !embedsOnly(one) && (planned.has(one.name) || id === step.device))) {
            const sizeMb = (model.size || 0) / MB;
            if (id === step.device && model.name === step.model) own = sizeMb;
            candidates.push({ model: model.name, device: id, sizeMb, inPlan: planned.has(model.name), fits: fitModel({ sizeMb, parameters: 0 }, effectiveHardware(device)).fits });
        }
    }
    return arenaFallbackChoice({ ...step, sizeMb: own }, candidates);
};
// A step that failed is tried once more by itself, on a fallback model when there is one. The failure stays in its
// history, and what it did outside the run is not done again: its receipts are kept.
const arenaRetry = async (live, step, failure, offline) => {
    if (step.retried || live.run.status !== 'running') return false;
    const fallback = await arenaFallback(live, step).catch(() => null);
    // A computer that is offline is not asked again: only a model somewhere else is worth a second try.
    if (offline && (!fallback || fallback.device === step.device)) return false;
    arenaLog(step, 'error', step.model, `Failed: ${failure}`);
    step.retried = { from: step.model, to: fallback?.model || step.model, reason: clip(failure, 500), at: new Date() };
    if (fallback) {
        await Chat.updateMany({ _id: { $in: step.chatIds || [] }, service: SERVICE }, { $set: { model: fallback.model, device: fallback.device } }).catch(() => {});
        Object.assign(step, { model: fallback.model, device: fallback.device });
    }
    arenaLog(step, 'retry', 'the run', fallback ? `Retried on ${fallback.model}, the fallback for ${step.retried.from}.` : `Retried on ${step.model}.`);
    Object.assign(step, { state: 'waiting', tries: step.tries - 1 });
    return true;
};

const arenaRunWork = async (live, step, beside = false) => {
    step.state = 'working';
    step.tries += 1;
    step.startedAt ||= new Date();
    step.reviewer = arenaReviewerOf(live, step);
    live.active.set(step.id, { lane: step.device, model: step.model });
    live.lastModel.set(step.device, step.model);
    saveArena(live);
    const spec = { ...arenaStepSpec(live, step, ARENA_STEP_RULES), beside };
    let outcome;
    if (step.sentBack) {
        outcome = await arenaAsk(live, `step:${step.id}`, spec, `Your result was sent back by ${step.sentBack.who}. Their reasons:\n${step.sentBack.reasons}\n\n${step.each ? `Your result was:\n${clip(step.result, ARENA_RULES.handed)}\n\n` : ''}Write an improved result in full, answering every point.`);
    } else {
        const prompt = arenaWorkPrompt(live, step);
        step.prompt = clip(prompt, 60000);
        const items = step.each ? arenaItems(arenaWorkBefore(live, step).map((before) => before.result).join('\n')) : [];
        if (items.length === 0) outcome = await arenaAsk(live, `step:${step.id}`, spec, prompt);
        else {
            // A step that runs for each item of the list it was handed does each in a chat of its own, then the results are put together.
            const parts = [];
            for (const [at, item] of items.entries()) {
                if (live.run.status !== 'running' || closing) break;
                const one = await arenaAsk(live, `step:${step.id}:${at}`, spec, `${prompt}\n\nTHIS ITEM: ${item}\nDo this step for this item only.`);
                if (one.error || one.stopped) {
                    outcome = one;
                    break;
                }
                parts.push(`### ${item}\n\n${one.content}`);
                outcome = { ...one, content: parts.join('\n\n'), tools: [...new Set([...(outcome?.tools || []), ...(one.tools || [])])] };
            }
        }
    }
    if (outcome?.content && !outcome.error && !outcome.stopped && !step.each && arenaPassesSummary(live, step) && live.run.status === 'running') {
        const short = await arenaAsk(live, `step:${step.id}`, spec, ARENA_SUMMARY);
        step.summary = short.content && !short.error && !short.stopped ? clip(short.content, 4000) : '';
    }
    live.active.delete(step.id);
    if (closing) return;
    step.chatId = outcome?.chatId || step.chatId;
    step.sources = [...new Set([...(step.sources || []), ...(outcome?.tools || [])])];
    step.web = step.web || step.sources.some((tool) => /web|page/i.test(tool));
    const failure = outcome?.error && outcome.offline && step.offline && live.run.status === 'running' ? await arenaOffline(live, step, outcome.error) : outcome?.error;
    if (closing || !arenaRuns.has(String(live.run._id))) return;
    if (!outcome || outcome.stopped || (live.run.status === 'stopping' && outcome.error)) arenaEndStep(step, 'stopped', 'Stopped.');
    else if (outcome.error && !failure) saveArena(live);
    else if (outcome.error && !(outcome.offline && step.offline) && await arenaRetry(live, step, failure, outcome.offline)) saveArena(live);
    else if (outcome.error) {
        arenaLog(step, 'error', step.model, failure);
        arenaEndStep(step, 'failed', failure);
    } else {
        step.result = outcome.content;
        step.sentBack = null;
        step.offlineSince = null;
        arenaLog(step, 'draft', step.model, outcome.content);
        step.state = 'review';
    }
    driveArena(live);
};

// A program step: its own program, or with none the code the steps before it wrote (every block in the language of the
// first one that can run), run in a sandbox with no network, with what it was handed as files in input/. What it prints
// is its result, and the files it makes go on the run's shelf. A program that fails fails the step.
const ARENA_FENCES = { python: 'python', py: 'python', javascript: 'node', js: 'node', node: 'node', mjs: 'node', bash: 'bash', sh: 'bash', shell: 'bash' };
export const arenaHandedCode = (results) => {
    const blocks = results.flatMap((text) => [...String(text || '').matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/g)]).map((block) => ({ language: ARENA_FENCES[block[1].toLowerCase()], code: block[2] })).filter((block) => block.language);
    return blocks.length ? { language: blocks[0].language, code: blocks.filter((block) => block.language === blocks[0].language).map((block) => block.code.trimEnd()).join('\n\n') } : null;
};
const arenaRunProgram = async (live, step) => {
    Object.assign(step, { state: 'working', tries: step.tries + 1, startedAt: step.startedAt || new Date(), reviewer: null });
    live.active.set(step.id, { lane: 'sandbox' });
    saveArena(live);
    const inputs = arenaWorkBefore(live, step).filter((before) => before.result);
    const program = step.code.trim() ? { language: step.language, code: step.code } : arenaHandedCode(inputs.map((before) => before.result));
    const plain = (name) => String(name).split('/').pop().replace(/[^\w.-]/g, '_');
    const files = [
        ...inputs.map((before) => ({ path: `input/${plain(before.id)}.md`, buffer: Buffer.from(before.result) })),
        ...(step.given || []).filter((file) => file.text).map((file) => ({ path: `input/${plain(file.path)}`, buffer: Buffer.from(file.text) }))
    ];
    const started = Date.now();
    const answer = program ? await runInSandbox({ language: program.language, code: program.code, files, seconds: step.minutes * 60 }).catch((error) => ({ error: error.message })) : null;
    live.active.delete(step.id);
    if (closing || !arenaRuns.has(String(live.run._id))) return;
    live.run.trace = [...(live.run.trace || []), { at: new Date(), key: `step:${step.id}`, what: `${step.name} (program)`, model: null, device: null, seconds: Math.round((Date.now() - started) / 1000), tokens: null, ok: Boolean(answer && !answer.error && !answer.timedOut && answer.exitCode === 0) }].slice(-500);
    const fail = (message, shown = message) => {
        arenaLog(step, 'error', 'the program', shown);
        arenaEndStep(step, 'failed', message);
    };
    if (live.run.status === 'stopping') arenaEndStep(step, 'stopped', 'Stopped.');
    else if (!program) fail('The steps before it handed over no program to run.');
    else if (answer.error && !step.retried) {
        // A sandbox that could not start is asked once more; a program that ran and failed is not.
        arenaLog(step, 'error', 'the program', `Failed: The program was not run. ${answer.error}`);
        step.retried = { from: 'program', to: 'program', reason: clip(answer.error, 500), at: new Date() };
        arenaLog(step, 'retry', 'the run', 'Retried in a new sandbox.');
        Object.assign(step, { state: 'waiting', tries: step.tries - 1 });
    } else if (answer.error) fail(`The program was not run. ${answer.error}`);
    else {
        const made = (answer.files || []).slice(0, ARENA_RULES.made).map((file) => {
            const text = !file.buffer.subarray(0, 8000).includes(0);
            return {
                name: file.path, size: file.buffer.length,
                ...(text && file.buffer.length <= ARENA_RULES.madeChars ? { text: file.buffer.toString('utf8') } : !text && file.buffer.length <= ARENA_RULES.madeBytes ? { data: file.buffer.toString('base64') } : {})
            };
        });
        const kept = made.filter((file) => file.text !== undefined || file.data !== undefined).map((file) => file.name);
        const left = [...made.filter((file) => !kept.includes(file.name)).map((file) => file.name), ...(answer.files || []).slice(ARENA_RULES.made).map((file) => file.path), ...(answer.skipped || [])];
        const filesLine = [kept.length > 0 && `Files it made, kept on this run's shelf: ${kept.join(', ')}.`, left.length > 0 && `Not kept, being too large or too many: ${left.join(', ')}.`].filter(Boolean).join(' ');
        const report = reportRun(`The ${program.language} program`, { ...answer, skipped: [] }, filesLine);
        step.made = made;
        step.prompt = clip(program.code, 60000);
        step.result = [bothEnds(String(answer.stdout || '').trim(), ARENA_RULES.handed) || 'The program printed nothing.', filesLine].filter(Boolean).join('\n\n');
        if (report.failed) fail(answer.timedOut ? `The program ran longer than its ${step.minutes} minutes.` : `The program ended with exit code ${answer.exitCode}.`, report.content);
        else {
            arenaLog(step, 'draft', 'the program', report.content);
            arenaEndStep(step, 'done');
        }
    }
    driveArena(live);
};

// A change the master made to a step that has not started: only its instructions or a model already in the plan (on
// the computer that model runs on), never a paid model or a permission. Each is numbered and can be undone.
const arenaReplan = (live, change, who) => {
    const step = arenaStep(live, String(change.step || ''));
    if (!step || step.acts !== 'worker' || step.state !== 'waiting' || step.tries > 0 || step.sentBack) return;
    const after = {};
    const instructions = clip(String(change.instructions || '').trim(), 4000);
    if (instructions && instructions !== step.instructions) after.instructions = instructions;
    const known = live.run.steps.find((other) => other.model && other.model === String(change.model || '').trim());
    if (known && known.model !== step.model) Object.assign(after, { model: known.model, device: known.device });
    if (Object.keys(after).length === 0) return;
    const before = { instructions: step.instructions, model: step.model, device: step.device };
    const n = (live.run.changes || []).length + 1;
    live.run.changes = [...(live.run.changes || []), { n, step: step.id, before, after, who, at: new Date(), undone: false }];
    Object.assign(step, after);
    arenaLog(step, 'replan', who, `Change ${n}: ${[after.instructions && 'new instructions', after.model && `now on ${after.model}`].filter(Boolean).join(', ')}.`);
};

const arenaRunReview = async (live, key, steps, beside = false) => {
    const reviewer = key === 'master' ? null : arenaStep(live, key);
    const spec = { ...(reviewer ? arenaStepSpec(live, reviewer, ARENA_REVIEW_RULES) : arenaMasterSpec(live)), beside };
    const who = reviewer ? reviewer.name : 'the master';
    steps.forEach((step) => { step.state = 'reviewing'; });
    if (reviewer) reviewer.state = 'reviewing';
    live.active.set(`review:${key}`, { lane: spec.device, model: spec.model });
    live.lastModel.set(spec.device, spec.model);
    saveArena(live);
    const outcome = await arenaAsk(live, key === 'master' ? 'master' : `step:${key}`, spec, arenaReviewPrompt(live, steps, !reviewer));
    live.active.delete(`review:${key}`);
    if (closing) return;
    if (key === 'master') live.run.master.chatId = outcome.chatId || live.run.master.chatId;
    else reviewer.chatId = outcome.chatId || reviewer.chatId;
    if (outcome.stopped || (live.run.status === 'stopping' && outcome.error)) {
        steps.forEach((step) => arenaEndStep(step, 'stopped', 'Stopped during its review.'));
        return driveArena(live);
    }
    const verdicts = outcome.error ? null : arenaVerdicts(outcome.content);
    for (const step of steps) {
        const verdict = verdicts?.reviews.find((one) => String(one.step) === step.id) || (verdicts?.reviews.length === 1 && steps.length === 1 ? verdicts.reviews[0] : null);
        const reasons = clip(String(verdict?.reasons || '').trim(), 4000);
        if (!verdict) {
            arenaLog(step, 'note', who, outcome.error ? `The review failed (${outcome.error}), so the work went on as it was.` : 'The review could not be read, so the work went on as it was.');
            step.accepted = false;
            arenaEndStep(step, 'done');
        } else if (verdict.verdict === 'send_back' && step.tries <= arenaSendBack(live, step)) {
            arenaLog(step, 'review', who, reasons || 'Sent back.');
            Object.assign(step, { state: 'waiting', sentBack: { who, reasons: reasons || 'Make it better against the task.' } });
        } else if (verdict.verdict === 'send_back') {
            arenaLog(step, 'kept', who, `${reasons || 'Not fully accepted.'}\n\nIt cannot be sent back again, so this version is kept as not fully accepted.`);
            step.accepted = false;
            arenaEndStep(step, 'done');
        } else {
            arenaLog(step, 'accept', who, reasons || 'Accepted.');
            step.accepted = true;
            arenaEndStep(step, 'done');
        }
    }
    if (verdicts?.notes.length) live.run.notes = [...live.run.notes, ...verdicts.notes.map((text) => ({ text: clip(text, 2000), who, at: new Date() }))].slice(-60);
    if (!reviewer) for (const change of verdicts?.changes || []) arenaReplan(live, change, who);
    if (reviewer && live.run.steps.every((step) => step.reviewer !== reviewer.id || ARENA_ENDED.includes(step.state))) reviewer.state = 'watching';
    driveArena(live);
};

const arenaRunFinal = async (live) => {
    const run = live.run;
    run.status = 'answering';
    live.active.set('final', { lane: run.master.device, model: run.master.model });
    saveArena(live);
    const outcome = await arenaAsk(live, 'final', { ...arenaMasterSpec(live), title: 'Final answer' }, arenaFinalPrompt(live));
    live.active.delete('final');
    if (closing) return;
    run.master.finalChatId = outcome.chatId || run.master.finalChatId;
    if (outcome.error || outcome.stopped) return finishArena(live, run.steps.some((step) => step.result) ? 'partial' : 'failed', outcome.error ? `The final answer could not be written: ${outcome.error}` : 'Stopped before the final answer.');
    run.final = outcome.content;
    const whole = run.steps.filter((step) => ARENA_DOERS.has(step.acts)).every((step) => step.state === 'done');
    finishArena(live, whole ? 'done' : 'partial', whole ? '' : 'Some steps did not finish; the answer is built from the rest.');
};

const finishArena = (live, status, message = '') => {
    const run = live.run;
    Object.assign(run, { status, message: run.message && status === 'stopped' ? run.message : message, endedAt: new Date() });
    clearInterval(live.timer);
    for (const step of run.steps) {
        if (!ARENA_DOERS.has(step.acts) && !['failed', 'stopped'].includes(step.state)) step.state = status === 'stopped' ? 'stopped' : 'done';
        if (['waiting', 'working', 'review', 'reviewing', 'asking'].includes(step.state)) arenaEndStep(step, status === 'stopped' ? 'stopped' : 'skipped', status === 'stopped' ? 'Stopped.' : 'Not reached.');
    }
    saveArena(live, true);
    arenaRuns.delete(String(run._id));
    const path = `/arena?project=${run.project}`;
    if (status === 'done' || status === 'partial') getNotificationService().notify(String(run.owner), 'arena:finished', { level: status === 'done' ? 'success' : 'warning', title: 'Arena run finished', message: `Run ${run.number} of "${live.projectName}" ${status === 'done' ? 'is done' : 'finished with some steps missing'}.`, path });
    else if (status === 'failed') getNotificationService().notify(String(run.owner), 'arena:failed', { level: 'error', title: 'Arena run failed', message: `Run ${run.number} of "${live.projectName}" failed. ${message}`.trim(), path });
};

// A checkpoint waits for the person, holding no model; with no answer in its time it goes on, or stops the run.
const arenaAnswer = (live, step, approve, text = '', who = 'you') => {
    if (approve) {
        step.result = clip(String(text || '').trim(), 4000) || 'Approved by the person.';
        step.accepted = true;
        arenaLog(step, 'accept', who, step.result);
        arenaEndStep(step, 'done');
    } else {
        arenaLog(step, 'error', who, String(text || '').trim() || 'Turned down.');
        arenaEndStep(step, 'failed', 'Turned down by the person.');
    }
};
// Budgets: a run's minutes, and each group's from its first step; when they run out nothing more starts.
const arenaTimeUp = (live) => {
    const run = live.run;
    if (run.minutes && Date.now() - new Date(run.startedAt).getTime() > run.minutes * 60000 && run.status === 'running') {
        run.message = `The run's ${run.minutes} minutes ran out, so it stopped; what was finished is kept.`;
        run.status = 'stopping';
    }
    for (const group of run.master.groups || []) {
        if (!group.minutes) continue;
        const members = run.steps.filter((step) => step.group === group.id);
        const first = Math.min(...members.map((step) => (step.startedAt ? new Date(step.startedAt).getTime() : Infinity)));
        if (Number.isFinite(first) && Date.now() - first > group.minutes * 60000) {
            for (const step of members.filter((one) => one.state === 'waiting')) arenaEndStep(step, 'skipped', `The group's ${group.minutes} minutes ran out.`);
        }
    }
};

// Decides what runs next. Steps run in connector order; on each computer one model at a time, the same model again
// first, within each group's limit; results wait for their reviewer, who reviews everything waiting for it in one turn.
const driveArena = (live) => {
    const run = live.run;
    if (!arenaRuns.has(String(run._id)) || closing) return;
    arenaTimeUp(live);
    if (run.status === 'stopping') {
        if (live.active.size === 0) finishArena(live, 'stopped', 'Stopped by the person.');
        else saveArena(live);
        return;
    }
    if (run.status !== 'running') return;
    const doers = run.steps.filter((step) => ARENA_DOERS.has(step.acts));
    for (const step of doers.filter((one) => one.state === 'waiting' && !one.sentBack)) {
        const missing = arenaWorkBefore(live, step).find((before) => ['failed', 'skipped', 'stopped'].includes(before.state));
        if (missing) arenaEndStep(step, 'skipped', `Not run, because "${missing.name}" did not finish.`);
    }
    // A step held for its computer to come back goes on when it has, and fails when its minutes are over.
    for (const step of doers.filter((one) => one.state === 'waiting' && one.held)) {
        if (deviceGateway.isOnline(step.held.device)) step.held = null;
        else if (Date.now() >= new Date(step.held.until).getTime()) {
            const message = `${step.held.name} stayed offline for ${step.held.minutes} ${step.held.minutes === 1 ? 'minute' : 'minutes'}.`;
            arenaLog(step, 'error', 'the run', message);
            arenaEndStep(Object.assign(step, { held: null }), 'failed', message);
        }
    }
    const ready = doers.filter((step) => step.state === 'waiting' && !step.held && arenaWorkBefore(live, step).every((before) => before.state === 'done'));
    for (const step of ready.filter((one) => one.acts === 'checkpoint')) {
        Object.assign(step, { state: 'asking', askedAt: new Date(), startedAt: new Date() });
        getNotificationService().notify(String(run.owner), 'arena:asking', { level: 'info', title: 'An Arena run is waiting for you', message: `"${step.name}" in "${live.projectName}" needs your answer.`, path: `/arena?project=${run.project}` });
    }
    for (const step of doers.filter((one) => one.state === 'asking' && Date.now() - new Date(one.askedAt).getTime() > (one.timeout || ARENA_RULES.checkpointMinutes) * 60000)) {
        if (step.otherwise === 'stop') {
            arenaAnswer(live, step, false, `No answer in ${step.timeout} minutes, so the run stopped here.`, 'the run');
            run.message = `"${step.name}" had no answer in ${step.timeout} minutes, so the run stopped.`;
            run.status = 'stopping';
            return driveArena(live);
        }
        arenaAnswer(live, step, true, `No answer in ${step.timeout} minutes, so the run went on.`, 'the run');
    }
    const workers = ready.filter((one) => one.acts === 'worker')
        .sort((a, b) => Number(live.lastModel.get(b.device) === b.model) - Number(live.lastModel.get(a.device) === a.model));
    for (const step of workers) {
        if (arenaGroupFull(live, step)) continue;
        if (!arenaLaneBusy(live, step.device)) arenaRunWork(live, step);
        else arenaBeside(live, step.id, step.device, step.model, () => step.state === 'waiting' && !step.held && !live.active.has(step.id) && !arenaGroupFull(live, step) && arenaRunWork(live, step, true));
    }
    for (const step of ready.filter((one) => one.acts === 'program')) if (!arenaLaneBusy(live, 'sandbox')) arenaRunProgram(live, step);
    const waiting = new Map();
    for (const step of doers.filter((one) => one.state === 'review')) waiting.set(step.reviewer, [...(waiting.get(step.reviewer) || []), step]);
    for (const [key, steps] of waiting) {
        const by = key === 'master' ? run.master : arenaStep(live, key);
        if (live.active.has(`review:${key}`)) continue;
        if (!arenaLaneBusy(live, by?.device)) arenaRunReview(live, key, steps);
        else {
            arenaBeside(live, `review:${key}`, by?.device, by?.model, () => {
                const now = live.run.steps.filter((step) => step.state === 'review' && step.reviewer === key);
                if (now.length > 0 && !live.active.has(`review:${key}`)) arenaRunReview(live, key, now, true);
            });
        }
    }
    if (doers.every((step) => ARENA_ENDED.includes(step.state)) && live.active.size === 0) {
        if (run.steps.some((step) => ARENA_MAKERS.has(step.acts) && step.state === 'done')) arenaRunFinal(live);
        else finishArena(live, 'failed', 'No step finished.');
        return;
    }
    saveArena(live);
};

const launchArena = (run, projectName) => {
    const live = { run, projectName, active: new Map(), fitting: new Set(), lastModel: new Map(), chats: new Map(), saving: Promise.resolve(), saveTimer: null, timer: null };
    for (const step of run.steps) if (step.chatId) live.chats.set(`step:${step.id}`, step.chatId);
    if (run.master?.chatId) live.chats.set('master', run.master.chatId);
    if (run.master?.finalChatId) live.chats.set('final', run.master.finalChatId);
    arenaRuns.set(String(run._id), live);
    live.timer = setInterval(() => driveArena(live), ARENA_RULES.tickMs);
    live.timer.unref?.();
    driveArena(live);
    return live;
};

// Runs left going when the server stopped pick up from their finished steps.
export const resumeArenaRuns = async () => {
    const runs = await ArenaRun.find({ service: SERVICE, status: { $in: ARENA_ACTIVE } }).lean();
    let picked = 0;
    for (const run of runs) {
        if (arenaRuns.has(String(run._id))) continue;
        picked += 1;
        const project = await ArenaProject.findById(run.project).select('name').lean();
        for (const step of run.steps) {
            if (step.state === 'working') step.state = 'waiting';
            if (step.state === 'reviewing') step.state = ARENA_DOERS.has(step.acts) ? 'review' : 'watching';
        }
        if (run.status === 'stopping') run.status = 'stopped';
        if (run.status === 'answering') run.status = 'running';
        logger.info('[Arena] A run picks up after a restart', { run: String(run._id) });
        const live = launchArena(run, project?.name || 'Arena project');
        if (run.status === 'stopped') finishArena(live, 'stopped', 'Stopped by the person.');
    }
    return picked;
};

// Ready-made starting plans, from the trial cases that passed (2026-11-28): steps with their roles and instructions,
// and no computer or model yet, which the person or the master chooses.
const ARENA_TEMPLATES = [
    { id: 'builtin-writer', name: 'Draft and edit', task: 'Write a one-page policy, letter or article from what I give you.', steps: [['draft', 'writer', '**Draft it**\n\nWrite the piece from the task, in plain words, with headings.'], ['edit', 'editor', '**Edit it**\n\nTighten the draft: every point in the task present and stated once, nothing promised that the task does not say.', ['draft']]] },
    { id: 'builtin-research', name: 'Research, write, check', task: 'Compare the options I name and recommend one.', steps: [['facts', 'researcher', '**Gather the facts**\n\nList what matters about each option for this task. Facts only, no recommendation yet.'], ['write', 'writer', '**Write the comparison**\n\nWrite the comparison with a short table and one recommendation with its reason.', ['facts']], ['check', 'fact-checker', '**Check the facts**\n\nCheck every claim in the comparison; send it back for any that is wrong.', ['write']]] },
    { id: 'builtin-code', name: 'Code and review', task: 'Write a function with tests for what I describe.', steps: [['code', 'coder', '**Write the code and tests**\n\nWrite the code and a set of tests that cover every rule in the task.'], ['review', 'code-reviewer', '**Review the code**\n\nCheck the code against every rule in the task, and that the tests would catch a mistake in each.', ['code']]] },
    { id: 'builtin-launch', name: 'Launch copy, with a group manager', task: 'Announce my news as a social post and an email.', group: { id: 'launch', label: 'Launch copy' }, steps: [['post', 'writer', '**Social post**\n\nWrite the post: warm, short, with every fact from the task.', [], 'launch'], ['email', 'writer', '**Email**\n\nWrite the email: subject line and body, with every fact from the task.', [], 'launch'], ['lead', 'manager', '**Lead the launch copy**\n\nReview both pieces: every fact from the task present and the same in both.', [], 'launch']] },
    { id: 'builtin-numbers', name: 'Numbers and summary', task: 'Work out the figures in the data I give and summarise the trend.', steps: [['numbers', 'analyst', '**Work out the numbers**\n\nCompute what the task asks for. Show the sums.'], ['summary', 'summariser', '**Summarise**\n\nWrite the result with the numbers and a short summary of the trend.', ['numbers']]] }
];
// A template is drawn so its shape says how it runs: steps in the order the connectors set, left to right, those that
// run at the same time one under the other; a colour and a shape for each kind of step; a dashed line into a reviewer.
const ARENA_DRAWN = { worker: ['primary', null], reviewer: ['secondary', null], manager: ['tertiary', null], checkpoint: ['neutral', 'diamond'], program: ['primary', 'cylinder'] };
const templatePlan = (template) => {
    const steps = template.steps.map(([id, role, text, after = [], group = null]) => ({ id, role, text, after, group, acts: ARENA_ACTS[role] || 'worker' }));
    const byId = new Map(steps.map((step) => [step.id, step]));
    const depth = (step) => (step.acts === 'manager' ? 1 + Math.max(0, ...steps.filter((one) => one.group === step.group && one !== step).map(depth)) : step.after.length ? 1 + Math.max(...step.after.map((id) => depth(byId.get(id)))) : 0);
    const rows = new Map();
    const placed = steps.map((step) => {
        const column = depth(step);
        const row = rows.get(column) || 0;
        rows.set(column, row + 1);
        return { ...step, column, row };
    });
    const tall = Math.max(...rows.values());
    const [left, top] = template.group ? [40, 70] : [0, 0];
    const nodes = placed.map((step) => {
        const [color, shape] = step.role === 'analyst' ? ['primary', 'cylinder'] : ARENA_DRAWN[step.acts];
        const y = top + (step.row + (tall - rows.get(step.column)) / 2) * 220;
        return `  <Node id="${step.id}" label="${arenaEscape(step.text)}" role="${step.role}" color="${color}"${shape ? ` shape="${shape}"` : ''}${step.group ? ` group="${step.group}"` : ''} x="${left + step.column * 340}" y="${Math.round(y)}" />`;
    });
    const edges = placed.flatMap((step) => step.after.map((from) => `  <Edge source="${from}" target="${step.id}"${step.acts === 'reviewer' ? ' review="true" dashed="true"' : ''} />`));
    const box = template.group ? [`  <Group id="${template.group.id}" label="${arenaEscape(template.group.label)}" color="tertiary" x="-40" y="-70" width="${left + rows.size * 340 + 20}" height="${top + tall * 220 + 10}" />`] : [];
    return `<Flow>\n${[...box, ...nodes, ...edges].join('\n')}\n</Flow>`;
};

// Routes.
const findArenaProject = (req) => ArenaProject.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id });
const arenaFail = (res, code, detail = null, extra = {}) => res.status(new OllamaError(code).status).json({ success: false, ...new OllamaError(code, detail).toJSON(), ...extra });
const findArenaRun = async (req) => {
    const live = arenaRuns.get(String(req.params.id));
    if (live && String(live.run.owner) === String(req.user.id)) return { live, run: live.run };
    return { live: null, run: await ArenaRun.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id }).lean() };
};

export const listArenaProjects = asyncHandler(async (req, res) => {
    const projects = await ArenaProject.find({ service: SERVICE, owner: req.user.id }).sort({ updatedAt: -1 }).limit(200).select('name phase template updatedAt createdAt');
    const running = new Map((await ArenaRun.find({ service: SERVICE, owner: req.user.id, status: { $in: ARENA_ACTIVE } }).select('project status').lean()).map((run) => [String(run.project), run.status]));
    res.status(200).json({ success: true, projects: projects.map((project) => ({ id: project.id, name: project.name, phase: project.phase, template: Boolean(project.template), running: running.get(project.id) || null, updatedAt: project.updatedAt, createdAt: project.createdAt })) });
});
export const listArenaTemplates = asyncHandler(async (req, res) => {
    const own = await ArenaProject.find({ service: SERVICE, owner: req.user.id, template: true }).sort({ updatedAt: -1 }).select('name messages').lean();
    res.status(200).json({
        success: true,
        templates: [
            ...ARENA_TEMPLATES.map((template) => ({ id: template.id, name: template.name, task: template.task, builtIn: true, steps: template.steps.length })),
            ...own.map((project) => ({ id: String(project._id), name: project.name, task: project.messages?.find((message) => message.from === 'person')?.text || '', builtIn: false }))
        ]
    });
});
export const createArenaProject = asyncHandler(async (req, res) => {
    const { from, ...fields } = req.body;
    let start = {};
    if (from) {
        const builtIn = ARENA_TEMPLATES.find((template) => template.id === from);
        const own = !builtIn && mongoose.isValidObjectId(from) ? await ArenaProject.findOne({ _id: from, service: SERVICE, owner: req.user.id, template: true }).lean() : null;
        if (!builtIn && !own) return res.status(404).json({ success: false, message: 'That template was not found.' });
        start = builtIn ? { name: builtIn.name, plan: templatePlan(builtIn) } : { name: own.name, plan: own.plan, master: own.master, notes: own.notes };
    }
    const project = await ArenaProject.create({ owner: req.user.id, ...start, ...fields, template: fields.template === true });
    res.status(201).json({ success: true, project: presentArenaProject(project) });
});
export const getArenaProject = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    const running = await ArenaRun.findOne({ service: SERVICE, owner: req.user.id, project: project._id, status: { $in: ARENA_ACTIVE } }).select('status').lean();
    res.status(200).json({ success: true, project: presentArenaProject(project, running?.status || null) });
});
export const updateArenaProject = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    Object.assign(project, req.body);
    await project.save();
    res.status(200).json({ success: true, project: presentArenaProject(project) });
});
export const deleteArenaProject = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    const runs = await ArenaRun.find({ service: SERVICE, owner: req.user.id, project: project._id }).select('_id').lean();
    for (const run of runs) {
        const live = arenaRuns.get(String(run._id));
        if (live) {
            arenaRuns.delete(String(run._id));
            clearInterval(live.timer);
            await endReplies(new Set(live.chats.values()), { wait: 3000 });
        }
    }
    await Chat.deleteMany({ service: SERVICE, owner: req.user.id, arena: { $in: runs.map((run) => run._id) } });
    await ArenaRun.deleteMany({ service: SERVICE, owner: req.user.id, project: project._id });
    await project.deleteOne();
    res.status(200).json({ success: true });
});
export const listArenaRuns = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    const runs = await ArenaRun.find({ service: SERVICE, owner: req.user.id, project: project._id }).sort({ number: -1 }).limit(20).lean();
    res.status(200).json({ success: true, runs: runs.map((run) => presentArenaRun(arenaRuns.get(String(run._id))?.run || run)) });
});
export const getArenaRun = asyncHandler(async (req, res) => {
    const { run } = await findArenaRun(req);
    if (!run) return res.status(404).json({ success: false, message: 'That run was not found.' });
    res.status(200).json({ success: true, run: presentArenaRun(run) });
});
// A file of a run's shelf, to show or save: a step's result, a file a program made, a file a step was given, or the
// final answer.
const arenaShelfFile = (run, name) => {
    const step = run.steps.find((one) => `${one.id}.md` === name && one.result);
    const made = run.steps.flatMap((one) => (one.made || []).map((file) => ({ ...file, shelf: `${one.id}/${file.name}` }))).find((file) => file.shelf === name && (file.text !== undefined || file.data !== undefined));
    const given = run.steps.flatMap((one) => one.given || []).find((file) => file.text && file.path.split('/').pop() === name);
    if (made?.data !== undefined) return { buffer: Buffer.from(made.data, 'base64') };
    const text = name === 'final-answer.md' ? run.final : step ? step.result : made ? made.text : given?.text;
    return text ? { text } : null;
};
export const getArenaFile = asyncHandler(async (req, res) => {
    const { run } = await findArenaRun(req);
    if (!run) return res.status(404).json({ success: false, message: 'That run was not found.' });
    const name = String(req.query.name || '');
    const file = arenaShelfFile(run, name);
    if (!file) return res.status(404).json({ success: false, message: 'That file is not in this run.' });
    res.status(200).json({ success: true, name, ...(file.buffer ? { binary: true, text: '' } : { text: file.text }) });
});
// Saves a file of the shelf into the person's own Arena folder, with their sign-in; a name taken there is not overwritten.
const arenaFolderPart = (text) => String(text || '').replace(/[/,"\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || 'New project';
export const saveArenaFile = asyncHandler(async (req, res) => {
    const { run } = await findArenaRun(req);
    if (!run) return res.status(404).json({ success: false, message: 'That run was not found.' });
    const file = arenaShelfFile(run, req.body.name);
    if (!file) return res.status(404).json({ success: false, message: 'That file is not in this run.' });
    const project = await ArenaProject.findById(run.project).select('name').lean();
    const folder = `/${arenaFolderPart(req.user.username)}/Arena/${arenaFolderPart(project?.name)}`;
    const name = arenaFolderPart(req.body.name.split('/').pop());
    try {
        const files = filesFor(req);
        const saved = file.buffer ? (await files.upload(folder, [{ path: name, buffer: file.buffer }]), { path: `${folder}/${name}` }) : await files.save(folder, name, file.text);
        res.status(201).json({ success: true, path: saved.path, folder });
    } catch (error) {
        sendOllamaError(res, error);
    }
});
// How long a plan should take, from the person's own earlier runs: seconds each model took, steps on each computer one
// after another, computers at the same time, and the master's reviews.
export const estimateArenaRun = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    const { steps } = arenaPlan(project.plan);
    const earlier = await ArenaRun.find({ service: SERVICE, owner: req.user.id }).sort({ startedAt: -1 }).limit(30).select('trace').lean();
    const taken = new Map();
    for (const entry of earlier.flatMap((run) => run.trace || [])) if (entry.model && Number.isFinite(entry.seconds)) taken.set(entry.model, [...(taken.get(entry.model) || []), entry.seconds]);
    const usual = (model) => (taken.get(model)?.length ? Math.max(1, Math.round(taken.get(model).reduce((sum, one) => sum + one, 0) / taken.get(model).length)) : null);
    const computers = new Map();
    for (const step of steps.filter((one) => one.acts === 'worker' && one.device)) {
        const entry = computers.get(step.device) || { device: step.device, models: new Set(), seconds: 0, guessed: false };
        entry.models.add(step.model);
        entry.seconds += usual(step.model) ?? 60;
        entry.guessed ||= usual(step.model) === null;
        computers.set(step.device, entry);
    }
    const reviews = steps.filter((one) => one.acts === 'worker').length * (usual(project.master?.model) ?? 45);
    const list = await Promise.all([...computers.values()].map(async (entry) => ({ device: entry.device, name: await arenaDeviceName(entry.device), models: [...entry.models], loads: entry.models.size, seconds: entry.seconds, guessed: entry.guessed })));
    const seconds = Math.max(0, ...list.map((entry) => entry.seconds)) + reviews;
    res.status(200).json({ success: true, estimate: { minutes: Math.max(1, Math.round(seconds / 60)), computers: list, reviewSeconds: reviews, fromEarlierRuns: taken.size > 0 } });
});
export const startArenaRun = asyncHandler(async (req, res) => {
    const project = await findArenaProject(req);
    if (!project) return res.status(404).json({ success: false, message: 'That project was not found.' });
    const active = await ArenaRun.find({ service: SERVICE, owner: req.user.id, status: { $in: ARENA_ACTIVE } }).select('project').lean();
    if (active.some((run) => String(run.project) === project.id)) return arenaFail(res, 'ARENA_RUNNING');
    if (active.length >= ARENA_RULES.atOnce) return arenaFail(res, 'ARENA_BUSY', `${ARENA_RULES.atOnce} projects are running already. Wait for one to finish, or stop one.`);
    const { steps, links, groups } = arenaPlan(project.plan);
    const problems = await arenaProblems(req.user.id, steps, groups);
    if (!project.master?.model || !project.master?.device) (problems.plan ||= []).push('Choose a master model.');
    // Going back to a step of an earlier run: what came before it is kept, and it and what follows run again.
    const earlier = req.body.from ? await ArenaRun.findOne({ _id: req.body.from, service: SERVICE, owner: req.user.id, project: project._id }).lean() : null;
    if (req.body.from && !earlier) (problems.plan ||= []).push('That earlier run was not found.');
    // The files the person gave each step are read now, with their own sign-in: a run has none of its own.
    const given = new Map();
    for (const step of steps.filter((one) => one.files.length > 0)) {
        if (!process.env.FILESYSTEM_ONE_URL) {
            (problems[step.id] ||= []).push('Files cannot be read here: FilesystemOne is not set up.');
            continue;
        }
        const read = [];
        for (const filePath of step.files) {
            try {
                const file = await filesFor(req).bytes(filePath);
                read.push({ path: filePath, text: clip(await extractText({ buffer: file.buffer, name: file.name || filePath }), ARENA_RULES.given) });
            } catch (error) {
                (problems[step.id] ||= []).push(`${filePath} could not be read: ${clip(error.message, 120)}`);
            }
        }
        given.set(step.id, read);
    }
    const first = Object.entries(problems)[0];
    if (first) return arenaFail(res, 'ARENA_PLAN', `${first[0] === 'plan' ? '' : `${steps.find((step) => step.id === first[0])?.name || groups.find((group) => group.id === first[0])?.name || first[0]}: `}${first[1][0]}`, { problems });
    let kept = new Set();
    if (earlier && req.body.at) {
        const again = new Set([req.body.at]);
        let grew = true;
        while (grew) {
            grew = false;
            for (const step of steps) if (!again.has(step.id) && step.after.some((id) => again.has(id))) grew = again.add(step.id) && true;
        }
        kept = new Set(earlier.steps.filter((step) => !again.has(step.id) && step.state === 'done' && steps.some((one) => one.id === step.id)).map((step) => step.id));
    }
    const last = await ArenaRun.findOne({ service: SERVICE, owner: req.user.id, project: project._id }).sort({ number: -1 }).select('number').lean();
    const task = String(req.body.task || project.messages.find((message) => message.from === 'person')?.text || project.name).slice(0, 4000);
    const run = await ArenaRun.create({
        owner: req.user.id, project: project._id, number: (last?.number || 0) + 1, plan: project.plan, task, links, minutes: req.body.minutes || null, mode: req.body.mode === 'fast' ? 'fast' : 'gentle',
        from: earlier ? { run: String(earlier._id), number: earlier.number, at: req.body.at || null } : null,
        master: { model: project.master.model, device: project.master.device, skills: arenaList(project.master.skills), chatId: null, groups },
        notes: project.notes || [],
        steps: steps.map((step) => {
            const before = kept.has(step.id) ? earlier.steps.find((one) => one.id === step.id) : null;
            return before
                ? { ...step, state: 'done', tries: before.tries, accepted: before.accepted, result: before.result, message: '', log: [...(before.log || []), { kind: 'note', who: 'the run', text: `Kept from run ${earlier.number}.`, at: new Date() }], chatId: null, given: before.given || [], sources: before.sources || [], web: before.web || false }
                : { ...step, state: ARENA_DOERS.has(step.acts) ? 'waiting' : 'watching', tries: 0, accepted: null, result: '', message: '', log: [], chatId: null, sentBack: null, given: given.get(step.id) || [] };
        })
    });
    project.phase = 'ran';
    await project.save();
    const live = launchArena(run.toObject(), project.name);
    res.status(201).json({ success: true, run: presentArenaRun(live.run) });
});
export const stopArenaRun = asyncHandler(async (req, res) => {
    const live = arenaRuns.get(String(req.params.id));
    if (!live || String(live.run.owner) !== String(req.user.id)) return res.status(404).json({ success: false, message: 'That run is not running.' });
    live.run.status = 'stopping';
    if (req.body?.now) await endReplies(new Set(live.chats.values()), { wait: 3000 });
    driveArena(live);
    res.status(200).json({ success: true, run: presentArenaRun(live.run) });
});
export const addArenaNote = asyncHandler(async (req, res) => {
    const live = arenaRuns.get(String(req.params.id));
    const note = { text: req.body.text, who: 'you', at: new Date() };
    if (live && String(live.run.owner) === String(req.user.id)) {
        live.run.notes = [...live.run.notes, note].slice(-60);
        saveArena(live);
        return res.status(201).json({ success: true, run: presentArenaRun(live.run) });
    }
    const run = await ArenaRun.findOneAndUpdate({ _id: req.params.id, service: SERVICE, owner: req.user.id }, { $push: { notes: note } }, { new: true }).lean();
    if (!run) return res.status(404).json({ success: false, message: 'That run was not found.' });
    res.status(201).json({ success: true, run: presentArenaRun(run) });
});
export const answerArenaStep = asyncHandler(async (req, res) => {
    const live = arenaRuns.get(String(req.params.id));
    if (!live || String(live.run.owner) !== String(req.user.id)) return res.status(404).json({ success: false, message: 'That run is not running.' });
    const step = arenaStep(live, req.params.step);
    if (!step || step.state !== 'asking') return res.status(409).json({ success: false, message: 'That step is not waiting for an answer.' });
    arenaAnswer(live, step, req.body.approve, req.body.text);
    driveArena(live);
    res.status(200).json({ success: true, run: presentArenaRun(live.run) });
});
export const undoArenaChange = asyncHandler(async (req, res) => {
    const live = arenaRuns.get(String(req.params.id));
    if (!live || String(live.run.owner) !== String(req.user.id)) return res.status(404).json({ success: false, message: 'That run is not running.' });
    const change = (live.run.changes || []).find((one) => one.n === Number(req.params.n));
    const step = change && arenaStep(live, change.step);
    if (!change || change.undone) return res.status(404).json({ success: false, message: 'That change was not found.' });
    if (!step || step.state !== 'waiting' || step.tries > 0) return res.status(409).json({ success: false, message: 'That step has started, so the change can no longer be undone.' });
    Object.assign(step, change.before);
    change.undone = true;
    arenaLog(step, 'replan', 'you', `Change ${change.n} undone.`);
    saveArena(live, true);
    res.status(200).json({ success: true, run: presentArenaRun(live.run) });
});
// A finished step done again on another model, to compare the two; the run itself is not changed.
export const replayArenaStep = asyncHandler(async (req, res) => {
    const { live, run } = await findArenaRun(req);
    if (!run) return res.status(404).json({ success: false, message: 'That run was not found.' });
    if (live) return res.status(409).json({ success: false, message: 'Replay a step once the run has ended.' });
    const step = run.steps.find((one) => one.id === req.params.step);
    if (!step?.prompt || step.acts !== 'worker') return res.status(409).json({ success: false, message: 'Only a step that did its work can be replayed.' });
    const target = await namedTarget(req.user.id, req.body.device);
    if (!target || target.kind === 'cloud') return res.status(400).json({ success: false, message: 'Replay on one of your own computers.' });
    const project = await ArenaProject.findById(run.project).select('name').lean();
    const replay = { model: req.body.model, device: req.body.device, state: 'working', result: '', at: new Date() };
    step.replays = [...(step.replays || []), replay];
    await ArenaRun.updateOne({ _id: run._id }, { $set: { steps: run.steps } });
    res.status(202).json({ success: true, run: presentArenaRun(run) });
    const shadow = { run, projectName: project?.name || 'Arena project', chats: new Map(), active: new Map(), lastModel: new Map() };
    const outcome = await arenaTurn(shadow, `replay:${step.id}:${replay.model}:${step.replays.length}`, { ...arenaStepSpec(shadow, step, ARENA_STEP_RULES), model: replay.model, device: replay.device, step: null }, step.prompt).catch((error) => ({ error: error.message }));
    Object.assign(replay, outcome.error ? { state: 'failed', result: outcome.error } : { state: 'done', result: outcome.content });
    await ArenaRun.updateOne({ _id: run._id }, { $set: { steps: run.steps, trace: run.trace } }).catch(() => {});
    getNotificationService().sendToUser(String(run.owner), { type: 'arena:run', data: { project: String(run.project), run: presentArenaRun(run) } });
});

// The Training Lab (Stage 7C): one project takes a person from their materials to a trained model they can chat with.
// A helper model, always an open one (on one of the person's computers, in a pool, on a rented card or on Cloud), writes
// the lessons through the chat reply loop; the person reads and changes them; training is the same run the Train tab
// starts; and an exam asks the model as it was and as it became the same questions on its own computer: questions kept
// out of the lessons, things it already knew, and a few items of Stage 6B's fixed benchmark sample.
const LAB_EXAM = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'instructions', 'lab-exam.json'), 'utf8'));
export const LAB_RULES = { passage: 1800, passages: 14, pairs: 5, most: 600, held: 20, labs: 12, book: 400000 };
const LAB_THEMES = ['cooking at home', 'a trip abroad', 'a small garden', 'personal money', 'a school project', 'looking after a bicycle'];
const LAB_REPLY = 'Reply with one JSON list and nothing else, like this: [{"question":"...","answer":"..."}]';
// What a binder teaches and what the helper is asked to write for it. `focus` is how the drawing splits its training
// notes between attention and feed-forward: a simplification, said so on the page. `soon` is why one cannot be used yet.
export const LAB_EXERCISES = [
    { id: 'subject', name: 'Know my subject', teaches: 'The facts and words of the book or notes you give it.', kind: 'facts', needs: 'book', focus: [0.2, 0.8],
        ask: `Below is one passage of a text. Write exactly ${LAB_RULES.pairs} question-and-answer pairs that test what it says. Each question stands on its own: it names what it asks about and never mentions "the passage" or "the text". Each answer is one or two full sentences and uses only what the passage says. Ask about a different fact each time. ${LAB_REPLY}` },
    { id: 'formats', name: 'Exact formats', teaches: 'Answer in exactly the form asked: one word, three points, JSON.', kind: 'habits', focus: [0.85, 0.15],
        ask: `Write exactly ${LAB_RULES.pairs} question-and-answer pairs that teach an assistant to answer in exactly the form asked. In each question a person asks something about {theme} and states the form the answer must take (a different one each time: one word, exactly three bullet points, a JSON object with two named keys, a number only, one sentence). Each answer follows that form exactly and adds nothing else. ${LAB_REPLY}` },
    { id: 'unsure', name: 'Say "I don\'t know"', teaches: 'Say so when it cannot know, instead of guessing.', kind: 'habits', focus: [0.4, 0.6],
        ask: `Write exactly ${LAB_RULES.pairs} question-and-answer pairs that teach an assistant to admit what it cannot know. In each question a person asks, about {theme}, something nobody could answer from the question alone (a private detail, a made-up name, a future event, a figure that was never published). Each answer says plainly that it does not know, in one or two sentences, says what would settle it, and guesses nothing. ${LAB_REPLY}` },
    { id: 'brief', name: 'Shorter answers', teaches: 'One short sentence when the question is easy.', kind: 'habits', focus: [0.6, 0.4],
        ask: `Write exactly ${LAB_RULES.pairs} question-and-answer pairs that teach an assistant to be brief. In each question a person asks an everyday question about {theme}. Each answer is correct and is one short sentence: no introduction, no list, no closing remark. ${LAB_REPLY}` },
    { id: 'tools', name: 'Use tools well', teaches: 'Call the right function with the right inputs.', focus: [0.8, 0.2], soon: 'Not yet: it needs chats where tools were used well.' },
    { id: 'answer', name: 'Answer first', teaches: 'Answer straight away instead of asking back.', focus: [0.7, 0.3], soon: 'Not yet: its exam is not built.' },
    { id: 'fit', name: 'Fit the person', teaches: 'Pitch each answer to who is asking.', focus: [0.5, 0.5], soon: 'Not yet: it needs your own picks to grade it.' },
    { id: 'safety', name: 'Safety first', teaches: 'Decline what is harmful.', focus: [0.6, 0.4], soon: 'Not yet: its lessons need checking by a person.' },
    { id: 'draw', name: 'Draw in the chat', teaches: 'Draw with the chat\'s own components.', focus: [0.8, 0.2], soon: 'Not yet: lessons with drawings are too long for a small card.' },
    { id: 'voice', name: 'Your voice', teaches: 'Write the way you write.', focus: [0.7, 0.3], soon: 'Not yet: it needs a blind pick between before and after.' }
];
const LAB_HELPER_RULES = 'You write study material that another model will be trained on. Follow the form asked for exactly and write nothing besides it.';
const LAB_LIVE = ['queued', 'setting-up', 'scoring', 'training', 'saving'];

// A text cut into passages the helper reads one at a time: whole paragraphs up to the limit, spread over the whole text.
export const labPassages = (text) => {
    const parts = String(text ?? '').replace(/\r\n/g, '\n').split(/\n\s*\n/).map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .flatMap((part) => (part.length <= LAB_RULES.passage ? [part] : part.match(new RegExp(`[\\s\\S]{1,${LAB_RULES.passage}}(?:[.!?](?=\\s)|$)|[\\s\\S]{1,${LAB_RULES.passage}}`, 'g')).map((piece) => piece.trim())));
    const passages = [];
    for (const part of parts) {
        if (passages.length && passages.at(-1).length + part.length + 2 <= LAB_RULES.passage) passages[passages.length - 1] += `\n\n${part}`;
        else passages.push(part);
    }
    const useful = passages.filter((passage) => passage.length >= 120 || passages.length === 1);
    if (useful.length <= LAB_RULES.passages) return useful;
    return Array.from({ length: LAB_RULES.passages }, (_, at) => useful[Math.floor((at * useful.length) / LAB_RULES.passages)]);
};
// The pairs in a helper's reply, however it wrote them: a JSON list, JSON lines, or blocks of Q: and A:.
export const labPairs = (text) => {
    const body = String(text ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const pick = (one, names) => names.map((name) => one?.[name]).find((value) => typeof value === 'string' && value.trim());
    const pair = (one) => {
        const question = pick(one, ['question', 'q', 'prompt', 'instruction']);
        const answer = pick(one, ['answer', 'a', 'response', 'output']);
        return question && answer ? { question: clip(question.trim(), 4000), answer: clip(answer.trim(), 8000) } : null;
    };
    const fenced = [...body.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((match) => match[1]);
    const list = body.match(/\[[\s\S]*\]/);
    for (const candidate of [...fenced, ...(list ? [list[0]] : []), body]) {
        try {
            const whole = JSON.parse(candidate.trim());
            const found = (Array.isArray(whole) ? whole : [whole.pairs, whole.lessons, whole.questions].find(Array.isArray) || [whole]).map(pair).filter(Boolean);
            if (found.length) return found;
        } catch { /* not this one */ }
    }
    const lines = body.split('\n').map((line) => { try { return pair(JSON.parse(line.trim().replace(/,$/, ''))); } catch { return null; } }).filter(Boolean);
    if (lines.length) return lines;
    const mark = (word) => `(?:\\d+[.)]\\s*)?\\**(?:${word})\\s*\\d*\\s*[:.]\\**`;
    return [...body.matchAll(new RegExp(`(?:^|\\n)\\s*${mark('Q|Question')}\\s*([\\s\\S]*?)\\n\\s*${mark('A|Answer')}\\s*([\\s\\S]*?)(?=\\n\\s*${mark('Q|Question')}|$)`, 'gi'))]
        .map((match) => pair({ question: match[1], answer: match[2] })).filter(Boolean);
};
// An answer counts as right when it holds most of the words of the answer wanted: the desktop app's own rule.
const labWords = (text) => new Set((String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || []).filter((word) => word.length > 2));
export const labClose = (answer, wanted) => {
    const need = labWords(wanted), got = labWords(answer);
    return need.size > 0 && [...need].filter((word) => got.has(word)).length / need.size >= 0.6;
};
// The exam's questions and how each is marked. Benchmarks are asked and marked as Stage 6B's bench-public.mjs does.
const LAB_TESTS = [
    { id: 'lessons', name: 'Its lessons', about: 'Lessons it trained on, asked again. Marked on the computer while it trained.' },
    { id: 'held', name: 'New questions', about: 'Questions the helper wrote and kept out of the lessons. Right when most of the answer\'s words are there.' },
    { id: 'knew', name: 'What it knew', about: '15 plain facts. A drop shows what training cost.' },
    { id: 'gsm8k', name: 'GSM8K', bench: true, about: `${LAB_EXAM.gsm8k.length} school maths problems from Stage 6B's fixed sample.` },
    { id: 'mmlupro', name: 'MMLU-Pro', bench: true, about: `${LAB_EXAM.mmlupro.length} multiple-choice questions from Stage 6B's fixed sample.` }
];
export const labExamItems = (lab) => [
    ...lab.lessons.filter((lesson) => lesson.held).slice(0, LAB_RULES.held).map((lesson) => ({ test: 'held', ask: lesson.question, most: 160, right: (reply) => labClose(reply, lesson.answer) })),
    ...TRAIN_CONTROL.map(([question, must]) => ({ test: 'knew', ask: question, most: 120, right: (reply) => new RegExp(must, 'i').test(reply) })),
    ...LAB_EXAM.gsm8k.map((item) => ({
        test: 'gsm8k', most: 500, ask: `${item.question}\n\nSolve it step by step, briefly, and end your reply with "The answer is N" where N is the final number only.`,
        right: (reply) => {
            const numbers = reply.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/-?\d+(?:\.\d+)?/g);
            return Boolean(numbers) && Math.abs(parseFloat(numbers.at(-1)) - item.answer) < 1e-6;
        }
    })),
    ...LAB_EXAM.mmlupro.map((item) => {
        const letters = 'ABCDEFGHIJ'.slice(0, item.options.length);
        return {
            test: 'mmlupro', most: 500, ask: `The following is a multiple choice question.\n\nQuestion: ${item.question}\n\nOptions:\n${item.options.map((option, at) => `${letters[at]}. ${option}`).join('\n')}\n\nThink briefly, then end your reply with "The answer is (X)" where X is the letter of the correct option.`,
            right: (reply) => {
                const found = [...reply.matchAll(new RegExp(`[Aa]nswer is:?\\s*\\**\\(?\\s*([${letters}])\\b`, 'g'))].pop() || [...reply.matchAll(new RegExp(`\\(([${letters}])\\)`, 'g'))].pop() || [...reply.matchAll(new RegExp(`\\b([${letters}])\\b`, 'g'))].pop();
                return Boolean(found) && found[1].toUpperCase() === item.answer;
            }
        };
    })
];

const labLive = new Map();
const labTell = (lab) => getNotificationService().sendToUser(String(lab.owner), { type: 'lab:changed', data: { id: String(lab._id) } });
const presentLab = (lab, job = null, whole = true) => {
    const counts = lab.lessons.reduce((sum, lesson) => ({ ...sum, [lesson.from]: (sum[lesson.from] || 0) + 1 }), {});
    return {
        id: lab.id, name: lab.name, device: String(lab.device), model: lab.model, base: lab.base, kind: lab.kind, helper: { device: lab.helper?.device || null, model: lab.helper?.model || null },
        book: { name: lab.book?.name || '', bytes: lab.book?.bytes || 0, chars: (lab.book?.text || '').length, passages: lab.book?.text ? labPassages(lab.book.text).length : 0 },
        counts, teach: lab.lessons.filter((lesson) => !lesson.held).length, held: lab.lessons.filter((lesson) => lesson.held).length,
        ...(whole ? { lessons: lab.lessons.map((lesson) => ({ id: String(lesson._id), question: lesson.question, answer: lesson.answer, from: lesson.from, held: lesson.held, edited: lesson.edited })) } : {}),
        writing: { status: lab.writing?.status || 'idle', from: lab.writing?.from || null, done: lab.writing?.done || 0, of: lab.writing?.of || 0, detail: lab.writing?.detail || null },
        training: job ? presentTraining(job) : null,
        exam: { status: lab.exam?.status || 'idle', stage: lab.exam?.stage || null, percent: lab.exam?.percent || 0, detail: lab.exam?.detail || null, tests: lab.exam?.tests || [] },
        result: lab.result, updatedAt: lab.updatedAt
    };
};
const ownLab = (req) => Lab.findOne({ _id: req.params.id, service: SERVICE, owner: req.user.id });
const labJob = (lab) => (lab.training ? Training.findOne({ _id: lab.training, service: SERVICE, owner: lab.owner }) : null);
const sendLab = async (res, lab, status = 200) => res.status(status).json({ success: true, lab: presentLab(lab, await labJob(lab)) });
// The helper is always an open model: one on the person's own computer, in their pool, on a card they rent, or on Cloud.
const labHelperProblem = async (userId, helper) => {
    const device = await Device.findOne({ _id: helper.device, service: SERVICE });
    if (device) return (device.kind === 'local' && localEnabled()) || String(device.registeredBy) === String(userId) ? null : 'That computer is not on your account.';
    const provider = await Provider.findOne({ _id: helper.device, service: SERVICE, owner: userId });
    if (!provider) return 'That computer or service is not on your account.';
    return provider.kind === CLOUD_SERVICE.id ? null : 'The helper has to be an open model: one on your computer, on a rented card or on Cloud.';
};
const labBusy = async (lab) => {
    if (labLive.has(lab.id)) return lab.exam?.status === 'running' ? 'The exam is running. Wait for it to end.' : 'The helper is still writing. Wait for it, or stop it.';
    const job = await labJob(lab);
    return job && LAB_LIVE.includes(job.status) ? 'The model is being trained. Wait for it, or stop it.' : null;
};

export const listLabs = asyncHandler(async (req, res) => {
    const labs = await Lab.find({ service: SERVICE, owner: req.user.id }).sort({ updatedAt: -1 }).limit(LAB_RULES.labs).select('-book.text');
    const jobs = await Training.find({ _id: { $in: labs.map((lab) => lab.training).filter(Boolean) }, service: SERVICE, owner: req.user.id });
    res.status(200).json({
        success: true,
        labs: labs.map((lab) => presentLab(lab, jobs.find((job) => String(job._id) === String(lab.training)) || null, false)),
        exercises: LAB_EXERCISES.map(({ ask, ...shown }) => shown),
        tests: LAB_TESTS,
        limits: { least: TRAIN_MIN_LESSONS, most: LAB_RULES.most, bookChars: LAB_RULES.book }
    });
});
// A book is given as a file (PDF, Word, text, Markdown): its text is read as a chat attachment's is and sent back with
// what the helper will make of it. Nothing is kept until the project takes it; a longer text is cut at the limit.
export const readLabBook = asyncHandler(async (req, res) => {
    const { error, value } = labSchemas.book.validate(req.query);
    if (error || !Buffer.isBuffer(req.body)) return res.status(400).json({ success: false, message: 'Send the file itself, with its name.' });
    let text;
    try {
        text = await extractText({ buffer: req.body, name: value.name });
    } catch (problem) {
        if (problem instanceof OllamaError) return sendOllamaError(res, problem);
        throw problem;
    }
    const kept = text.slice(0, LAB_RULES.book);
    res.status(200).json({ success: true, book: { name: value.name, bytes: req.body.length, text: kept, chars: kept.length, whole: text.length, passages: labPassages(kept).length } });
});
export const createLab = asyncHandler(async (req, res) => {
    const refuse = (status, code, message) => res.status(status).json({ success: false, code, message });
    const { device: deviceId, model, name, kind, helper } = req.body;
    const device = await Device.findOne({ _id: deviceId, service: SERVICE, kind: 'companion', registeredBy: req.user.id });
    if (!device) return res.status(404).json({ success: false, message: 'Device not found' });
    const wrong = await labHelperProblem(req.user.id, helper);
    if (wrong) return refuse(400, 'LAB_HELPER', wrong);
    // Where the model's original is published, worked out from what its own file says, as the Train tab does.
    let shown = null;
    try {
        shown = await createOllamaClient(DEVICE_HOST, deviceGateway.fetcher(device.id)).show(model);
    } catch {
        shown = null;
    }
    if (!shown) return refuse(409, 'LAB_MODEL', `${device.name} does not answer, or has no model called ${model}.`);
    const origin = await trainOrigin(shown.model_info || {});
    if (origin.problem) return refuse(409, 'LAB_MODEL', origin.problem);
    if (await Lab.countDocuments({ service: SERVICE, owner: req.user.id }) >= LAB_RULES.labs) return refuse(409, 'LAB_FULL', `You have ${LAB_RULES.labs} Lab projects. Remove one to start another.`);
    const lab = await Lab.create({ owner: req.user.id, device: device.id, model, base: origin.source, name, kind, helper });
    await sendLab(res, lab, 201);
});
export const getLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    await sendLab(res, lab);
});
export const updateLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    if (req.body.helper) {
        const wrong = await labHelperProblem(req.user.id, req.body.helper);
        if (wrong) return res.status(400).json({ success: false, code: 'LAB_HELPER', message: wrong });
    }
    Object.assign(lab, req.body);
    await lab.save();
    await sendLab(res, lab);
});
export const deleteLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const job = await labJob(lab);
    if (job && LAB_LIVE.includes(job.status)) return res.status(409).json({ success: false, code: 'TRAIN_RUNNING', message: 'Stop the training before removing the project.' });
    const live = labLive.get(lab.id);
    if (live) {
        live.stop = true;
        await endReplies(new Set(live.chats.values()), { wait: 3000 });
    }
    await Chat.deleteMany({ service: SERVICE, owner: req.user.id, arena: lab._id });
    await lab.deleteOne();
    res.status(200).json({ success: true });
});

// The helper writes: one turn of the chat reply loop for each passage of the book, or each theme of an exercise. In
// every turn one pair is kept out of the lessons, for the exam.
const writeLab = async (lab, exercise) => {
    const asks = exercise.needs === 'book' ? labPassages(lab.book.text).map((passage) => `${exercise.ask}\n\nPASSAGE:\n${passage}`) : LAB_THEMES.map((theme) => exercise.ask.replace('{theme}', theme));
    const live = { run: { owner: lab.owner, _id: lab._id, trace: [] }, chats: new Map(), projectName: lab.name, label: 'Training Lab', stop: false };
    labLive.set(lab.id, live);
    const spec = { title: 'Helper', model: lab.helper.model, device: lab.helper.device, instructions: LAB_HELPER_RULES, skills: [], tools: [], allowed: [] };
    const seen = new Set(lab.lessons.map((lesson) => lesson.question.toLowerCase()));
    let wrote = 0, failed = null, misses = 0;
    await Lab.updateOne({ _id: lab._id }, { $set: { writing: { status: 'writing', from: exercise.id, done: 0, of: asks.length, detail: null } } });
    labTell(lab);
    try {
        for (let at = 0; at < asks.length && !live.stop && !closing && misses < 2 && seen.size < LAB_RULES.most; at += 1) {
            const key = `${exercise.id}:${at}:${Date.now()}`;
            let turn = await arenaTurn(live, key, spec, asks[at]).catch((error) => ({ error: error.message }));
            if (turn.empty && !live.stop && !closing) turn = await arenaTurn(live, key, spec, EMPTY_AGAIN).catch((error) => ({ error: error.message }));
            const pairs = turn.stopped ? [] : labPairs(turn.content).filter((pair) => !seen.has(pair.question.toLowerCase())).slice(0, LAB_RULES.pairs + 2);
            if (turn.error && !pairs.length) {
                failed = turn.error;
                misses += 1;
            } else misses = 0;
            pairs.forEach((pair) => seen.add(pair.question.toLowerCase()));
            wrote += pairs.length;
            await Lab.updateOne({ _id: lab._id }, {
                $push: { lessons: { $each: pairs.map((pair, k) => ({ ...pair, from: exercise.id, held: pairs.length > 2 && k === at % pairs.length })) } },
                $set: { 'writing.done': at + 1 }
            });
            labTell(lab);
        }
    } finally {
        labLive.delete(lab.id);
        const status = live.stop ? 'stopped' : wrote === 0 ? 'failed' : 'done';
        // Far fewer cards than were asked for is said, not left to look done (11 of 30 in the 2026-12-05 validation).
        const asked = asks.length * LAB_RULES.pairs;
        const detail = status === 'failed' ? `The helper wrote no lessons that could be read. ${failed || 'Try another helper model.'}` : misses >= 2 ? `It stopped early: ${failed}`
            : status === 'done' && seen.size < LAB_RULES.most && wrote < asked / 2 ? `The helper wrote ${wrote} cards of the ${asked} asked for: some of what it wrote could not be read as questions and answers. Have it write again, or choose another helper.` : null;
        await Lab.updateOne({ _id: lab._id }, { $set: { 'writing.status': status, 'writing.detail': detail } }).catch(() => {});
        await Chat.deleteMany({ service: SERVICE, owner: lab.owner, arena: lab._id }).catch(() => {});
        labTell(lab);
        if (status !== 'stopped') getNotificationService().notify(lab.owner, status === 'done' ? 'lab:written' : 'lab:failed', status === 'done'
            ? { level: 'success', title: 'Lessons written', message: `The helper wrote ${wrote} lesson cards for ${lab.name}. Read them before training.`, id: lab.id, path: '/models?tab=lab' }
            : { level: 'error', title: 'No lessons written', message: detail, id: lab.id, path: '/models?tab=lab' });
    }
};
export const writeLabLessons = asyncHandler(async (req, res) => {
    const refuse = (status, code, message) => res.status(status).json({ success: false, code, message });
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const exercise = LAB_EXERCISES.find((one) => one.id === req.body.from);
    if (!exercise) return refuse(400, 'LAB_EXERCISE', 'There is no such exercise.');
    if (exercise.soon) return refuse(409, 'LAB_EXERCISE', exercise.soon);
    if (exercise.needs === 'book' && labPassages(lab.book?.text).length === 0) return refuse(409, 'LAB_NO_BOOK', 'Give it a book or notes first.');
    const busy = await labBusy(lab);
    if (busy) return refuse(409, 'LAB_BUSY', busy);
    if (lab.lessons.length >= LAB_RULES.most) return refuse(409, 'LAB_FULL', `There are ${lab.lessons.length} lesson cards, and the most is ${LAB_RULES.most}.`);
    const target = await namedTarget(req.user.id, lab.helper.device);
    if (!target) return refuse(409, 'LAB_HELPER', 'The helper\'s computer or service is no longer on your account. Choose another helper.');
    if (target.kind === 'companion' && !deviceGateway.isOnline(target.id)) return refuse(409, 'DEVICE_OFFLINE', 'The helper\'s computer is offline.');
    lab.writing = { status: 'writing', from: exercise.id, done: 0, of: 0, detail: null };
    await lab.save();
    writeLab(lab, exercise).catch((error) => logger.warn('[Lab] The helper could not write', { lab: lab.id, message: error.message }));
    await sendLab(res, lab, 202);
});
export const stopLabWriting = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const live = labLive.get(lab.id);
    if (live && lab.exam?.status !== 'running') {
        live.stop = true;
        await endReplies(new Set(live.chats.values()), { wait: 3000 });
    }
    await sendLab(res, await ownLab(req));
});
export const editLabLesson = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    const lesson = lab?.lessons.id(req.params.lesson);
    if (!lesson) return res.status(404).json({ success: false, message: 'That lesson card was not found.' });
    Object.assign(lesson, { question: req.body.question, answer: req.body.answer, edited: true });
    await lab.save();
    await sendLab(res, lab);
});
export const removeLabLesson = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    const lesson = lab?.lessons.id(req.params.lesson);
    if (!lesson) return res.status(404).json({ success: false, message: 'That lesson card was not found.' });
    lesson.deleteOne();
    await lab.save();
    await sendLab(res, lab);
});

// Training is the Train tab's own run, given the lessons that were not kept back.
export const trainLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const busy = await labBusy(lab);
    if (busy) return res.status(409).json({ success: false, code: 'LAB_BUSY', message: busy });
    const lessons = lab.lessons.filter((lesson) => !lesson.held).map((lesson) => JSON.stringify({ question: lesson.question, answer: lesson.answer })).join('\n');
    // The helper may still sit in the graphics memory the training needs: idle models leave that computer first.
    await endLoaded(String(lab.device)).catch(() => {});
    const { status, body } = await beginTraining(req.user.id, { device: String(lab.device), base: lab.base, name: lab.name, kind: lab.kind, lessons });
    if (status !== 202) return res.status(status).json(body);
    Object.assign(lab, { training: body.training.id, exam: { status: 'idle', tests: [] }, result: 'none' });
    await lab.save();
    await sendLab(res, lab, 202);
});

// The exam: the model as it was and as it became are asked the same questions, one after the other, on their computer.
const examLab = async (lab, job) => {
    const live = { chats: new Map(), stop: false };
    labLive.set(lab.id, live);
    const items = labExamItems(lab);
    const say = async (change) => {
        await Lab.updateOne({ _id: lab._id }, { $set: Object.fromEntries(Object.entries(change).map(([key, value]) => [`exam.${key}`, value])) }).catch(() => {});
        labTell(lab);
    };
    try {
        const target = await namedTarget(lab.owner, lab.device);
        if (!target || !deviceGateway.isOnline(target.id)) throw new Error('The computer that holds the model is offline.');
        const right = await deviceScope.run(target, async () => {
            const ollama = await getOllama();
            const settings = await getSettings();
            const names = ((await ollama.list()).models || []).map((model) => model.name);
            const have = (name) => names.includes(name) || names.includes(`${name}:latest`);
            if (!have(lab.model)) throw new Error(`${lab.model} is no longer on that computer, so there is nothing to compare with.`);
            if (!have(lab.name)) throw new Error(`${lab.name} is no longer on that computer.`);
            const counts = { before: {}, after: {} };
            let asked = 0;
            for (const [side, model] of [['before', lab.model], ['after', lab.name]]) {
                const facts = await modelFacts(ollama, model).catch(() => null);
                for (const item of items) {
                    if (live.stop || closing) throw new Error('It was stopped.');
                    const asking = queue.add({
                        userId: String(lab.owner), lane: currentLane(), priority: 'background',
                        run: () => ollama.chat({
                            model, messages: [{ role: 'user', content: item.ask }], stream: false, ...(facts?.capabilities?.includes('thinking') ? { think: false } : {}),
                            options: { temperature: 0, seed: 6, num_predict: item.most, num_ctx: 4096 }, keep_alive: `${settings.keepAliveMinutes}m`
                        })
                    });
                    const reply = String((await asking.done)?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                    counts[side][item.test] = (counts[side][item.test] || 0) + (item.right(reply) ? 1 : 0);
                    asked += 1;
                    if (asked % 3 === 0 || asked === items.length * 2) await say({ percent: Math.round((asked * 100) / (items.length * 2)), stage: side === 'before' ? `Asking ${lab.model}, as it was` : `Asking ${lab.name}, as it became` });
                }
            }
            return counts;
        });
        const of = (id) => items.filter((item) => item.test === id).length;
        const percent = (count, total) => (total ? Math.round((count * 100) / total) : 0);
        const tests = LAB_TESTS.map((test) => (test.id === 'lessons'
            ? { ...test, of: job.after?.of || 0, right: { before: job.before?.recalled || 0, after: job.after?.recalled || 0 }, before: percent(job.before?.recalled, job.before?.of), after: percent(job.after?.recalled, job.after?.of) }
            : { ...test, of: of(test.id), right: { before: right.before[test.id] || 0, after: right.after[test.id] || 0 }, before: percent(right.before[test.id], of(test.id)), after: percent(right.after[test.id], of(test.id)) }))
            .filter((test) => test.of > 0);
        await say({ status: 'done', stage: null, percent: 100, detail: null, tests });
        getNotificationService().notify(lab.owner, 'lab:examined', { level: 'success', title: 'Exam finished', message: `${lab.name} sat its exam, before and after.`, id: lab.id, path: '/models?tab=lab' });
    } catch (error) {
        await say({ status: 'failed', stage: null, detail: clip(error instanceof OllamaError || error?.code ? mapOllamaError(error).message || error.message : error.message, 300) });
    } finally {
        labLive.delete(lab.id);
        labTell(lab);
    }
};
export const examineLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const busy = await labBusy(lab);
    if (busy) return res.status(409).json({ success: false, code: 'LAB_BUSY', message: busy });
    const job = await labJob(lab);
    if (!job || job.status !== 'done') return res.status(409).json({ success: false, code: 'LAB_NOT_TRAINED', message: 'Train the model first: the exam compares it with what it was.' });
    if (lab.result === 'thrown') return res.status(409).json({ success: false, code: 'LAB_NOT_TRAINED', message: 'That model was thrown away. Train again to examine it.' });
    lab.exam = { status: 'running', stage: 'Getting ready', percent: 0, detail: null, tests: [] };
    await lab.save();
    examLab(lab, job).catch((error) => logger.warn('[Lab] The exam could not run', { lab: lab.id, message: error.message }));
    await sendLab(res, lab, 202);
});
// Keep the trained model, or throw it away: it is then removed from the computer it was made on, and only there.
export const decideLab = asyncHandler(async (req, res) => {
    const lab = await ownLab(req);
    if (!lab) return res.status(404).json({ success: false, message: 'That Lab project was not found.' });
    const job = await labJob(lab);
    if (!job || job.status !== 'done') return res.status(409).json({ success: false, code: 'LAB_NOT_TRAINED', message: 'There is no trained model to decide about yet.' });
    const busy = await labBusy(lab);
    if (busy) return res.status(409).json({ success: false, code: 'LAB_BUSY', message: busy });
    if (!req.body.keep) {
        const target = await namedTarget(req.user.id, lab.device);
        if (!target || !deviceGateway.isOnline(target.id)) return res.status(409).json({ success: false, code: 'DEVICE_OFFLINE', message: 'The computer that holds the model is offline, so it cannot be removed now.' });
        try {
            await deviceScope.run(target, async () => {
                const ollama = await getOllama();
                await endReplies(repliesOn(target.id, lab.name), { wait: 3000 });
                const loaded = ((await ollama.running().catch(() => null))?.models || []).some((model) => [lab.name, `${lab.name}:latest`].includes(model.name));
                if (loaded) await ollama.unload(lab.name).catch(() => {});
                await ollama.remove(lab.name);
            });
        } catch (error) {
            if (mapOllamaError(error).code !== 'MODEL_NOT_FOUND') return sendOllamaError(res, error);
        }
    }
    lab.result = req.body.keep ? 'kept' : 'thrown';
    await lab.save();
    await sendLab(res, lab);
});
