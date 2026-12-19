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
let timer;
let paused = false;
let inFlight = false;
let target;
let capabilities;
let lastError;
let systemSnapshot = false;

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

function vramRatio(gpu) {
  const amount = value => Number(value?.match(/^(\d+(?:\.\d+)?)\s+MiB$/i)?.[1]);
  const used = amount(gpu.memory_used);
  const total = amount(gpu.memory_total);
  return Number.isFinite(used) && total > 0 && used <= total ? used / total : null;
}

function renderGpu(gpu) {
  const article = element('article');
  article.className = 'gpu';
  const header = element('div');
  header.className = 'gpu-title';
  header.append(element('h3', gpu.name || 'GPU NVIDIA'), element('small', gpu.bus || ''));
  const values = element('dl');
  const memory = vramRatio(gpu);
  const fan = fmt(gpu.fan);
  for (const [label, value] of [
    ['Atividade da GPU', fmt(gpu.utilization)],
    ['VRAM ocupada', fmt(gpu.memory_used) + ' / ' + fmt(gpu.memory_total) +
      (memory === null ? '' : ' · ' + percentage.format(memory))],
    ['Temperatura', fmt(gpu.temperature)],
    ['Potência', fmt(gpu.power)],
    ['Alvo da ventoinha', fan],
  ]) {
    const field = element('div');
    const data = element('dd', value);
    field.append(element('dt', label), data);
    if (label === 'Atividade da GPU' && value !== '—') {
      const progress = element('progress');
      progress.max = 100;
      progress.value = Number.parseFloat(value);
      progress.setAttribute('aria-label', 'Atividade de ' + (gpu.name || 'GPU NVIDIA'));
      data.append(progress);
    }
    values.append(field);
  }
  article.append(header, values);
  if (/^0(?:[.,]0+)?\s*%$/.test(fan)) {
    const note = element('p', 'O driver solicita 0%. Alguns modelos param a ventoinha em repouso. Este valor não mede a rotação.');
    note.className = 'secondary fan-note';
    article.append(note);
  }
  return article;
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
  $('#devices').replaceChildren(...snapshot.gpus.map(renderGpu));
  $('#process-source').textContent = 'A atividade é da placa inteira. Um dispositivo aberto identifica o processo, sem medir sua contribuição para a porcentagem.';
  $('#control-status').textContent = capabilities?.control
    ? 'Processos de outra conta exigem autorização de administrador.'
    : 'Acompanhamento disponível. O controle de processos requer o serviço local do Tribo OS.';
  const table = $('#processes');
  const focusedPid = document.activeElement?.dataset.pid;
  table.replaceChildren(...snapshot.processes.map(process => {
    const row = element('tr');
    const usage = process.kind.map(kind => types[kind] || kind).join(', ');
    const name = process.desktop_app && process.name !== process.desktop_app
      ? process.desktop_app + ' · ' + process.name : process.name;
    for (const field of [process.pid, name || 'Não identificado', process.owner || '—',
      [...new Set(process.gpu)].join(', '), sources[process.source] || '—', usage || '—', process.memory.join(' + ') || '—']) {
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
    row.append(action);
    return row;
  }));
  if (focusedPid) table.querySelector(`[data-pid="${CSS.escape(focusedPid)}"]`)?.focus({preventScroll: true});
  const empty = $('#empty');
  empty.hidden = snapshot.processes.length > 0;
  empty.textContent = systemSnapshot ? 'Nenhum PID identificado nesta leitura.'
    : 'Nenhum PID foi informado pelo driver ou pôde ser lido com as permissões do monitor.';
}

async function refresh() {
  if (inFlight || paused || document.hidden) return;
  inFlight = true;
  try {
    let snapshot;
    systemSnapshot = false;
    if (capabilities?.control) {
      try {
        snapshot = await read('/api/nvidia-smi/telemetria');
        systemSnapshot = true;
      } catch {
        // The app still provides passive telemetry on editions without this service.
      }
    }
    snapshot ??= await read(api);
    if (paused || document.hidden) return;
    render(snapshot);
    status.textContent = snapshot.gpus.length
      ? 'Última leitura às ' + new Date(snapshot.sampled_at).toLocaleTimeString('pt-BR')
      : 'Nenhuma GPU NVIDIA foi reportada.';
    lastError = '';
    const gpuStatus = snapshot.gpus.map(gpu => `${gpu.name || 'NVIDIA'} · uso ${fmt(gpu.utilization)} · VRAM ${fmt(gpu.memory_used)} · ${fmt(gpu.temperature)}`);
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
