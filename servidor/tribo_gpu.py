"""Read NVIDIA telemetry and the operating system identity of GPU processes."""

import hashlib
import os
from pathlib import Path
import platform
import pwd
import subprocess
from xml.etree import ElementTree

SMI = Path('/usr/local/bin/nvidia-smi')
ENV = {'LANG': 'C', 'PATH': '/sbin:/bin:/usr/sbin:/usr/bin:/usr/local/bin'}
PROTECTED = {'Xorg', 'Xwayland', 'firefox', 'firefox-bin', 'saci-boot-kios',
             'saci-boot-kiosk', 'saci-xsession', 'sshd', 'init'}


class TelemetryError(Exception):
    pass


def process_table(pid=None):
    args = ['/bin/ps', '-ax' if pid is None else '-p']
    if pid is not None:
        args.append(str(pid))
    args.extend(('-o', 'pid=,uid=,state=,lstart=,ucomm='))
    result = subprocess.run(args, capture_output=True, text=True, errors='replace', timeout=3, env=ENV)
    if result.returncode != 0:
        return {}
    result_rows = {}
    for line in result.stdout.splitlines():
        columns = line.split(maxsplit=8)
        if len(columns) != 9 or not columns[0].isdigit() or not columns[1].isdigit():
            continue
        number, uid = map(int, columns[:2])
        state, name = columns[2], columns[8]
        identity = hashlib.sha256('\x00'.join(columns[:2] + columns[3:]).encode()).hexdigest()
        try:
            owner = pwd.getpwuid(uid).pw_name
        except KeyError:
            owner = str(uid)
        result_rows[number] = {'uid': uid, 'owner': owner, 'name': name, 'identity': identity,
                               'protected': number <= 1 or state.startswith('Z') or
                               Path(name).name in PROTECTED or number == os.getpid()}
    return result_rows


def driver_snapshot():
    if platform.system() != 'FreeBSD' or not SMI.is_file():
        raise TelemetryError('O nvidia-smi está disponível com o driver NVIDIA para FreeBSD.')
    try:
        result = subprocess.run([SMI, '-q', '-x'], capture_output=True, timeout=5, env=ENV)
    except (OSError, subprocess.SubprocessError) as exc:
        raise TelemetryError('O driver não respondeu à consulta de telemetria.') from exc
    if result.returncode != 0:
        message = (result.stderr or result.stdout).decode(errors='replace').strip()
        raise TelemetryError(message[:500] or 'Não foi possível consultar a GPU NVIDIA.')
    if len(result.stdout) > 2 * 1024 * 1024:
        raise TelemetryError('A resposta da GPU excedeu o limite de leitura.')
    try:
        root = ElementTree.fromstring(result.stdout)
    except ElementTree.ParseError as exc:
        raise TelemetryError('A versão do nvidia-smi retornou um formato de leitura inesperado.') from exc
    if root.tag != 'nvidia_smi_log':
        raise TelemetryError('O nvidia-smi não retornou o relatório esperado.')
    return root


def gpu_processes(root):
    rows = {}
    for device in root.findall('gpu'):
        for process in device.findall('processes/process_info'):
            pid = process.findtext('pid', '').strip()
            if not pid.isdecimal() or len(pid) > 10:
                continue
            info = rows.setdefault(int(pid), {'pid': int(pid), 'gpu': [], 'kind': set(), 'memory': []})
            info['gpu'].append(device.findtext('product_name') or device.get('id') or 'NVIDIA')
            info['kind'].add(process.findtext('type', '').strip())
            memory = process.findtext('used_memory')
            if memory and memory not in ('N/A', '[N/A]', '[Not Supported]'):
                info['memory'].append(memory.strip())
    return rows


def snapshot():
    root = driver_snapshot()
    processes = gpu_processes(root)
    try:
        system = process_table() if processes else {}
    except (OSError, subprocess.SubprocessError):
        system = {}
    rows = [{**item, 'kind': [kind for kind in sorted(item['kind']) if kind],
             **system.get(pid, {})} for pid, item in sorted(processes.items())]
    devices = root.findall('gpu')
    fields = {'uuid': 'uuid', 'name': 'product_name', 'bus': 'pci/pci_bus_id',
              'utilization': 'utilization/gpu_util', 'temperature': 'temperature/gpu_temp',
              'memory_used': 'fb_memory_usage/used', 'memory_total': 'fb_memory_usage/total',
              'power': 'gpu_power_readings/power_draw', 'fan': 'fan_speed'}
    gpus = []
    for node in devices:
        item = {key: node.findtext(path) for key, path in fields.items()}
        if not item['power']:
            item['power'] = (node.findtext('gpu_power_readings/instant_power_draw')
                             or node.findtext('power_readings/power_draw'))
        gpus.append(item)
    return {'driver': root.findtext('driver_version'), 'gpus': gpus, 'processes': rows,
            'processes_reported': any(node.find('processes') is not None and
                not (node.findtext('processes') or '').strip() for node in devices)}
