import { t } from '../i18n';
import type { CanonicalPlatform } from '../utils';

export type DetailTab = 'metrics' | 'terminal' | 'status' | 'tasks';
export type TermTheme = 'dracula' | 'midnight' | 'light';

export interface TerminalEntry {
  commandText: string;
  shell: string;
  sentAt: string;
  status: string;
  exitCode: number | null;
  output: string;
  startedAt: string | null;
  completedAt: string | null;
  resultId?: string;
  logUrl?: string;
}

export interface TermTab {
  id: string;
  title: string;
  shell: string;
  timeout: number;
  entries: TerminalEntry[];
  running: boolean;
  stopPoll: (() => void) | null;
}

export interface ProbeTaskState {
  running: boolean;
  status: string;
  exitCode: number | null;
  output: string;
  updatedAt: string;
  stopPoll: (() => void) | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface DiagState extends ProbeTaskState {
  id: 'proc' | 'net' | 'disk' | 'log';
  title: string;
}

export type HealthProbeState = ProbeTaskState;

export const HIST_KEY = 'cslite_term_history';
export const TERM_THEME_KEY = 'cslite_term_theme';

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function loadHistory(): string[] {
  try {
    const p = JSON.parse(readPref(HIST_KEY) || '[]');
    return Array.isArray(p) ? p.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function getPresets(plat: CanonicalPlatform): Array<[string, string, string?]> {
  return plat === 'windows'
    ? [
        [t('detail.presetSysInfo'), 'systeminfo', 'cmd'],
        [t('detail.presetDisk'), 'Get-PSDrive -PSProvider FileSystem', 'powershell'],
        [t('detail.presetMem'), 'Get-CimInstance Win32_OperatingSystem | Select FreePhysicalMemory,TotalVisibleMemorySize', 'powershell'],
        [t('detail.presetNet'), 'Get-NetTCPConnection -State Listen | Select -First 30 LocalAddress,LocalPort,OwningProcess', 'powershell'],
        [t('detail.presetWinSvc'), 'Get-Service | Select -First 25 Status,Name', 'powershell'],
      ]
    : [
        [t('detail.presetSysInfo'), plat === 'openwrt' ? 'ubus call system board || uname -a' : 'uname -a'],
        [t('detail.presetDisk'), 'df -h'],
        [t('detail.presetMem'), 'free -m 2>/dev/null || vm_stat 2>/dev/null || head -n 6 /proc/meminfo'],
        [t('detail.presetNet'), 'ss -tulnp 2>/dev/null || netstat -tuln 2>/dev/null || ip addr'],
        plat === 'openwrt'
          ? [t('detail.presetOpenwrtSvc'), 'ls /etc/init.d 2>/dev/null || service']
          : [t('detail.presetWinSvc'), 'systemctl list-units --type=service --state=running 2>/dev/null | head -n 20 || ls /etc/init.d 2>/dev/null'],
      ];
}

export function getDiagCommand(id: DiagState['id'], plat: CanonicalPlatform): { cmd: string; shell?: string } {
  if (plat === 'windows') {
    const m: Record<DiagState['id'], string> = {
      proc: 'Get-Process | Sort CPU -Desc | Select -First 40 Name,Id,CPU,WS | ft -a',
      net: 'Get-NetTCPConnection -State Listen | Select -First 50 LocalAddress,LocalPort,OwningProcess | ft -a',
      disk: 'Get-PSDrive -PSProvider FileSystem | Select Name,Used,Free,Root | ft -a',
      log: 'Get-EventLog -LogName System -Newest 40 | ft -a TimeGenerated,EntryType,Source,Message',
    };
    return { cmd: m[id], shell: 'powershell' };
  }
  const cmds: Record<DiagState['id'], string> = {
    proc: 'ps aux 2>/dev/null | head -n 60 || ps w 2>/dev/null | head -n 60 || ps',
    net: plat === 'macos' ? 'lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null | head -n 60 || netstat -an -p tcp | head -n 60' : 'ss -tulnp 2>/dev/null || netstat -tulnp 2>/dev/null || netstat -an | head -n 60',
    disk: 'df -h',
    log: plat === 'openwrt' ? 'logread | tail -n 80' : plat === 'macos' ? 'log show --last 10m --style compact 2>/dev/null | tail -n 80 || dmesg | tail -n 80' : plat === 'android' ? 'logcat -d -t 80 2>/dev/null || dmesg | tail -n 80' : 'journalctl -n 80 --no-pager 2>/dev/null || dmesg | tail -n 80 || tail -n 80 /var/log/messages',
  };
  return { cmd: cmds[id] };
}
