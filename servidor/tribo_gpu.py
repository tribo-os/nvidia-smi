"""Read NVIDIA telemetry and the operating system identity of GPU processes."""

import hashlib
import os
from pathlib import Path
import platform
import pwd
import re
import stat
import subprocess
from datetime import datetime
from xml.etree import ElementTree

SMI = Path('/usr/local/bin/nvidia-smi')
ENV = {'LANG': 'C', 'PATH': '/sbin:/bin:/usr/sbin:/usr/bin:/usr/local/bin'}
PROTECTED = {'Xorg', 'Xwayland', 'firefox', 'firefox-bin', 'saci-boot-kios',
             'saci-boot-kiosk', 'saci-xsession', 'sshd', 'init'}
NVIDIA_DEVICE = re.compile(r'nvidia(?:[0-9]+|ctl|-modeset|-uvm(?:-tools)?)')
OPEN_GPU = re.compile(r'^(\S+)\s+(.+?)\s+(\d+)\s+(?:\d+|mmap)\s+(?:0x[0-9a-f]+|\d+)'
                      r'\s+\d+\s+[0-7]+\s+(?:0x[0-9a-f]+|\d+)(?:\s+[rw]+)?\s+(/dev/\S+)$', re.I)
XORG_GPU = re.compile(r'NVIDIA\(\d+\): NVIDIA GPU .* at PCI:(\d+)(?:@(\d+))?:(\d+):(\d+)')


class TelemetryError(Exception):
    pass


def process_table(pid=None):
    args = ['/bin/ps', '-ww', '-ax' if pid is None else '-p']
    if pid is not None:
        args.append(str(pid))
    # FreeBSD ps treats everything after an equals sign as one column header.
    for field in ('pid', 'uid', 'ppid', 'state', 'lstart', 'ucomm'):
        args.extend(('-o', f'{field}='))
    result = subprocess.run(args, capture_output=True, text=True, errors='replace', timeout=3, env=ENV)
    if result.returncode != 0:
        return {}
    result_rows = {}
    parents = {}
    for line in result.stdout.splitlines():
        columns = line.split(maxsplit=9)
        if len(columns) != 10 or not all(field.isdigit() for field in columns[:3]):
            continue
        number, uid, parent = map(int, columns[:3])
        state, name = columns[3], columns[9]
        started = ' '.join(columns[4:9])
        identity = hashlib.sha256('\x00'.join([columns[0], columns[1], started, name]).encode()).hexdigest()
        try:
            owner = pwd.getpwuid(uid).pw_name
        except KeyError:
            owner = str(uid)
        parents[number] = parent
        result_rows[number] = {'uid': uid, 'owner': owner, 'name': name, 'identity': identity, 'started': started,
                               'protected': number <= 1 or state.startswith('Z') or
                               Path(name).name in PROTECTED or number == os.getpid()}
    firefox = {number for number, row in result_rows.items() if Path(row['name']).name in {'firefox', 'firefox-bin'}}
    for number, row in result_rows.items():
        parent = parents[number]
        visited = {number}
        while parent in parents and parent not in visited:
            if parent in firefox:
                row['protected'] = True
                row['desktop_app'] = 'Firefox'
                break
            visited.add(parent)
            parent = parents[parent]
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
        gpu_name = device.findtext('product_name') or device.get('id') or 'NVIDIA'
        gpu_bus = device.findtext('pci/pci_bus_id')
        total = device.findtext('fb_memory_usage/total')
        for process in device.findall('processes/process_info'):
            pid = process.findtext('pid', '').strip()
            if not pid.isdecimal() or len(pid) > 10:
                continue
            info = rows.setdefault(int(pid), {'pid': int(pid), 'gpu': [], 'kind': set(),
                                              'memory': [], 'vram': [], 'source': 'driver'})
            name = process.findtext('process_name', '').strip()
            if name and name not in ('N/A', '[N/A]', '[Not Found]'):
                info['name'] = name
            info['gpu'].append(gpu_name)
            info['kind'].add(process.findtext('type', '').strip())
            memory = process.findtext('used_memory', '').strip()
            if memory and memory not in ('N/A', '[N/A]', 'Not Supported', '[Not Supported]'):
                info['memory'].append(memory)
                info['vram'].append({'gpu': gpu_name, 'bus': gpu_bus, 'used': memory, 'total': total})
    return rows


def device_holders(devices):
    names = {}
    for node in devices:
        minor = (node.findtext('minor_number') or '').strip()
        if minor.isdecimal():
            names[f'/dev/nvidia{minor}'] = node.findtext('product_name') or node.get('id')
    paths = {str(path) for path in Path('/dev').glob('nvidia*') if NVIDIA_DEVICE.fullmatch(path.name)}
    if not paths:
        return {}
    result = subprocess.run(['/usr/bin/fstat', '-mn', *sorted(paths)], capture_output=True, text=True,
                            errors='replace', timeout=3, env=ENV)
    if result.returncode != 0:
        return {}
    rows = {}
    for line in result.stdout.splitlines():
        match = OPEN_GPU.fullmatch(line.strip())
        if match is None:
            continue
        owner, command, pid, path = match.groups()
        if path not in paths:
            continue
        pid = int(pid)
        item = rows.setdefault(pid, {'pid': pid, 'owner': owner, 'name': command,
                                    'gpu': [], 'kind': set(), 'memory': [], 'source': 'device'})
        item['gpu'].append(names.get(path) or path.removeprefix('/dev/'))
    return rows


def desktop_xorg(devices, system):
    # The unprivileged app may not be allowed to inspect Xorg's file descriptors.
    # Use a current root-owned Xorg log only when we can tie it to a live server.
    servers = [(pid, row) for pid, row in system.items() if Path(row['name']).name == 'Xorg']
    if len(servers) != 1:
        return None
    pid, row = servers[0]
    try:
        started = datetime.strptime(row['started'], '%a %b %d %H:%M:%S %Y').timestamp()
        fd = os.open('/tmp/saci-xorg.log', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as log:
            info = os.fstat(log.fileno())
            if info.st_uid != 0 or not stat.S_ISREG(info.st_mode) or info.st_mtime < started:
                return None
            text = log.read(256 * 1024).decode(errors='replace')
    except (OSError, ValueError):
        return None
    match = XORG_GPU.search(text)
    if not match or 'Server terminated' in text:
        return None
    bus, domain, device, function = map(int, (part or '0' for part in match.groups()))
    for gpu in devices:
        address = re.fullmatch(r'([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)\.([0-9a-f]+)',
                               (gpu.findtext('pci/pci_bus_id') or '').strip(), re.I)
        if address and tuple(int(part, 16) for part in address.groups()) == (domain, bus, device, function):
            return {'pid': pid, 'gpu': [gpu.findtext('product_name') or address[0]],
                    'kind': {'G'}, 'memory': [], 'source': 'xorg'}
    return None


def snapshot():
    root = driver_snapshot()
    devices = root.findall('gpu')
    processes = gpu_processes(root)
    try:
        system = process_table() if devices else {}
    except (OSError, subprocess.SubprocessError):
        system = {}
    try:
        for pid, item in device_holders(devices).items():
            processes.setdefault(pid, item)
    except (OSError, subprocess.SubprocessError):
        pass
    server = desktop_xorg(devices, system)
    if server and (server['pid'] not in processes or processes[server['pid']]['source'] == 'device'):
        processes[server['pid']] = server
    rows = [{**item, 'kind': [kind for kind in sorted(item['kind']) if kind],
             **system.get(pid, {})} for pid, item in sorted(processes.items())]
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
            'process_identity_version': 2,
            'processes_reported': any(node.find('processes') is not None and
                not (node.findtext('processes') or '').strip() for node in devices)}
