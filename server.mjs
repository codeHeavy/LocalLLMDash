import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIG_PATH = path.join(__dirname, 'config.json');

const PORT = parseInt(process.env.DASHBOARD_PORT || '8088', 10);
const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';
const PLATFORM = os.platform(); // 'win32' | 'darwin' | 'linux'
const ARCH = os.arch();         // 'x64' | 'arm64'
const EXE_EXT = PLATFORM === 'win32' ? '.exe' : '';

// ---------------------------------------------------------------------------
// Portable default paths
// ---------------------------------------------------------------------------
function getDefaultModelDir() {
  if (PLATFORM === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'llama.cpp');
  }
  if (PLATFORM === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'llama.cpp');
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'llama.cpp');
}

function getDefaultBinDir() {
  return path.join(getDefaultModelDir(), 'bin');
}

const DEFAULT_CONFIG = {
  modelDir: getDefaultModelDir(),
  binDir: getDefaultBinDir(),
  hfToken: '',
  serverDefaults: {
    host: '127.0.0.1',
    port: 8033,
    ctxSize: 32768,
    device: '',
    splitMode: 'none',
    fit: 'on',
    fitTarget: 512,
    gpuLayers: 'auto',
    flashAttn: 'on',
    cacheTypeK: 'q8_0',
    cacheTypeV: 'q8_0',
    nCpuMoe: '',
    batchSize: 2048,
    ubatchSize: 512,
    parallel: 1,
    threads: '',
    reasoningBudget: 2048,
    noReasoningPreserve: true,
    jinja: true,
    extraArgs: ''
  }
};

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...DEFAULT_CONFIG,
        ...raw,
        serverDefaults: { ...DEFAULT_CONFIG.serverDefaults, ...(raw.serverDefaults || {}) }
      };
    }
  } catch {
    // ignore corrupt config and fall back to defaults
  }
  return structuredClone(DEFAULT_CONFIG);
}

let config = loadConfig();

async function saveConfig() {
  await fsp.writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
}

// ---------------------------------------------------------------------------
// State & SSE broadcast
// ---------------------------------------------------------------------------
const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

const serverState = {
  proc: null,
  status: 'stopped', // 'stopped' | 'starting' | 'running' | 'stopping' | 'error'
  model: null,
  modelPath: null,
  command: '',
  host: '127.0.0.1',
  port: 8033,
  startedAt: null,
  pid: null,
  lastError: null,
  metrics: {
    lastPromptTps: null,
    lastGenTps: null,
    lastPromptTokens: 0,
    lastGenTokens: 0,
    totalRequests: 0,
    updatedAt: null
  },
  logs: []
};

const MAX_LOGS = 400;
function pushLog(line, stream = 'stdout') {
  const entry = { ts: Date.now(), stream, line };
  serverState.logs.push(entry);
  if (serverState.logs.length > MAX_LOGS) {
    serverState.logs.splice(0, serverState.logs.length - MAX_LOGS);
  }
  broadcast('log', entry);
}

function getPublicServerState() {
  return {
    status: serverState.status,
    model: serverState.model,
    modelPath: serverState.modelPath,
    command: serverState.command,
    host: serverState.host,
    port: serverState.port,
    startedAt: serverState.startedAt,
    pid: serverState.pid,
    lastError: serverState.lastError,
    metrics: serverState.metrics
  };
}

function getRuntimeEnv(binPath) {
  const env = { ...process.env };
  const dir = path.dirname(binPath);
  if (PLATFORM === 'linux') {
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${dir}:${env.LD_LIBRARY_PATH}` : dir;
  } else if (PLATFORM === 'darwin') {
    env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH ? `${dir}:${env.DYLD_LIBRARY_PATH}` : dir;
  }
  return env;
}

// Active downloads map: id -> { id, label, files, currentFile, bytesDownloaded, totalBytes, speedBps, status, error, controller }
const downloads = new Map();

// Active llama.cpp install state
let installState = {
  status: 'idle', // 'idle' | 'downloading' | 'extracting' | 'done' | 'error'
  message: '',
  progress: 0,
  error: null
};

// ---------------------------------------------------------------------------
// Runtime / llama.cpp detection
// ---------------------------------------------------------------------------
async function findLlamaServer() {
  const exeName = `llama-server${EXE_EXT}`;
  const candidates = [
    path.join(config.binDir, exeName),
    path.join(getDefaultBinDir(), exeName)
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Fallback to PATH
  try {
    const cmd = PLATFORM === 'win32' ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(cmd, [exeName], { timeout: 3000 });
    const first = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch {
    // not found on PATH
  }
  return null;
}

async function getLlamaInfo() {
  const binPath = await findLlamaServer();
  if (!binPath) {
    return { installed: false, binPath: null, version: null, devices: [] };
  }

  let version = '';
  let devices = [];

  const env = getRuntimeEnv(binPath);
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], { timeout: 5000, env });
    const out = (stdout + '\n' + stderr).trim();
    const verLine = out.split(/\r?\n/).find(l => l.toLowerCase().includes('version:')) || out.split(/\r?\n/)[0] || '';
    version = verLine.replace(/^version:\s*/i, '').trim();
  } catch {
    // ignore
  }

  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--list-devices'], { timeout: 5000, env });
    const out = stdout + '\n' + stderr;
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s+([A-Za-z0-9]+):\s+(.+?)\s*\((\d+)\s*MiB(?:,\s*(\d+)\s*MiB free)?\)/);
      if (m) {
        devices.push({
          id: m[1],
          name: m[2].trim(),
          totalMiB: parseInt(m[3], 10),
          freeMiB: m[4] ? parseInt(m[4], 10) : null
        });
      }
    }
  } catch {
    // ignore
  }

  return { installed: true, binPath, version, devices };
}

// ---------------------------------------------------------------------------
// System & GPU telemetry (portable: NVIDIA / macOS Apple Silicon / CPU)
// ---------------------------------------------------------------------------
let prevCpuTimes = null;

function getCpuPercent() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const k of Object.keys(cpu.times)) total += cpu.times[k];
    idle += cpu.times.idle;
  }
  if (!prevCpuTimes) {
    prevCpuTimes = { idle, total };
    return 0;
  }
  const idleDiff = idle - prevCpuTimes.idle;
  const totalDiff = total - prevCpuTimes.total;
  prevCpuTimes = { idle, total };
  if (totalDiff <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100)));
}

async function getGpuTelemetry() {
  // Try NVIDIA first (Windows & Linux)
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu,power.draw,power.limit,driver_version', '--format=csv,noheader,nounits'],
      { timeout: 2500 }
    );
    const gpus = [];
    for (const line of stdout.trim().split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split(',').map(p => p.trim());
      if (parts.length >= 7) {
        gpus.push({
          vendor: 'nvidia',
          name: parts[0],
          memUsedMiB: parseFloat(parts[1]) || 0,
          memTotalMiB: parseFloat(parts[2]) || 0,
          utilPercent: parseFloat(parts[3]) || 0,
          tempC: parseFloat(parts[4]) || 0,
          powerW: parseFloat(parts[5]) || 0,
          powerLimitW: parseFloat(parts[6]) || 0,
          driver: parts[7] || ''
        });
      }
    }
    if (gpus.length > 0) return gpus;
  } catch {
    // nvidia-smi not available
  }

  // macOS Apple Silicon unified memory
  if (PLATFORM === 'darwin' && ARCH === 'arm64') {
    const totalMiB = Math.round(os.totalmem() / (1024 * 1024));
    const usedMiB = Math.round((os.totalmem() - os.freemem()) / (1024 * 1024));
    return [{
      vendor: 'apple',
      name: 'Apple Silicon (Metal Unified Memory)',
      memUsedMiB: usedMiB,
      memTotalMiB: totalMiB,
      utilPercent: null,
      tempC: null,
      powerW: null,
      powerLimitW: null,
      driver: 'Metal'
    }];
  }

  return [];
}

async function getCudaDriverVersion() {
  try {
    const { stdout } = await execFileAsync('nvidia-smi', [], { timeout: 2500 });
    const m = stdout.match(/CUDA(?: UMD)? Version:\s*(\d+\.\d+)/i);
    return m ? parseFloat(m[1]) : null;
  } catch {
    return null;
  }
}

async function getSystemStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const gpus = await getGpuTelemetry();

  return {
    platform: PLATFORM,
    arch: ARCH,
    hostname: os.hostname(),
    cpuModel: os.cpus()[0]?.model?.trim() || 'CPU',
    cpuCores: os.cpus().length,
    cpuPercent: getCpuPercent(),
    ramTotalBytes: totalMem,
    ramUsedBytes: usedMem,
    ramPercent: Math.round((usedMem / totalMem) * 100),
    gpus
  };
}

// ---------------------------------------------------------------------------
// Models management (list, add/import, delete)
// ---------------------------------------------------------------------------
async function listModels() {
  await fsp.mkdir(config.modelDir, { recursive: true });
  const entries = await fsp.readdir(config.modelDir, { withFileTypes: true });
  const ggufs = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.gguf'));

  const groups = new Map();
  const mmprojs = [];

  for (const entry of ggufs) {
    const fullPath = path.join(config.modelDir, entry.name);
    let stat;
    try {
      stat = await fsp.stat(fullPath);
    } catch {
      continue;
    }

    if (/mmproj/i.test(entry.name)) {
      mmprojs.push({
        name: entry.name,
        path: fullPath,
        sizeBytes: stat.size,
        modifiedAt: stat.mtimeMs
      });
      continue;
    }

    const shardMatch = entry.name.match(/^(.+)-(\d{5})-of-(\d{5})\.gguf$/i);
    const key = shardMatch ? shardMatch[1] : entry.name.replace(/\.gguf$/i, '');

    if (!groups.has(key)) {
      groups.set(key, {
        id: key,
        name: key,
        entryFile: fullPath,
        files: [],
        sizeBytes: 0,
        modifiedAt: stat.mtimeMs,
        shardCount: shardMatch ? parseInt(shardMatch[3], 10) : 1
      });
    }
    const g = groups.get(key);
    g.files.push({ name: entry.name, path: fullPath, sizeBytes: stat.size });
    g.sizeBytes += stat.size;
    if (stat.mtimeMs > g.modifiedAt) g.modifiedAt = stat.mtimeMs;
    // Prefer shard 00001 as entryFile
    if (shardMatch && shardMatch[2] === '00001') {
      g.entryFile = fullPath;
    }
  }

  const models = Array.from(groups.values())
    .map(g => {
      g.files.sort((a, b) => a.name.localeCompare(b.name));
      return g;
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);

  return { modelDir: config.modelDir, models, mmprojs };
}

// ---------------------------------------------------------------------------
// llama-server lifecycle management
// ---------------------------------------------------------------------------
function buildServerArgs(modelPath, opts) {
  const args = ['-m', modelPath];

  if (opts.jinja) args.push('--jinja');
  if (opts.device && opts.device !== 'auto') args.push('-dev', String(opts.device));
  if (opts.splitMode) args.push('-sm', String(opts.splitMode));

  if (opts.fit && opts.fit !== 'off') {
    args.push('-fit', 'on');
    if (opts.fitTarget !== '' && opts.fitTarget !== null && opts.fitTarget !== undefined) {
      args.push('-fitt', String(opts.fitTarget));
    }
  } else {
    args.push('-fit', 'off');
  }

  if (opts.gpuLayers && opts.gpuLayers !== 'auto') {
    args.push('-ngl', String(opts.gpuLayers));
  }
  if (opts.flashAttn) args.push('-fa', String(opts.flashAttn));
  if (opts.cacheTypeK) args.push('-ctk', String(opts.cacheTypeK));
  if (opts.cacheTypeV) args.push('-ctv', String(opts.cacheTypeV));
  if (opts.ctxSize !== '' && opts.ctxSize !== null && opts.ctxSize !== undefined) {
    args.push('-c', String(opts.ctxSize));
  }
  if (opts.nCpuMoe !== '' && opts.nCpuMoe !== null && opts.nCpuMoe !== undefined) {
    args.push('-ncmoe', String(opts.nCpuMoe));
  }
  if (opts.batchSize) args.push('-b', String(opts.batchSize));
  if (opts.ubatchSize) args.push('-ub', String(opts.ubatchSize));
  if (opts.parallel) args.push('-np', String(opts.parallel));
  if (opts.threads !== '' && opts.threads !== null && opts.threads !== undefined) {
    args.push('-t', String(opts.threads));
  }
  if (opts.reasoningBudget !== '' && opts.reasoningBudget !== null && opts.reasoningBudget !== undefined) {
    args.push('--reasoning-budget', String(opts.reasoningBudget));
  }
  if (opts.noReasoningPreserve) {
    args.push('--no-reasoning-preserve');
  }

  args.push('--host', String(opts.host || '127.0.0.1'));
  args.push('--port', String(opts.port || 8033));

  if (opts.extraArgs && String(opts.extraArgs).trim()) {
    const extra = String(opts.extraArgs).match(/(?:[^\s"]+|"[^"]*")+/g) || [];
    for (const token of extra) args.push(token.replace(/^"|"$/g, ''));
  }

  return args;
}

async function stopLlamaServer() {
  if (!serverState.proc) {
    serverState.status = 'stopped';
    broadcast('server', getPublicServerState());
    return;
  }

  serverState.status = 'stopping';
  broadcast('server', getPublicServerState());
  const proc = serverState.proc;

  await new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    proc.once('exit', finish);

    try {
      if (PLATFORM === 'win32') {
        execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], () => {});
      } else {
        proc.kill('SIGTERM');
      }
    } catch {
      finish();
    }

    setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish();
    }, 5000);
  });

  serverState.proc = null;
  serverState.pid = null;
  serverState.status = 'stopped';
  serverState.startedAt = null;
  pushLog('Server stopped.', 'system');
  broadcast('server', getPublicServerState());
}

async function startLlamaServer(modelPath, rawOpts) {
  const binPath = await findLlamaServer();
  if (!binPath) {
    throw new Error('llama-server binary not found. Install llama.cpp first.');
  }
  if (!modelPath || !fs.existsSync(modelPath)) {
    throw new Error(`Model file not found: ${modelPath}`);
  }

  if (serverState.proc) {
    await stopLlamaServer();
  }

  const opts = { ...config.serverDefaults, ...(rawOpts || {}) };
  const args = buildServerArgs(modelPath, opts);

  serverState.logs = [];
  serverState.status = 'starting';
  serverState.model = path.basename(modelPath, '.gguf');
  serverState.modelPath = modelPath;
  serverState.host = opts.host || '127.0.0.1';
  serverState.port = parseInt(opts.port || 8033, 10);
  serverState.startedAt = Date.now();
  serverState.lastError = null;
  serverState.metrics = {
    lastPromptTps: null,
    lastGenTps: null,
    lastPromptTokens: 0,
    lastGenTokens: 0,
    totalRequests: 0,
    updatedAt: null
  };
  serverState.command = `"${binPath}" ${args.map(a => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`;

  pushLog(`Launching: ${serverState.command}`, 'system');
  broadcast('server', getPublicServerState());

  const proc = spawn(binPath, args, {
    cwd: path.dirname(binPath),
    env: getRuntimeEnv(binPath),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  serverState.proc = proc;
  serverState.pid = proc.pid;
  broadcast('server', getPublicServerState());

  const parseTimingLine = (line) => {
    // prompt eval time = 1975.93 ms / 16 tokens (123.50 ms per token, 8.10 tokens per second)
    const pp = line.match(/prompt eval time\s*=\s*[\d.]+\s*ms\s*\/\s*(\d+)\s*tokens.*?([\d.]+)\s*tokens per second/i);
    if (pp) {
      serverState.metrics.lastPromptTokens = parseInt(pp[1], 10);
      serverState.metrics.lastPromptTps = parseFloat(pp[2]);
      serverState.metrics.updatedAt = Date.now();
      broadcast('server', getPublicServerState());
      return;
    }
    // eval time = 2414.38 ms / 32 tokens (77.88 ms per token, 12.84 tokens per second)
    const tg = line.match(/(?<!prompt )eval time\s*=\s*[\d.]+\s*ms\s*\/\s*(\d+)\s*tokens.*?([\d.]+)\s*tokens per second/i);
    if (tg) {
      serverState.metrics.lastGenTokens = parseInt(tg[1], 10);
      serverState.metrics.lastGenTps = parseFloat(tg[2]);
      serverState.metrics.totalRequests += 1;
      serverState.metrics.updatedAt = Date.now();
      broadcast('server', getPublicServerState());
    }
  };

  const handleChunk = (streamName) => {
    let buf = '';
    return (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line) continue;
        pushLog(line, streamName);
        parseTimingLine(line);
        if (serverState.status === 'starting' && /listening on http/i.test(line)) {
          serverState.status = 'running';
          broadcast('server', getPublicServerState());
        }
      }
    };
  };

  proc.stdout.on('data', handleChunk('stdout'));
  proc.stderr.on('data', handleChunk('stderr'));

  proc.on('error', (err) => {
    serverState.lastError = err.message;
    serverState.status = 'error';
    serverState.proc = null;
    serverState.pid = null;
    pushLog(`Process error: ${err.message}`, 'stderr');
    broadcast('server', getPublicServerState());
  });

  proc.on('exit', (code, signal) => {
    const wasStopping = serverState.status === 'stopping';
    serverState.proc = null;
    serverState.pid = null;
    if (!wasStopping && code !== 0 && code !== null) {
      serverState.status = 'error';
      serverState.lastError = `Exited with code ${code}`;
      pushLog(`llama-server exited unexpectedly (code ${code}, signal ${signal || 'none'})`, 'stderr');
    } else {
      serverState.status = 'stopped';
      pushLog(`llama-server exited (code ${code ?? 0})`, 'system');
    }
    broadcast('server', getPublicServerState());
  });

  // Also poll /health in case log format changes
  const checkHealth = async () => {
    if (serverState.proc !== proc || serverState.status !== 'starting') return;
    try {
      const r = await fetch(`http://${serverState.host}:${serverState.port}/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        const j = await r.json();
        if (j.status === 'ok') {
          serverState.status = 'running';
          broadcast('server', getPublicServerState());
          return;
        }
      }
    } catch {
      // still loading
    }
    if (serverState.proc === proc && serverState.status === 'starting') {
      setTimeout(checkHealth, 1500);
    }
  };
  setTimeout(checkHealth, 1500);

  return getPublicServerState();
}

// ---------------------------------------------------------------------------
// Hugging Face inspector & streaming resumable downloader
// ---------------------------------------------------------------------------
function parseHFInput(raw) {
  const s = String(raw || '').trim().split(/[?#]/)[0]
    .replace(/^https?:\/\/(www\.)?huggingface\.co\//i, '')
    .replace(/\/+$/, '');

  const fileMatch = s.match(/^([^/]+\/[^/]+)\/(blob|resolve)\/([^/]+)\/(.+)$/);
  if (fileMatch) {
    return { repo: fileMatch[1], branch: fileMatch[3], filePath: fileMatch[4], quantFilter: '' };
  }
  const quantMatch = s.match(/^([^/]+\/[^/:]+):(.+)$/);
  if (quantMatch) {
    return { repo: quantMatch[1], branch: 'main', filePath: '', quantFilter: quantMatch[2] };
  }
  const repoMatch = s.match(/^([^/]+\/[^/]+)/);
  if (repoMatch) {
    return { repo: repoMatch[1], branch: 'main', filePath: '', quantFilter: '' };
  }
  return null;
}

function normalizedModelFilename(repo, remotePath) {
  const prefix = repo.replace(/\//g, '_');
  const leaf = path.posix.basename(remotePath);
  if (leaf.startsWith(prefix + '_')) return leaf;
  return `${prefix}_${leaf}`;
}

function hfHeaders() {
  const h = { 'User-Agent': 'local-llm-dashboard/1.0' };
  const token = config.hfToken || process.env.HF_TOKEN;
  if (token) h['Authorization'] = `Bearer ${token}`;
  return h;
}

async function inspectHuggingFace(rawUrl) {
  const parsed = parseHFInput(rawUrl);
  if (!parsed) throw new Error('Invalid Hugging Face URL or repo (expected e.g. https://huggingface.co/org/repo)');

  if (parsed.filePath) {
    const outName = normalizedModelFilename(parsed.repo, parsed.filePath);
    const encoded = parsed.filePath.split('/').map(encodeURIComponent).join('/');
    const headUrl = `https://huggingface.co/${parsed.repo}/resolve/${parsed.branch}/${encoded}`;
    let sizeBytes = 0;
    try {
      const r = await fetch(headUrl, { method: 'HEAD', headers: hfHeaders(), redirect: 'follow' });
      sizeBytes = parseInt(r.headers.get('content-length') || '0', 10) || 0;
    } catch {
      // ignore
    }
    return {
      repo: parsed.repo,
      branch: parsed.branch,
      directFile: true,
      models: [{
        key: path.posix.basename(parsed.filePath, '.gguf'),
        files: [parsed.filePath],
        totalBytes: sizeBytes,
        outputNames: [outName]
      }],
      mmprojs: []
    };
  }

  const apiUrl = `https://huggingface.co/api/models/${parsed.repo}/tree/${parsed.branch}?recursive=true`;
  const resp = await fetch(apiUrl, { headers: hfHeaders() });
  if (!resp.ok) {
    throw new Error(`Hugging Face API returned ${resp.status} ${resp.statusText}. Check the repo URL or add an HF Token for gated models.`);
  }
  const items = await resp.json();
  const ggufs = items.filter(i => i.type === 'file' && i.path && i.path.toLowerCase().endsWith('.gguf'));
  if (ggufs.length === 0) {
    throw new Error(`No .gguf files found in ${parsed.repo}.`);
  }

  const mmprojs = [];
  const groups = new Map();

  for (const f of ggufs) {
    const size = (f.lfs && f.lfs.size) ? Number(f.lfs.size) : Number(f.size || 0);
    const leaf = path.posix.basename(f.path);
    if (/mmproj/i.test(leaf)) {
      mmprojs.push({
        name: leaf,
        path: f.path,
        sizeBytes: size,
        outputName: normalizedModelFilename(parsed.repo, f.path)
      });
      continue;
    }
    const shard = leaf.match(/^(.+)-\d{5}-of-\d{5}\.gguf$/i);
    const key = shard ? shard[1] : leaf.replace(/\.gguf$/i, '');
    if (!groups.has(key)) {
      groups.set(key, { key, files: [], totalBytes: 0, outputNames: [] });
    }
    const g = groups.get(key);
    g.files.push(f.path);
    g.outputNames.push(normalizedModelFilename(parsed.repo, f.path));
    g.totalBytes += size;
  }

  let models = Array.from(groups.values())
    .map(g => {
      g.files.sort();
      g.outputNames.sort();
      return g;
    })
    .sort((a, b) => a.totalBytes - b.totalBytes);

  if (parsed.quantFilter) {
    const q = parsed.quantFilter.toLowerCase();
    const filtered = models.filter(m => m.key.toLowerCase().includes(q));
    if (filtered.length > 0) models = filtered;
  }

  return { repo: parsed.repo, branch: parsed.branch, directFile: false, models, mmprojs };
}

function serializeDownloads() {
  return Array.from(downloads.values()).map(d => ({
    id: d.id,
    label: d.label,
    repo: d.repo,
    currentFile: d.currentFile,
    fileIndex: d.fileIndex,
    fileCount: d.files.length,
    bytesDownloaded: d.bytesDownloaded,
    totalBytes: d.totalBytes,
    speedBps: d.speedBps,
    status: d.status,
    error: d.error
  }));
}

async function downloadFileWithResume(url, destPath, headers, signal, onProgress) {
  const partPath = `${destPath}.part`;
  let existingBytes = 0;
  if (fs.existsSync(partPath)) {
    existingBytes = fs.statSync(partPath).size;
  }

  const reqHeaders = { ...headers };
  if (existingBytes > 0) {
    reqHeaders['Range'] = `bytes=${existingBytes}-`;
  }

  const resp = await fetch(url, { headers: reqHeaders, redirect: 'follow', signal });
  if (resp.status === 416 && existingBytes > 0) {
    await fsp.rename(partPath, destPath);
    onProgress(existingBytes, existingBytes);
    return;
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
  }

  const isPartial = resp.status === 206;
  const startOffset = isPartial ? existingBytes : 0;
  const contentLen = parseInt(resp.headers.get('content-length') || '0', 10) || 0;
  const fileTotal = startOffset + contentLen;

  const writeStream = fs.createWriteStream(partPath, { flags: isPartial ? 'a' : 'w' });
  const nodeStream = Readable.fromWeb(resp.body);
  let received = startOffset;

  await new Promise((resolve, reject) => {
    const onAbort = () => {
      nodeStream.destroy(new Error('Cancelled'));
      writeStream.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    nodeStream.on('data', (chunk) => {
      received += chunk.length;
      onProgress(received, fileTotal);
    });
    nodeStream.on('error', reject);
    writeStream.on('error', reject);
    writeStream.on('finish', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
    nodeStream.pipe(writeStream);
  });

  await fsp.rename(partPath, destPath);
}

function startHFDownload({ repo, branch = 'main', files, label, totalBytes = 0 }) {
  const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const controller = new AbortController();
  const dl = {
    id,
    label: label || repo,
    repo,
    branch,
    files,
    currentFile: '',
    fileIndex: 0,
    bytesDownloaded: 0,
    totalBytes: totalBytes || 0,
    speedBps: 0,
    status: 'downloading',
    error: null,
    controller
  };
  downloads.set(id, dl);
  broadcast('downloads', serializeDownloads());

  (async () => {
    try {
      await fsp.mkdir(config.modelDir, { recursive: true });
      let completedBytesBeforeFile = 0;
      let lastTick = Date.now();
      let lastBytes = 0;

      for (let i = 0; i < files.length; i++) {
        dl.fileIndex = i + 1;
        const remotePath = files[i];
        const outName = normalizedModelFilename(repo, remotePath);
        const outPath = path.join(config.modelDir, outName);
        dl.currentFile = outName;

        if (fs.existsSync(outPath)) {
          const st = await fsp.stat(outPath);
          completedBytesBeforeFile += st.size;
          dl.bytesDownloaded = completedBytesBeforeFile;
          broadcast('downloads', serializeDownloads());
          continue;
        }

        const encoded = remotePath.split('/').map(encodeURIComponent).join('/');
        const url = `https://huggingface.co/${repo}/resolve/${branch}/${encoded}`;

        let fileFinalSize = 0;
        await downloadFileWithResume(url, outPath, hfHeaders(), controller.signal, (fileBytes, fileTotal) => {
          fileFinalSize = fileTotal || fileBytes;
          const overall = completedBytesBeforeFile + fileBytes;
          dl.bytesDownloaded = overall;
          if (dl.totalBytes < overall) dl.totalBytes = overall;

          const now = Date.now();
          if (now - lastTick >= 400) {
            dl.speedBps = Math.round(((overall - lastBytes) / (now - lastTick)) * 1000);
            lastTick = now;
            lastBytes = overall;
            broadcast('downloads', serializeDownloads());
          }
        });

        completedBytesBeforeFile += fileFinalSize;
        dl.bytesDownloaded = completedBytesBeforeFile;
        broadcast('downloads', serializeDownloads());
      }

      dl.status = 'done';
      dl.speedBps = 0;
      broadcast('downloads', serializeDownloads());
      broadcast('models', await listModels());
    } catch (err) {
      dl.status = controller.signal.aborted ? 'cancelled' : 'error';
      dl.error = controller.signal.aborted ? 'Cancelled by user' : err.message;
      dl.speedBps = 0;
      broadcast('downloads', serializeDownloads());
    }
  })();

  return dl;
}

// ---------------------------------------------------------------------------
// Portable llama.cpp auto-installer (Windows / macOS / Linux)
// ---------------------------------------------------------------------------
async function getInstallRecommendations() {
  const cudaVer = await getCudaDriverVersion();
  const options = [];

  if (PLATFORM === 'win32') {
    if (cudaVer !== null) {
      if (cudaVer >= 13.5) {
        options.push({ id: 'win-cuda-13.5', label: `Windows CUDA 13.5 (${ARCH}) — Recommended`, recommended: true, pattern: `bin-win-cuda-13\\.5-${ARCH}\\.zip$`, cudartPattern: `cudart-llama-bin-win-cuda-13\\.5-${ARCH}\\.zip$` });
      }
      options.push({ id: 'win-cuda-12.4', label: `Windows CUDA 12.4 (${ARCH})${cudaVer < 13.5 ? ' — Recommended for your driver' : ''}`, recommended: cudaVer < 13.5, pattern: `bin-win-cuda-12\\.4-x64\\.zip$`, cudartPattern: `cudart-llama-bin-win-cuda-12\\.4-x64\\.zip$` });
    }
    options.push({ id: 'win-vulkan', label: `Windows Vulkan (${ARCH}) — NVIDIA/AMD/Intel`, recommended: cudaVer === null, pattern: `bin-win-vulkan-${ARCH}\\.zip$` });
    options.push({ id: 'win-cpu', label: `Windows CPU Only (${ARCH})`, recommended: false, pattern: `bin-win-cpu-${ARCH}\\.zip$` });
  } else if (PLATFORM === 'darwin') {
    options.push({ id: 'macos-arm64', label: 'macOS Apple Silicon (Metal, arm64) — Recommended', recommended: ARCH === 'arm64', pattern: `bin-macos-arm64\\.tar\\.gz$` });
    options.push({ id: 'macos-x64', label: 'macOS Intel (x64)', recommended: ARCH === 'x64', pattern: `bin-macos-x64\\.tar\\.gz$` });
  } else {
    if (cudaVer !== null) {
      if (cudaVer >= 13.5) {
        options.push({ id: 'linux-cuda-13.5', label: `Linux CUDA 13.5 (${ARCH}) — Recommended`, recommended: true, pattern: `bin-ubuntu-cuda-13\\.5-${ARCH}\\.tar\\.gz$`, cudartPattern: `cudart-llama-.*-bin-ubuntu-cuda-13\\.5-${ARCH}\\.tar\\.gz$` });
      }
      options.push({ id: 'linux-cuda-12.8', label: `Linux CUDA 12.8 (x64)${cudaVer < 13.5 ? ' — Recommended for your driver' : ''}`, recommended: cudaVer < 13.5, pattern: `bin-ubuntu-cuda-12\\.8-x64\\.tar\\.gz$`, cudartPattern: `cudart-llama-.*-bin-ubuntu-cuda-12\\.8-x64\\.tar\\.gz$` });
    }
    options.push({ id: 'linux-vulkan', label: `Linux Vulkan (${ARCH})`, recommended: cudaVer === null, pattern: `bin-ubuntu-vulkan-${ARCH}\\.tar\\.gz$` });
    options.push({ id: 'linux-cpu', label: `Linux CPU (${ARCH})`, recommended: false, pattern: `bin-ubuntu-${ARCH}\\.tar\\.gz$` });
  }

  return { platform: PLATFORM, arch: ARCH, cudaDriverVersion: cudaVer, binDir: config.binDir, options };
}

async function extractArchive(archivePath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  // Windows 10/11, macOS, and Linux all ship with `tar` supporting both .zip and .tar.gz!
  const tarCmd = PLATFORM === 'win32' ? 'tar.exe' : 'tar';
  await execFileAsync(tarCmd, ['-xf', archivePath, '-C', destDir], { timeout: 180000 });
}

async function flattenBinDirIfNested(destDir) {
  const exeName = `llama-server${EXE_EXT}`;
  if (fs.existsSync(path.join(destDir, exeName))) return;
  // Some tar.gz archives wrap files in a single top-level folder like build/bin/
  const walk = async (dir, depth = 0) => {
    if (depth > 3) return null;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile() && e.name === exeName) return dir;
      if (e.isDirectory()) {
        const found = await walk(full, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  const foundDir = await walk(destDir);
  if (foundDir && foundDir !== destDir) {
    const files = await fsp.readdir(foundDir);
    for (const f of files) {
      await fsp.rename(path.join(foundDir, f), path.join(destDir, f)).catch(() => {});
    }
  }
}

async function installLlamaCpp(optionId) {
  if (installState.status === 'downloading' || installState.status === 'extracting') {
    throw new Error('An installation is already in progress.');
  }

  const rec = await getInstallRecommendations();
  const chosen = rec.options.find(o => o.id === optionId) || rec.options.find(o => o.recommended) || rec.options[0];
  if (!chosen) throw new Error('No matching llama.cpp build option found for this platform.');

  installState = { status: 'downloading', message: 'Fetching latest llama.cpp release from GitHub...', progress: 5, error: null };
  broadcast('install', installState);

  (async () => {
    const tmpDir = path.join(os.tmpdir(), `llama-install-${Date.now()}`);
    try {
      if (serverState.proc) {
        await stopLlamaServer();
      }

      const relResp = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5', {
        headers: { 'User-Agent': 'local-llm-dashboard/1.0' }
      });
      if (!relResp.ok) throw new Error(`GitHub API error: ${relResp.status}`);
      const releases = await relResp.json();

      const mainRe = new RegExp(chosen.pattern, 'i');
      const cudartRe = chosen.cudartPattern ? new RegExp(chosen.cudartPattern, 'i') : null;

      let mainAsset = null;
      let cudartAsset = null;
      let releaseTag = '';

      for (const rel of releases) {
        const assets = rel.assets || [];
        const foundMain = assets.find(a => mainRe.test(a.name));
        if (foundMain) {
          mainAsset = foundMain;
          cudartAsset = cudartRe ? assets.find(a => cudartRe.test(a.name)) : null;
          releaseTag = rel.tag_name;
          break;
        }
      }

      if (!mainAsset) {
        throw new Error(`Could not find release asset matching ${chosen.id} in recent ggml-org/llama.cpp releases.`);
      }

      await fsp.mkdir(tmpDir, { recursive: true });
      const downloadsList = cudartAsset ? [mainAsset, cudartAsset] : [mainAsset];
      const downloadedPaths = [];

      for (let i = 0; i < downloadsList.length; i++) {
        const asset = downloadsList[i];
        const outFile = path.join(tmpDir, asset.name);
        installState.message = `Downloading ${asset.name} (${releaseTag})...`;
        broadcast('install', installState);

        await downloadFileWithResume(asset.browser_download_url, outFile, { 'User-Agent': 'local-llm-dashboard/1.0' }, null, (got, total) => {
          const base = i === 0 ? 10 : 50;
          const span = downloadsList.length === 2 ? 40 : 75;
          const pct = total > 0 ? Math.round(base + (got / total) * span) : base;
          if (pct !== installState.progress) {
            installState.progress = pct;
            broadcast('install', installState);
          }
        });
        downloadedPaths.push(outFile);
      }

      installState = { status: 'extracting', message: `Extracting to ${config.binDir}...`, progress: 90, error: null };
      broadcast('install', installState);

      await fsp.mkdir(config.binDir, { recursive: true });
      for (const archive of downloadedPaths) {
        await extractArchive(archive, config.binDir);
      }
      await flattenBinDirIfNested(config.binDir);

      // Ensure executable bit on macOS/Linux and clear macOS quarantine flag
      if (PLATFORM !== 'win32') {
        const srvBin = path.join(config.binDir, 'llama-server');
        if (fs.existsSync(srvBin)) await fsp.chmod(srvBin, 0o755);
      }
      if (PLATFORM === 'darwin') {
        await execFileAsync('xattr', ['-dr', 'com.apple.quarantine', config.binDir]).catch(() => {});
      }

      const info = await getLlamaInfo();
      installState = {
        status: 'done',
        message: `Installed llama.cpp ${releaseTag} (${chosen.id}) to ${config.binDir}`,
        progress: 100,
        error: null
      };
      broadcast('install', installState);
      broadcast('runtime', info);
    } catch (err) {
      installState = { status: 'error', message: err.message, progress: 0, error: err.message };
      broadcast('install', installState);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  })();

  return installState;
}

// ---------------------------------------------------------------------------
// HTTP Helpers & Router
// ---------------------------------------------------------------------------
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString('utf8');
      if (body.length > 2 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const safePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!safePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await fsp.readFile(safePath);
    const ext = path.extname(safePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    // SSE stream
    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      sseClients.add(res);
      res.write(`event: server\ndata: ${JSON.stringify(getPublicServerState())}\n\n`);
      res.write(`event: downloads\ndata: ${JSON.stringify(serializeDownloads())}\n\n`);
      res.write(`event: install\ndata: ${JSON.stringify(installState)}\n\n`);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // Bootstrap state
    if (pathname === '/api/state' && req.method === 'GET') {
      const [runtime, modelsData, stats, installRecs] = await Promise.all([
        getLlamaInfo(),
        listModels(),
        getSystemStats(),
        getInstallRecommendations()
      ]);
      return sendJson(res, 200, {
        config: { ...config, hfToken: config.hfToken ? '••••••••' : '', hasHfToken: Boolean(config.hfToken || process.env.HF_TOKEN) },
        runtime,
        models: modelsData,
        server: getPublicServerState(),
        logs: serverState.logs,
        downloads: serializeDownloads(),
        install: installState,
        installRecs,
        stats
      });
    }

    if (pathname === '/api/stats' && req.method === 'GET') {
      return sendJson(res, 200, await getSystemStats());
    }

    if (pathname === '/api/models' && req.method === 'GET') {
      return sendJson(res, 200, await listModels());
    }

    // Import/add existing local .gguf file into managed modelDir
    if (pathname === '/api/models/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const src = String(body.sourcePath || '').trim().replace(/^"|"$/g, '');
      const move = Boolean(body.move);
      if (!src || !fs.existsSync(src)) {
        return sendJson(res, 400, { error: 'Source file does not exist.' });
      }
      if (!src.toLowerCase().endsWith('.gguf')) {
        return sendJson(res, 400, { error: 'File must end with .gguf' });
      }
      await fsp.mkdir(config.modelDir, { recursive: true });
      const destName = (body.customName ? String(body.customName).trim() : path.basename(src));
      const finalName = destName.toLowerCase().endsWith('.gguf') ? destName : `${destName}.gguf`;
      const destPath = path.join(config.modelDir, finalName);
      if (path.resolve(src) === path.resolve(destPath)) {
        return sendJson(res, 400, { error: 'File is already in the models folder.' });
      }
      if (move) {
        await fsp.rename(src, destPath).catch(async () => {
          await fsp.copyFile(src, destPath);
          await fsp.unlink(src);
        });
      } else {
        await fsp.copyFile(src, destPath);
      }
      const updated = await listModels();
      broadcast('models', updated);
      return sendJson(res, 200, { ok: true, destPath, models: updated });
    }

    // Delete model (all shards) or mmproj
    if (pathname === '/api/models/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const files = Array.isArray(body.files) ? body.files : [];
      if (files.length === 0) return sendJson(res, 400, { error: 'No files specified.' });

      const resolvedModelDir = path.resolve(config.modelDir);
      for (const f of files) {
        const resolved = path.resolve(String(f));
        if (!resolved.startsWith(resolvedModelDir)) {
          return sendJson(res, 403, { error: 'Refusing to delete file outside models folder.' });
        }
        if (serverState.modelPath && path.resolve(serverState.modelPath) === resolved && serverState.proc) {
          await stopLlamaServer();
        }
        if (fs.existsSync(resolved)) {
          await fsp.unlink(resolved);
        }
      }
      const updated = await listModels();
      broadcast('models', updated);
      return sendJson(res, 200, { ok: true, models: updated });
    }

    // Start / Stop llama-server
    if (pathname === '/api/server/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.saveDefaults && body.options) {
        config.serverDefaults = { ...config.serverDefaults, ...body.options };
        await saveConfig();
      }
      const state = await startLlamaServer(body.modelPath, body.options);
      return sendJson(res, 200, state);
    }

    if (pathname === '/api/server/stop' && req.method === 'POST') {
      await stopLlamaServer();
      return sendJson(res, 200, getPublicServerState());
    }

    // Quick test chat proxy to running llama-server
    if (pathname === '/api/server/test' && req.method === 'POST') {
      if (serverState.status !== 'running') {
        return sendJson(res, 400, { error: 'Server is not running.' });
      }
      const body = await readJsonBody(req);
      const prompt = String(body.prompt || 'Say hello in one short sentence.');
      const r = await fetch(`http://${serverState.host}:${serverState.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'local',
          messages: [{ role: 'user', content: prompt }],
          max_tokens: parseInt(body.maxTokens || 256, 10),
          temperature: 0.7
        })
      });
      const data = await r.json();
      return sendJson(res, r.status, data);
    }

    // Hugging Face inspect & download
    if (pathname === '/api/hf/inspect' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const info = await inspectHuggingFace(body.url);
      return sendJson(res, 200, info);
    }

    if (pathname === '/api/hf/download' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.repo || !Array.isArray(body.files) || body.files.length === 0) {
        return sendJson(res, 400, { error: 'Missing repo or files to download.' });
      }
      const dl = startHFDownload(body);
      return sendJson(res, 200, { id: dl.id });
    }

    if (pathname === '/api/hf/cancel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const dl = downloads.get(body.id);
      if (dl && dl.status === 'downloading') {
        dl.controller.abort();
      }
      return sendJson(res, 200, { ok: true });
    }

    // Install / update llama.cpp
    if (pathname === '/api/runtime/install' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const st = await installLlamaCpp(body.optionId);
      return sendJson(res, 200, st);
    }

    if (pathname === '/api/runtime/refresh' && req.method === 'GET') {
      const info = await getLlamaInfo();
      broadcast('runtime', info);
      return sendJson(res, 200, info);
    }

    // Save config (modelDir, binDir, hfToken, serverDefaults)
    if (pathname === '/api/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.modelDir) config.modelDir = String(body.modelDir).trim();
      if (body.binDir) config.binDir = String(body.binDir).trim();
      if (typeof body.hfToken === 'string' && body.hfToken !== '••••••••') {
        config.hfToken = body.hfToken.trim();
      }
      if (body.serverDefaults) {
        config.serverDefaults = { ...config.serverDefaults, ...body.serverDefaults };
      }
      await saveConfig();
      const [runtime, modelsData] = await Promise.all([getLlamaInfo(), listModels()]);
      broadcast('runtime', runtime);
      broadcast('models', modelsData);
      return sendJson(res, 200, { ok: true, runtime, models: modelsData });
    }

    // Static assets
    if (req.method === 'GET') {
      return await serveStatic(res, pathname);
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    sendJson(res, 500, { error: err.message || String(err) });
  }
});

// Broadcast system stats every 2 seconds when clients are connected
setInterval(async () => {
  if (sseClients.size === 0) return;
  try {
    const stats = await getSystemStats();
    broadcast('stats', stats);
  } catch {
    // ignore
  }
}, 2000);

// Clean shutdown
const shutdown = async () => {
  await stopLlamaServer();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, HOST, () => {
  console.log(`\n  Local LLM Dashboard running at http://${HOST}:${PORT}`);
  console.log(`  Platform: ${PLATFORM} (${ARCH}) | Models dir: ${config.modelDir}\n`);
});
