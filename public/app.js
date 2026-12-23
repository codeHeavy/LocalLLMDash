const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  runtime: null,
  models: [],
  mmprojs: [],
  modelDir: '',
  server: null,
  stats: null,
  downloads: [],
  install: null,
  installRecs: null,
  selectedModelId: null,
  hfInspect: null
};

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
function fmtGB(bytes) {
  return `${(bytes / (1024 ** 3)).toFixed(2)} GB`;
}

function fmtSpeed(bps) {
  if (!bps) return '--';
  if (bps >= 1024 ** 2) return `${(bps / (1024 ** 2)).toFixed(1)} MB/s`;
  return `${(bps / 1024).toFixed(0)} KB/s`;
}

function getGpuTotalBytes() {
  const gpu = state.stats?.gpus?.[0];
  if (gpu && gpu.memTotalMiB > 0) return gpu.memTotalMiB * 1024 * 1024;
  const dev = state.runtime?.devices?.[0];
  if (dev && dev.totalMiB > 0) return dev.totalMiB * 1024 * 1024;
  return 0;
}

function getVramFitBadge(sizeBytes) {
  const vram = getGpuTotalBytes();
  if (!vram) return { text: fmtGB(sizeBytes), cls: 'pill-muted' };
  const ratio = sizeBytes / vram;
  if (ratio <= 0.78) return { text: 'Fits GPU VRAM', cls: 'pill-green' };
  if (ratio <= 0.96) return { text: 'Tight on VRAM', cls: 'pill-amber' };
  return { text: 'Partial CPU / MoE', cls: 'pill-blue' };
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------
function switchTab(name) {
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${name}`));
}

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
$('navRuntimeBtn').addEventListener('click', () => switchTab('runtime'));
$('bannerInstallBtn').addEventListener('click', () => switchTab('runtime'));

// ---------------------------------------------------------------------------
// Options form <-> object
// ---------------------------------------------------------------------------
function readOptionsFromForm() {
  return {
    device: $('optDevice').value,
    ctxSize: parseInt($('optCtxSize').value, 10) || 32768,
    flashAttn: $('optFlashAttn').value,
    fit: $('optFit').value,
    fitTarget: $('optFitTarget').value === '' ? '' : parseInt($('optFitTarget').value, 10),
    cacheTypeK: $('optCacheK').value,
    cacheTypeV: $('optCacheV').value,
    gpuLayers: $('optGpuLayers').value.trim() || 'auto',
    nCpuMoe: $('optNCpuMoe').value === '' ? '' : parseInt($('optNCpuMoe').value, 10),
    splitMode: $('optSplitMode').value,
    batchSize: parseInt($('optBatch').value, 10) || 2048,
    ubatchSize: parseInt($('optUbatch').value, 10) || 512,
    parallel: parseInt($('optParallel').value, 10) || 1,
    threads: $('optThreads').value === '' ? '' : parseInt($('optThreads').value, 10),
    reasoningBudget: $('optReasoningBudget').value === '' ? '' : parseInt($('optReasoningBudget').value, 10),
    noReasoningPreserve: $('optNoReasoningPreserve').checked,
    host: $('optHost').value.trim() || '127.0.0.1',
    port: parseInt($('optPort').value, 10) || 8033,
    jinja: $('optJinja').checked,
    extraArgs: $('optExtraArgs').value.trim()
  };
}

function writeOptionsToForm(o) {
  if (!o) return;
  if (o.device && Array.from($('optDevice').options).some(opt => opt.value === o.device)) {
    $('optDevice').value = o.device;
  } else if (state.runtime?.devices?.length) {
    // Auto-select CUDA0 or Metal0 if present
    const preferred = state.runtime.devices.find(d => /^(CUDA|MTL|Metal)/i.test(d.id)) || state.runtime.devices[0];
    $('optDevice').value = preferred ? preferred.id : 'auto';
  }
  $('optCtxSize').value = o.ctxSize ?? 32768;
  $('optFlashAttn').value = o.flashAttn ?? 'on';
  $('optFit').value = o.fit ?? 'on';
  $('optFitTarget').value = o.fitTarget ?? 512;
  $('optCacheK').value = o.cacheTypeK ?? 'q8_0';
  $('optCacheV').value = o.cacheTypeV ?? 'q8_0';
  $('optGpuLayers').value = o.gpuLayers ?? 'auto';
  $('optNCpuMoe').value = o.nCpuMoe ?? '';
  $('optSplitMode').value = o.splitMode ?? 'none';
  $('optBatch').value = o.batchSize ?? 2048;
  $('optUbatch').value = o.ubatchSize ?? 512;
  $('optParallel').value = o.parallel ?? 1;
  $('optThreads').value = o.threads ?? '';
  $('optReasoningBudget').value = o.reasoningBudget ?? 2048;
  $('optNoReasoningPreserve').checked = o.noReasoningPreserve !== false;
  $('optHost').value = o.host ?? '127.0.0.1';
  $('optPort').value = o.port ?? 8033;
  $('optJinja').checked = o.jinja !== false;
  $('optExtraArgs').value = o.extraArgs ?? '';
  updateCommandPreview();
}

function getSelectedModel() {
  return state.models.find(m => m.id === state.selectedModelId) || null;
}

function updateCommandPreview() {
  const m = getSelectedModel();
  if (!m) {
    $('cmdPreview').textContent = 'Select a model on the left to preview the launch command.';
    return;
  }
  const o = readOptionsFromForm();
  const bin = state.runtime?.binPath || 'llama-server';
  const parts = [`"${bin}"`, '-m', `"${m.entryFile}"`];
  if (o.jinja) parts.push('--jinja');
  if (o.device && o.device !== 'auto') parts.push('-dev', o.device);
  if (o.splitMode) parts.push('-sm', o.splitMode);
  if (o.fit === 'on') {
    parts.push('-fit', 'on');
    if (o.fitTarget !== '') parts.push('-fitt', String(o.fitTarget));
  } else {
    parts.push('-fit', 'off');
  }
  if (o.gpuLayers && o.gpuLayers !== 'auto') parts.push('-ngl', o.gpuLayers);
  if (o.flashAttn) parts.push('-fa', o.flashAttn);
  if (o.cacheTypeK) parts.push('-ctk', o.cacheTypeK);
  if (o.cacheTypeV) parts.push('-ctv', o.cacheTypeV);
  if (o.ctxSize) parts.push('-c', String(o.ctxSize));
  if (o.nCpuMoe !== '') parts.push('-ncmoe', String(o.nCpuMoe));
  if (o.batchSize) parts.push('-b', String(o.batchSize));
  if (o.ubatchSize) parts.push('-ub', String(o.ubatchSize));
  if (o.parallel) parts.push('-np', String(o.parallel));
  if (o.threads !== '') parts.push('-t', String(o.threads));
  if (o.reasoningBudget !== '') parts.push('--reasoning-budget', String(o.reasoningBudget));
  if (o.noReasoningPreserve) parts.push('--no-reasoning-preserve');
  parts.push('--host', o.host, '--port', String(o.port));
  if (o.extraArgs) parts.push(o.extraArgs);
  $('cmdPreview').textContent = parts.join(' ');
}

document.querySelectorAll('#tab-models input, #tab-models select').forEach(el => {
  el.addEventListener('input', updateCommandPreview);
  el.addEventListener('change', updateCommandPreview);
});

// Presets
$('presetFastBtn').addEventListener('click', () => {
  const preferred = state.runtime?.devices?.find(d => /^(CUDA|MTL|Metal)/i.test(d.id))?.id || 'auto';
  writeOptionsToForm({
    ...readOptionsFromForm(),
    device: preferred,
    splitMode: 'none',
    fit: 'on',
    fitTarget: 512,
    gpuLayers: 'auto',
    flashAttn: 'on',
    cacheTypeK: 'q8_0',
    cacheTypeV: 'q8_0',
    ctxSize: 32768,
    batchSize: 2048,
    ubatchSize: 512,
    parallel: 1,
    nCpuMoe: ''
  });
  showToast('Applied Fast GPU Defaults');
});

$('presetLongCtxBtn').addEventListener('click', () => {
  writeOptionsToForm({
    ...readOptionsFromForm(),
    fit: 'on',
    fitTarget: 512,
    flashAttn: 'on',
    cacheTypeK: 'q8_0',
    cacheTypeV: 'q8_0',
    ctxSize: 32768,
    parallel: 1
  });
  showToast('Applied Long Context (32K) preset');
});

$('presetLowVramBtn').addEventListener('click', () => {
  writeOptionsToForm({
    ...readOptionsFromForm(),
    fit: 'on',
    fitTarget: 1024,
    flashAttn: 'on',
    cacheTypeK: 'q4_0',
    cacheTypeV: 'q4_0',
    ctxSize: 8192,
    batchSize: 1024,
    ubatchSize: 256,
    parallel: 1
  });
  showToast('Applied Low VRAM Safe preset');
});

$('saveDefaultsBtn').addEventListener('click', async () => {
  try {
    await api('/api/config', { method: 'POST', body: { serverDefaults: readOptionsFromForm() } });
    showToast('Saved current options as defaults');
  } catch (err) {
    showToast(err.message);
  }
});

$('copyCmdBtn').addEventListener('click', () => {
  navigator.clipboard.writeText($('cmdPreview').textContent);
  showToast('Command copied');
});

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------
function renderStats() {
  const s = state.stats;
  if (!s) return;

  const platNames = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  $('platformBadge').textContent = `${platNames[s.platform] || s.platform} (${s.arch}) · ${s.hostname}`;

  const gpu = s.gpus?.[0];
  if (gpu) {
    $('gpuName').textContent = gpu.name;
    const usedGB = (gpu.memUsedMiB / 1024).toFixed(2);
    const totalGB = (gpu.memTotalMiB / 1024).toFixed(2);
    const pct = gpu.memTotalMiB > 0 ? Math.min(100, Math.round((gpu.memUsedMiB / gpu.memTotalMiB) * 100)) : 0;
    $('gpuVramText').textContent = `${usedGB} / ${totalGB} GiB`;
    $('gpuMeta').textContent = `${pct}% VRAM`;
    const bar = $('gpuVramBar');
    bar.style.width = `${pct}%`;
    bar.className = `progress-fill ${pct > 92 ? 'fill-danger' : pct > 80 ? 'fill-warn' : ''}`;
    if (gpu.vendor === 'nvidia') {
      $('gpuSub').textContent = `Util: ${gpu.utilPercent}% | Power: ${gpu.powerW.toFixed(0)} / ${gpu.powerLimitW.toFixed(0)}W | Temp: ${gpu.tempC}°C`;
    } else {
      $('gpuSub').textContent = `Driver: ${gpu.driver} (Unified Memory)`;
    }
  } else {
    $('gpuName').textContent = 'GPU';
    $('gpuVramText').textContent = 'No NVIDIA/Metal telemetry';
    $('gpuMeta').textContent = 'CPU / Vulkan';
    $('gpuSub').textContent = 'Check Runtime tab for detected llama.cpp devices';
  }

  $('cpuMeta').textContent = `${s.cpuCores} threads`;
  $('ramText').textContent = `${fmtGB(s.ramUsedBytes)} / ${fmtGB(s.ramTotalBytes)}`;
  $('ramBar').style.width = `${s.ramPercent}%`;
  $('cpuSub').textContent = `CPU Usage: ${s.cpuPercent}% · ${s.cpuModel}`;
}

function renderRuntime() {
  const r = state.runtime;
  if (!r) return;

  const pill = $('runtimePill');
  if (r.installed) {
    pill.textContent = `llama.cpp ${r.version || 'installed'}`;
    pill.className = 'pill pill-green';
    $('missingRuntimeBanner').classList.add('hidden');
  } else {
    pill.textContent = 'llama.cpp not found';
    pill.className = 'pill pill-amber';
    $('missingRuntimeBanner').classList.remove('hidden');
  }

  // Populate device selector
  const devSelect = $('optDevice');
  const prev = devSelect.value;
  devSelect.innerHTML = '<option value="auto">auto (let llama.cpp choose)</option>';
  for (const d of (r.devices || [])) {
    const opt = document.createElement('option');
    opt.value = d.id;
    opt.textContent = `${d.id}: ${d.name} (${(d.totalMiB / 1024).toFixed(1)} GiB)`;
    devSelect.appendChild(opt);
  }
  if (Array.from(devSelect.options).some(o => o.value === prev)) {
    devSelect.value = prev;
  }

  // Runtime info box
  const devsText = (r.devices || []).length
    ? r.devices.map(d => `${d.id} (${d.name}, ${(d.totalMiB / 1024).toFixed(1)} GiB)`).join('; ')
    : 'None detected';
  $('runtimeInfoBox').innerHTML = `
    <div class="info-row"><span class="muted">Status</span><span>${r.installed ? '<span class="pill pill-green">Installed</span>' : '<span class="pill pill-amber">Missing</span>'}</span></div>
    <div class="info-row"><span class="muted">Version</span><span class="mono">${r.version || '--'}</span></div>
    <div class="info-row"><span class="muted">Binary Path</span><span class="mono small">${r.binPath || '--'}</span></div>
    <div class="info-row"><span class="muted">Detected Devices</span><span class="small">${devsText}</span></div>
    <div class="info-row"><span class="muted">CUDA Driver</span><span class="mono">${state.installRecs?.cudaDriverVersion ? `CUDA ${state.installRecs.cudaDriverVersion}` : 'Not detected'}</span></div>
  `;

  // Populate install dropdown
  if (state.installRecs?.options) {
    const sel = $('installOptionSelect');
    if (sel.options.length === 0) {
      for (const o of state.installRecs.options) {
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.label;
        if (o.recommended) opt.selected = true;
        sel.appendChild(opt);
      }
    }
  }
}

function renderServerState() {
  const s = state.server;
  if (!s) return;

  const pill = $('serverStatusPill');
  const map = {
    stopped: ['Stopped', 'pill-muted'],
    starting: ['Loading model...', 'pill-amber'],
    running: ['Running', 'pill-green'],
    stopping: ['Stopping...', 'pill-amber'],
    error: ['Error', 'pill-red']
  };
  const [label, cls] = map[s.status] || ['Unknown', 'pill-muted'];
  pill.textContent = label;
  pill.className = `pill ${cls}`;

  const isActive = s.status === 'running' || s.status === 'starting';
  $('serverModelText').textContent = isActive ? (s.model || 'Running') : (s.lastError ? `Error: ${s.lastError}` : 'No model running');
  $('serverEndpointText').textContent = `http://${s.host || '127.0.0.1'}:${s.port || 8033}`;

  const m = s.metrics || {};
  $('serverGenTps').textContent = m.lastGenTps != null ? `${m.lastGenTps.toFixed(1)} tok/s` : '-- tok/s';
  $('serverPromptTps').textContent = m.lastPromptTps != null ? `${m.lastPromptTps.toFixed(1)} tok/s` : '-- tok/s';
  $('serverReqCount').textContent = `${m.totalRequests || 0} req${(m.totalRequests || 0) === 1 ? '' : 's'}`;

  $('quickStopBtn').classList.toggle('hidden', !isActive);
  $('stopServerBtn').classList.toggle('hidden', !isActive);
  $('startServerBtn').disabled = !state.runtime?.installed || !getSelectedModel();
  renderModels();
}

function renderModels() {
  $('modelDirLabel').textContent = state.modelDir || '';
  const list = $('modelsList');
  if (!state.models.length) {
    list.innerHTML = '<div class="empty-state">No .gguf models found yet. Go to <strong>Download from Hugging Face</strong> or click <strong>+ Import Local .gguf</strong>.</div>';
  } else {
    list.innerHTML = '';
    for (const m of state.models) {
      const isSelected = m.id === state.selectedModelId;
      const isRunning = state.server && (state.server.status === 'running' || state.server.status === 'starting') && state.server.modelPath === m.entryFile;
      const fit = getVramFitBadge(m.sizeBytes);

      const el = document.createElement('div');
      el.className = `model-item ${isSelected ? 'selected' : ''} ${isRunning ? 'active-running' : ''}`;
      el.innerHTML = `
        <div class="model-item-top">
          <div class="model-name">${m.name}</div>
          ${isRunning ? '<span class="pill pill-green">Running</span>' : ''}
        </div>
        <div class="model-meta">
          <span>${fmtGB(m.sizeBytes)}</span>
          <span class="pill ${fit.cls}">${fit.text}</span>
          ${m.files.length > 1 ? `<span>${m.files.length} shards</span>` : ''}
        </div>
        <div class="model-actions">
          <button class="btn btn-primary btn-xs" data-action="start">${isRunning ? 'Restart' : 'Start'}</button>
          <button class="btn btn-danger btn-xs" data-action="delete">Delete</button>
        </div>
      `;

      el.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        state.selectedModelId = m.id;
        $('selectedModelLabel').textContent = `Selected: ${m.name}`;
        $('startServerBtn').disabled = !state.runtime?.installed;
        renderModels();
        updateCommandPreview();
      });

      el.querySelector('[data-action="start"]').addEventListener('click', async () => {
        state.selectedModelId = m.id;
        $('selectedModelLabel').textContent = `Selected: ${m.name}`;
        renderModels();
        updateCommandPreview();
        await handleStartServer();
      });

      el.querySelector('[data-action="delete"]').addEventListener('click', async () => {
        const msg = `Delete "${m.name}" (${fmtGB(m.sizeBytes)}, ${m.files.length} file(s)) from disk?`;
        if (!confirm(msg)) return;
        try {
          await api('/api/models/delete', { method: 'POST', body: { files: m.files.map(f => f.path) } });
          if (state.selectedModelId === m.id) state.selectedModelId = null;
          showToast(`Deleted ${m.name}`);
        } catch (err) {
          showToast(err.message);
        }
      });

      list.appendChild(el);
    }
  }

  // mmprojs
  const mmWrap = $('mmprojSection');
  if (state.mmprojs.length) {
    mmWrap.classList.remove('hidden');
    $('mmprojList').innerHTML = '';
    for (const mp of state.mmprojs) {
      const row = document.createElement('div');
      row.className = 'mmproj-row';
      row.innerHTML = `
        <span class="truncate">${mp.name} <span class="muted">(${fmtGB(mp.sizeBytes)})</span></span>
        <button class="btn btn-danger btn-xs">Delete</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        if (!confirm(`Delete ${mp.name}?`)) return;
        await api('/api/models/delete', { method: 'POST', body: { files: [mp.path] } });
        showToast(`Deleted ${mp.name}`);
      });
      $('mmprojList').appendChild(row);
    }
  } else {
    mmWrap.classList.add('hidden');
  }
}

function renderDownloads() {
  const activeCount = state.downloads.filter(d => d.status === 'downloading').length;
  const badge = $('activeDlBadge');
  badge.textContent = String(activeCount);
  badge.classList.toggle('hidden', activeCount === 0);

  const list = $('downloadsList');
  if (!state.downloads.length) {
    list.innerHTML = '<div class="empty-state">No active downloads.</div>';
    return;
  }

  list.innerHTML = '';
  for (const d of [...state.downloads].reverse()) {
    const pct = d.totalBytes > 0 ? Math.min(100, Math.round((d.bytesDownloaded / d.totalBytes) * 100)) : 0;
    const pillCls = d.status === 'done' ? 'pill-green' : d.status === 'error' ? 'pill-red' : d.status === 'cancelled' ? 'pill-muted' : 'pill-blue';
    const item = document.createElement('div');
    item.className = 'dl-item';
    item.innerHTML = `
      <div class="stat-head">
        <strong>${d.label}</strong>
        <span class="pill ${pillCls}">${d.status}</span>
      </div>
      <div class="small muted mono">${d.currentFile || d.repo} ${d.fileCount > 1 ? `(file ${d.fileIndex}/${d.fileCount})` : ''}</div>
      <div class="progress-track"><div class="progress-fill" style="width:${d.status === 'done' ? 100 : pct}%"></div></div>
      <div class="stat-head small muted">
        <span>${fmtGB(d.bytesDownloaded)} / ${d.totalBytes ? fmtGB(d.totalBytes) : '?'} (${pct}%) ${d.status === 'downloading' ? `· ${fmtSpeed(d.speedBps)}` : ''}</span>
        ${d.status === 'downloading' ? `<button class="btn btn-danger btn-xs" data-cancel="${d.id}">Cancel</button>` : ''}
      </div>
      ${d.error ? `<div class="inline-error">${d.error}</div>` : ''}
    `;
    const cancelBtn = item.querySelector('[data-cancel]');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', () => api('/api/hf/cancel', { method: 'POST', body: { id: d.id } }));
    }
    list.appendChild(item);
  }
}

function renderInstallState() {
  const st = state.install;
  if (!st || st.status === 'idle') return;
  $('installProgressWrap').classList.remove('hidden');
  $('installStatusMsg').textContent = st.message || st.status;
  $('installPct').textContent = `${st.progress || 0}%`;
  $('installBar').style.width = `${st.progress || 0}%`;
  $('installLlamaBtn').disabled = st.status === 'downloading' || st.status === 'extracting';
}

function appendLogLine(entry) {
  const box = $('consoleLog');
  if (box.textContent.startsWith('Server logs will appear')) box.textContent = '';
  const span = document.createElement('div');
  span.textContent = entry.line;
  if (entry.stream === 'stderr') span.className = 'log-stderr';
  if (entry.stream === 'system') span.className = 'log-system';
  box.appendChild(span);
  while (box.childNodes.length > 400) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function handleStartServer() {
  const m = getSelectedModel();
  if (!m) return;
  try {
    $('consoleLog').textContent = '';
    const opts = readOptionsFromForm();
    await api('/api/server/start', { method: 'POST', body: { modelPath: m.entryFile, options: opts } });
    showToast(`Starting ${m.name}...`);
  } catch (err) {
    showToast(err.message);
  }
}

$('startServerBtn').addEventListener('click', handleStartServer);
$('stopServerBtn').addEventListener('click', () => api('/api/server/stop', { method: 'POST' }));
$('quickStopBtn').addEventListener('click', () => api('/api/server/stop', { method: 'POST' }));
$('clearLogsBtn').addEventListener('click', () => { $('consoleLog').textContent = ''; });

$('refreshModelsBtn').addEventListener('click', async () => {
  const data = await api('/api/models');
  state.models = data.models;
  state.mmprojs = data.mmprojs;
  state.modelDir = data.modelDir;
  renderModels();
  showToast('Refreshed models');
});

// Hugging Face inspect & download
$('hfForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('hfUrlInput').value.trim();
  if (!url) return;
  $('hfError').classList.add('hidden');
  $('hfResults').classList.add('hidden');
  $('hfInspectBtn').disabled = true;
  $('hfInspectBtn').textContent = 'Inspecting...';

  try {
    const info = await api('/api/hf/inspect', { method: 'POST', body: { url } });
    state.hfInspect = info;
    $('hfRepoTitle').textContent = info.repo;
    $('hfRepoMeta').textContent = `${info.models.length} model(s) found · Branch: ${info.branch}`;

    const rows = $('hfModelRows');
    rows.innerHTML = '';
    for (const m of info.models) {
      const fit = getVramFitBadge(m.totalBytes);
      const row = document.createElement('div');
      row.className = 'hf-row';
      row.innerHTML = `
        <div class="hf-row-info">
          <div class="hf-row-title">${m.key}</div>
          <div class="hf-row-sub">
            <span>${m.totalBytes ? fmtGB(m.totalBytes) : 'Unknown size'}</span>
            <span class="pill ${fit.cls}">${fit.text}</span>
            ${m.files.length > 1 ? `<span>${m.files.length} split shards</span>` : ''}
            <span class="mono">→ ${m.outputNames[0]}</span>
          </div>
        </div>
        <button class="btn btn-primary btn-sm">Download</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        await api('/api/hf/download', {
          method: 'POST',
          body: { repo: info.repo, branch: info.branch, files: m.files, label: m.key, totalBytes: m.totalBytes }
        });
        showToast(`Started download: ${m.key}`);
      });
      rows.appendChild(row);
    }

    if (info.mmprojs.length) {
      $('hfMmprojWrap').classList.remove('hidden');
      const mRows = $('hfMmprojRows');
      mRows.innerHTML = '';
      for (const mp of info.mmprojs) {
        const row = document.createElement('div');
        row.className = 'hf-row';
        row.innerHTML = `
          <div class="hf-row-info">
            <div class="hf-row-title">${mp.name}</div>
            <div class="hf-row-sub"><span>${fmtGB(mp.sizeBytes)}</span><span class="mono">→ ${mp.outputName}</span></div>
          </div>
          <button class="btn btn-secondary btn-sm">Download mmproj</button>
        `;
        row.querySelector('button').addEventListener('click', async () => {
          await api('/api/hf/download', {
            method: 'POST',
            body: { repo: info.repo, branch: info.branch, files: [mp.path], label: mp.name, totalBytes: mp.sizeBytes }
          });
          showToast(`Started download: ${mp.name}`);
        });
        mRows.appendChild(row);
      }
    } else {
      $('hfMmprojWrap').classList.add('hidden');
    }

    $('hfResults').classList.remove('hidden');
  } catch (err) {
    $('hfError').textContent = err.message;
    $('hfError').classList.remove('hidden');
  } finally {
    $('hfInspectBtn').disabled = false;
    $('hfInspectBtn').textContent = 'Inspect Repo / URL';
  }
});

// Quick Test Prompt
$('testPromptForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prompt = $('testPromptInput').value.trim();
  if (!prompt) return;
  $('sendTestBtn').disabled = true;
  $('sendTestBtn').textContent = 'Generating...';
  $('testTimingBadge').textContent = '';

  try {
    const data = await api('/api/server/test', { method: 'POST', body: { prompt } });
    const msg = data.choices?.[0]?.message || {};
    const out = msg.content || msg.reasoning_content || JSON.stringify(data, null, 2);
    $('testOutputBox').textContent = out;
    $('testOutputBox').classList.remove('hidden');
    if (data.timings) {
      const pp = data.timings.prompt_per_second?.toFixed(1) || '--';
      const tg = data.timings.predicted_per_second?.toFixed(1) || '--';
      $('testTimingBadge').textContent = `Prompt: ${pp} tok/s | Gen: ${tg} tok/s`;
    }
  } catch (err) {
    $('testOutputBox').textContent = `Error: ${err.message}`;
    $('testOutputBox').classList.remove('hidden');
  } finally {
    $('sendTestBtn').disabled = false;
    $('sendTestBtn').textContent = 'Send Prompt';
  }
});

// Runtime install & refresh
$('installLlamaBtn').addEventListener('click', async () => {
  const optionId = $('installOptionSelect').value;
  try {
    await api('/api/runtime/install', { method: 'POST', body: { optionId } });
    showToast('Started llama.cpp installation...');
  } catch (err) {
    showToast(err.message);
  }
});

$('refreshRuntimeBtn').addEventListener('click', async () => {
  state.runtime = await api('/api/runtime/refresh');
  renderRuntime();
  renderServerState();
  showToast('Runtime refreshed');
});

// Settings save
$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/config', {
      method: 'POST',
      body: {
        modelDir: $('cfgModelDir').value.trim(),
        binDir: $('cfgBinDir').value.trim(),
        hfToken: $('cfgHfToken').value
      }
    });
    $('settingsSavedMsg').textContent = 'Saved!';
    setTimeout(() => { $('settingsSavedMsg').textContent = ''; }, 2500);
  } catch (err) {
    showToast(err.message);
  }
});

// Import local GGUF modal
$('importModelBtn').addEventListener('click', () => {
  $('importError').classList.add('hidden');
  $('importModal').classList.remove('hidden');
});
$('closeImportModalBtn').addEventListener('click', () => $('importModal').classList.add('hidden'));
$('importForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('importError').classList.add('hidden');
  $('importSubmitBtn').disabled = true;
  try {
    await api('/api/models/import', {
      method: 'POST',
      body: {
        sourcePath: $('importSourcePath').value,
        customName: $('importCustomName').value,
        move: $('importMoveCheck').checked
      }
    });
    $('importModal').classList.add('hidden');
    $('importSourcePath').value = '';
    $('importCustomName').value = '';
    showToast('Model imported');
  } catch (err) {
    $('importError').textContent = err.message;
    $('importError').classList.remove('hidden');
  } finally {
    $('importSubmitBtn').disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Bootstrap & Live SSE
// ---------------------------------------------------------------------------
async function init() {
  const data = await api('/api/state');
  state.config = data.config;
  state.runtime = data.runtime;
  state.models = data.models.models;
  state.mmprojs = data.models.mmprojs;
  state.modelDir = data.models.modelDir;
  state.server = data.server;
  state.stats = data.stats;
  state.downloads = data.downloads;
  state.install = data.install;
  state.installRecs = data.installRecs;

  $('cfgModelDir').value = state.config.modelDir || '';
  $('cfgBinDir').value = state.config.binDir || '';
  if (state.config.hasHfToken) $('cfgHfToken').value = '••••••••';

  renderRuntime();
  writeOptionsToForm(state.config.serverDefaults);
  renderStats();

  if (state.models.length > 0) {
    state.selectedModelId = state.models[0].id;
    $('selectedModelLabel').textContent = `Selected: ${state.models[0].name}`;
  }
  renderServerState();
  renderDownloads();
  renderInstallState();
  updateCommandPreview();

  for (const log of (data.logs || [])) appendLogLine(log);

  // Live SSE updates
  const es = new EventSource('/api/events');
  es.addEventListener('stats', (e) => {
    state.stats = JSON.parse(e.data);
    renderStats();
  });
  es.addEventListener('server', (e) => {
    state.server = JSON.parse(e.data);
    renderServerState();
  });
  es.addEventListener('log', (e) => {
    appendLogLine(JSON.parse(e.data));
  });
  es.addEventListener('downloads', (e) => {
    state.downloads = JSON.parse(e.data);
    renderDownloads();
  });
  es.addEventListener('models', (e) => {
    const m = JSON.parse(e.data);
    state.models = m.models;
    state.mmprojs = m.mmprojs;
    state.modelDir = m.modelDir;
    renderModels();
  });
  es.addEventListener('install', (e) => {
    state.install = JSON.parse(e.data);
    renderInstallState();
  });
  es.addEventListener('runtime', (e) => {
    state.runtime = JSON.parse(e.data);
    renderRuntime();
    renderServerState();
  });
}

init().catch(err => {
  showToast(`Failed to load dashboard: ${err.message}`);
});
