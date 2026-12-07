// The whole of Mollama on a rented computer: it connects out to the Mollama server as one of its person's
// computers and passes the server's requests to the Ollama running beside it. It opens no door of its own,
// takes no part in pooling or training, and needs nothing but Node 22.
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';

const MB = 1024 * 1024;
const RECONNECT_MS = 5000;
const QUIET_MS = 90000;

const link = (() => {
    try {
        return JSON.parse(fs.readFileSync(process.env.MOLLAMA_LINK || '/opt/mollama/link.json', 'utf8'));
    } catch {
        return { socket: process.env.MOLLAMA_SOCKET, deviceId: process.env.MOLLAMA_DEVICE, key: process.env.MOLLAMA_KEY };
    }
})();
if (!link.socket || !link.deviceId || !link.key) {
    console.error('No link to Mollama was given.');
    process.exit(2);
}

const ollamaUrl = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/[/]+$/, '');
const modelsFolder = () => process.env.OLLAMA_MODELS || ['/usr/share/ollama/.ollama/models', path.join(os.homedir(), '.ollama', 'models')].find((folder) => fs.existsSync(folder)) || '/';

const run = (command, args) => new Promise((resolve) => {
    execFile(command, args, { timeout: 10000 }, (error, stdout) => resolve(error ? '' : String(stdout)));
});

// A card shared out in MIG slices reports its memory as [N/A]; each slice's own memory is in its profile name
// (nvidia-smi -L: "MIG 3g.24gb Device 0: ..."), so the machine is not taken for one with no card.
const readCards = (query, list) => {
    const whole = String(query || '').split(/\r?\n/).map((line) => line.split(',').map((part) => part.trim())).filter(([name]) => name)
        .map(([name, total]) => ({ name, memoryMb: Number(total) }));
    const slices = [...String(list || '').matchAll(/MIG\s+(\d+g\.(\d+)gb)/gi)].map((match) => ({ profile: match[1], memoryMb: Number(match[2]) * 1024 }));
    return whole.flatMap((card) => (card.memoryMb > 0 ? [card] : slices.length ? slices.map((slice) => ({ name: `${card.name} (MIG ${slice.profile})`, memoryMb: slice.memoryMb })) : []));
};
const readGpus = async () => {
    const query = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
    return readCards(query, /N\/A|\[/.test(query) ? await run('nvidia-smi', ['-L']) : '');
};

const readDisk = async () => {
    try {
        const stats = await fs.promises.statfs(modelsFolder());
        return { diskFreeMb: Math.round((stats.bavail * stats.bsize) / MB), diskTotalMb: Math.round((stats.blocks * stats.bsize) / MB) };
    } catch {
        return { diskFreeMb: null, diskTotalMb: null };
    }
};

const readHardware = async () => {
    const [gpus, disk] = await Promise.all([readGpus(), readDisk()]);
    const cpus = os.cpus();
    return {
        hostname: os.hostname(),
        platform: process.platform,
        cpu: cpus[0]?.model?.trim() || null,
        cpuThreads: cpus.length,
        memoryMb: Math.round(os.totalmem() / MB),
        gpus,
        // Every card, and their memory together: Ollama spreads a model over all the cards of this machine.
        cards: gpus.map(({ name, memoryMb }) => ({ name, memoryMb, shared: false, usable: true, why: null })),
        gpuMemoryMb: gpus.reduce((sum, gpu) => sum + gpu.memoryMb, 0),
        ...disk,
        modelsPath: modelsFolder(),
        detectedAt: new Date().toISOString()
    };
};

const readFreeMemory = async () => {
    const cards = (await run('nvidia-smi', ['--query-gpu=memory.total,memory.free', '--format=csv,noheader,nounits']))
        .split(/\r?\n/).map((line) => line.split(',').map(Number)).filter(([total, free]) => total > 0 && free >= 0);
    return { freeMb: Math.round(os.freemem() / MB), gpuFreeMb: cards.length ? cards.reduce((sum, [, free]) => sum + free, 0) : null };
};

const ANSWERS = { hardware: readHardware, disk: readDisk, memory: readFreeMemory };

let socket = null;
let heard = 0;
const running = new Map();

const send = (message) => {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message));
};

const askOllama = (message, signal) => new Promise((resolve, reject) => {
    const body = message.body === undefined ? undefined : String(message.body);
    const request = http.request(ollamaUrl + message.path, {
        method: message.method || 'GET',
        signal,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, resolve);
    request.on('error', reject);
    request.end(body);
});

// Ollama clears pieces no model uses (left by a deleted model or a download cut off) only when it starts, and here
// it starts once. So after each delete the folder is tidied the same way, unless a download is running.
const tidyModels = async () => {
    if (pulls.size) return;
    const folder = modelsFolder();
    const used = new Set();
    // Any manifest that cannot be read stops the tidy, so no model's pieces are ever taken by mistake.
    const readManifests = async (dir) => {
        for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
            const place = path.join(dir, entry.name);
            if (entry.isDirectory()) await readManifests(place);
            else {
                const manifest = JSON.parse(await fs.promises.readFile(place, 'utf8'));
                for (const layer of [manifest.config, ...(manifest.layers || [])]) if (layer?.digest) used.add(layer.digest.replace(':', '-'));
            }
        }
    };
    if (!fs.existsSync(path.join(folder, 'manifests'))) return;
    await readManifests(path.join(folder, 'manifests'));
    const blobs = path.join(folder, 'blobs');
    let freed = 0;
    for (const name of await fs.promises.readdir(blobs).catch(() => [])) {
        if (used.has(name)) continue;
        const place = path.join(blobs, name);
        try {
            freed += (await fs.promises.stat(place)).size;
            await fs.promises.unlink(place);
        } catch {
            continue;
        }
    }
    if (freed) console.log(`Tidied the models folder: ${Math.round(freed / MB)} MB freed.`);
};

const pulls = new Map();

const answerRequest = async (message) => {
    let sent = 0;
    const reply = (part) => send({ id: message.id, n: sent += 1, ...part });
    if (typeof message.path !== 'string' || !message.path.startsWith('/api/') || message.via) return reply({ type: 'error', code: 'REFUSED' });
    const stop = new AbortController();
    running.set(message.id, stop);
    if (message.path === '/api/pull') pulls.set(message.id, true);
    let deleted = false;
    try {
        const answer = await askOllama(message, stop.signal);
        reply({ type: 'head', status: answer.statusCode, headers: { 'content-type': answer.headers['content-type'] || 'application/json' } });
        for await (const chunk of answer) reply({ type: 'chunk', data: Buffer.from(chunk).toString('base64') });
        reply({ type: 'end' });
        deleted = message.path === '/api/delete' && answer.statusCode === 200;
    } catch (error) {
        if (!stop.signal.aborted) reply({ type: 'error', code: 'OLLAMA_DOWN', message: error.message });
    } finally {
        running.delete(message.id);
        pulls.delete(message.id);
    }
    if (deleted) await tidyModels().catch((error) => console.error('The models folder could not be tidied:', error.message));
    return undefined;
};

const onMessage = async (text) => {
    heard = Date.now();
    let message;
    try {
        message = JSON.parse(text);
    } catch {
        return;
    }
    if (message.type === 'request') await answerRequest(message);
    else if (message.type === 'cancel') running.get(message.id)?.abort();
    else if (message.type === 'ask') {
        const answer = ANSWERS[message.what];
        if (answer) send({ id: message.id, type: 'answer', data: await answer() });
        else send({ id: message.id, type: 'error', code: 'REFUSED' });
    } else if (message.type === 'tools') send({ id: message.id, type: 'error', code: 'REFUSED' });
    else if (message.type === 'train' && message.action === 'state') {
        send({ type: 'train-state', data: { version: 2, kit: 'unsupported', detail: 'A rented computer does not train models yet.' } });
    }
};

const connect = () => {
    const current = new WebSocket(link.socket);
    socket = current;
    let again = false;
    const retry = () => {
        if (again) return;
        again = true;
        for (const stop of running.values()) stop.abort();
        running.clear();
        setTimeout(connect, RECONNECT_MS);
    };
    current.addEventListener('open', () => {
        heard = Date.now();
        current.send(JSON.stringify({ type: 'hello', deviceId: link.deviceId, key: link.key, resume: true }));
    });
    current.addEventListener('message', (event) => {
        onMessage(String(event.data)).catch((error) => console.error('A message could not be answered:', error.message));
    });
    current.addEventListener('close', (event) => {
        // The server no longer knows this computer: its rental has ended, so there is nothing left to do.
        if (event.code === 1008 || (event.code === 1000 && event.reason === 'Removed')) {
            console.log('Mollama has let this computer go.');
            process.exit(0);
        }
        retry();
    });
    current.addEventListener('error', retry);
};

setInterval(() => {
    if (socket?.readyState === 1 && heard && Date.now() - heard > QUIET_MS) socket.close();
}, 15000);

connect();
