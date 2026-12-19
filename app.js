import {apiUrl, desktopOrigin} from '/paje-ui/js/core/TriboOrigin.js';

const api = '/api/apps/tribo-os--01fc47e375f747a89cae11431b05cc25/telemetria';
const system = desktopOrigin();
const $ = selector => document.querySelector(selector);
const status = $('#status');
const pause = $('#pause');
const dialog = $('#confirm');
const frame = $('#control');
const log = $('#log');
const lines = [];
let deviceCards = [];
let timer;
let paused = false;
let inFlight = false;
let target;
let capabilities;
let lastError;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

async function read(path) {
  const response = await fetch(apiUrl(path), {
    credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(8500),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(typeof value.detail === 'string' ? value.detail : 'Consulta indisponível.');
  return value;
}

function record(message) {
  const follow = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  lines.push('[' + new Date().toLocaleTimeString('pt-BR') + '] ' + message);
  if (lines.length > 160) lines.shift();
  log.textContent = lines.join('\n');
  if (follow) log.scrollTop = log.scrollHeight;
}

const fmt = value => !value || /^(?:\[.*\]|N\/A|Not Supported)$/i.test(value) ? '—' : value;
const types = {C: 'Computação', G: 'Gráficos', 'C+G': 'Computação e gráficos', O: 'Outros', M: 'MPS'};
const sources = {driver: 'Driver NVIDIA', device: 'Dispositivo aberto', xorg: 'Sessão gráfica'};
const percentage = new Intl.NumberFormat('pt-BR', {style: 'percent', maximumFractionDigits: 1});

function vramRatio(usedValue, totalValue) {
  const amount = value => Number(value?.trim().match(/^(\d+(?:\.\d+)?)\s+MiB$/i)?.[1]);
  const used = amount(usedValue);
  const total = amount(totalValue);
  return Number.isFinite(total) && total > 0 && used <= total ? used / total : null;
}

function vramText(used, total, showTotal = false) {
  const ratio = vramRatio(used, total);
  return fmt(used) + (showTotal ? ' / ' + fmt(total) : '') +
    (ratio === null ? '' : ' · ' + percentage.format(ratio));
}

function renderGpu(index) {
  const article = element('article');
  article.className = 'gpu';
  const header = element('div');
  header.className = 'gpu-title';
  const name = element('h3');
  const bus = element('small');
  header.append(name, bus);
  const values = element('dl');
  const progress = element('progress');
  progress.max = 1;
  progress.setAttribute('aria-label', 'Porcentagem de VRAM ocupada');
  const metrics = {};
  for (const [key, label] of Object.entries({memory:'VRAM ocupada', temperature:'Temperatura', power:'Potência', fan:'Ventoinha'})) {
    const field = element('div');
    const title = element('dt', label);
    const data = element('dd');
    const reading = element('span');
    metrics[key] = reading;
    data.append(reading);
    if (key === 'memory') data.append(progress);
    if (key === 'fan') {
      const help = element('span');
      help.className = 'metric-help';
      help.tabIndex = 0;
      help.setAttribute('aria-label', 'Sobre a leitura da ventoinha');
      help.setAttribute('aria-describedby', 'ventoinha-ajuda-' + index);
      const icon = element('span', '?');
      icon.className = 'metric-help-icon';
      icon.setAttribute('aria-hidden', 'true');
      const tooltip = element('span', 'Velocidade solicitada pelo driver. Alguns modelos param a ventoinha em repouso.');
      tooltip.className = 'metric-help-tooltip';
      tooltip.id = 'ventoinha-ajuda-' + index;
      tooltip.setAttribute('role', 'tooltip');
      help.append(icon, tooltip);
      title.append(help);
    }
    field.append(title, data);
    values.append(field);
  }
  article.append(header, values);
  return {article, update(gpu) {
    name.textContent = gpu.name || 'GPU NVIDIA';
    bus.textContent = gpu.bus || '';
    const ratio = vramRatio(gpu.memory_used, gpu.memory_total);
    metrics.memory.textContent = vramText(gpu.memory_used, gpu.memory_total, true);
    progress.hidden = ratio === null;
    if (ratio !== null) progress.value = ratio;
    for (const key of ['temperature', 'power', 'fan']) metrics[key].textContent = fmt(gpu[key]);
  }};
}

function updateDevices(devices) {
  if (deviceCards.length !== devices.length) {
    deviceCards = devices.map((_, index) => renderGpu(index));
    $('#devices').replaceChildren(...deviceCards.map(card => card.article));
  }
  devices.forEach((gpu, index) => deviceCards[index].update(gpu));
}

function processMemory(process, devices) {
  const cell = element('td');
  const values = process.vram ?? (devices.length === 1 && process.source === 'driver'
    ? process.memory.map(used => ({used, total: devices[0].memory_total})) : []);
  if (values.length === 0) {
    cell.textContent = process.memory.join(' + ') || '—';
    return cell;
  }
  for (const value of values) {
    const line = element('span', vramText(value.used, value.total));
    line.className = 'memory-entry';
    if (devices.length > 1) line.prepend(element('small', (value.bus || value.gpu || 'GPU') + ' · '));
    cell.append(line);
  }
  return cell;
}

function canStop(process) {
  return capabilities?.control && process.source === 'driver' && process.identity && !process.protected &&
    (process.uid === capabilities.uid || capabilities.administrator);
}

function confirm(process) {
  target = {pid: process.pid, identity: process.identity,
    theme: document.documentElement.dataset.theme};
  frame.src = system + capabilities.panel;
  dialog.showModal();
}

function render(snapshot) {
  $('#driver').textContent = snapshot.driver ? 'Driver ' + snapshot.driver : 'Versão do driver indisponível';
  updateDevices(snapshot.gpus);
  const table = $('#processes');
  const focusedPid = document.activeElement?.dataset.pid;
  table.replaceChildren(...snapshot.processes.map(process => {
    const row = element('tr');
    const usage = process.kind.map(kind => types[kind] || kind).join(', ');
    const name = process.desktop_app && process.name !== process.desktop_app
      ? process.desktop_app + ' · ' + process.name : process.name;
    for (const field of [process.pid, name || 'Não identificado', process.owner || '—',
      [...new Set(process.gpu)].join(', '), sources[process.source] || '—', usage || '—']) {
      row.append(element('td', field));
    }
    const action = element('td');
    if (canStop(process)) {
      const button = element('button', process.uid === capabilities.uid ? 'Encerrar' : 'Encerrar como administrador');
      button.className = 'tribo-btn tribo-btn-secondary tribo-btn-sm';
      button.type = 'button';
      button.dataset.pid = process.pid;
      button.addEventListener('click', () => confirm(process));
      action.append(button);
    } else {
      action.textContent = process.protected ? 'Protegido' : process.source === 'device' ? 'Somente leitura' : '—';
    }
    row.append(processMemory(process, snapshot.gpus), action);
    return row;
  }));
  if (focusedPid) table.querySelector(`[data-pid="${CSS.escape(focusedPid)}"]`)?.focus({preventScroll: true});
  const empty = $('#empty');
  empty.hidden = snapshot.processes.length > 0;
  empty.textContent = 'Nenhum PID identificado.';
}

async function refresh() {
  if (inFlight || paused || document.hidden) return;
  inFlight = true;
  try {
    let snapshot;
    if (capabilities?.control) {
      try {
        snapshot = await read('/api/nvidia-smi/telemetria');
      } catch {
        // The app still provides passive telemetry on editions without this service.
      }
    }
    if (snapshot && !snapshot.process_identity_version) {
      try {
        const local = await read(api);
        const processes = new Map(local.processes.map(process => [process.pid, {...process, identity: null}]));
        for (const process of snapshot.processes) {
          processes.set(process.pid, {...processes.get(process.pid), ...process});
        }
        snapshot.processes = [...processes.values()].sort((a, b) => a.pid - b.pid);
      } catch {
        // Keep the system readings if the app worker is temporarily unavailable.
      }
    }
    snapshot ??= await read(api);
    if (paused || document.hidden) return;
    render(snapshot);
    status.textContent = snapshot.gpus.length
      ? 'Última leitura às ' + new Date(snapshot.sampled_at).toLocaleTimeString('pt-BR')
      : 'Nenhuma GPU NVIDIA foi reportada.';
    lastError = '';
    const gpuStatus = snapshot.gpus.map(gpu => `${gpu.name || 'NVIDIA'} · VRAM ${vramText(gpu.memory_used, gpu.memory_total, true)} · ${fmt(gpu.temperature)}`);
    record([...gpuStatus, `${snapshot.processes.length} PID(s) identificado(s)`].join(' | '));
  } catch (error) {
    status.textContent = 'Telemetria indisponível. ' + error.message;
    $('#processes').replaceChildren();
    $('#empty').hidden = false;
    $('#empty').textContent = 'Aguardando nova leitura do driver.';
    if (lastError !== error.message) record(error.message);
    lastError = error.message;
  } finally {
    inFlight = false;
    if (!paused && !document.hidden) timer = setTimeout(refresh, 2000);
  }
}

pause.addEventListener('click', () => {
  paused = !paused;
  pause.textContent = paused ? 'Continuar' : 'Pausar';
  clearTimeout(timer);
  if (paused) status.textContent = 'Monitoramento pausado.';
  else void refresh();
});
document.addEventListener('visibilitychange', () => {
  clearTimeout(timer);
  if (!document.hidden && !paused) void refresh();
});
$('#close').onclick = () => dialog.close();
dialog.addEventListener('close', () => {
  frame.removeAttribute('src');
  target = null;
});
window.addEventListener('message', event => {
  if (event.origin !== system || event.source !== frame.contentWindow || !dialog.open || !target) return;
  if (event.data?.type === 'tribo:nvidia-control-ready') {
    frame.contentWindow.postMessage({type:'tribo:nvidia-control-target', ...target}, system);
  }
  if (event.data?.type === 'tribo:nvidia-control-sent' && event.data?.pid === target.pid) {
    record('Sinal enviado ao PID ' + target.pid + '.');
    clearTimeout(timer);
    void refresh();
  }
});

void read('/api/nvidia-smi/capabilities').then(data => { capabilities = data; }).catch(() => {});
void refresh();
