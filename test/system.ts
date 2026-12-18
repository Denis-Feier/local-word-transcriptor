// What the stress tier reads from the operating system and does to it, on macOS, Linux and Windows (TESTING.md §14.1):
// the processes and their parents, a process's memory and open files, freezing a process and letting it go on,
// keeping the computer awake, its power. macOS and Linux have ps, lsof and signals; Windows has PowerShell (5.1 comes
// with Windows 10 and 11), whose readings stand in for them.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

export const WINDOWS = process.platform === 'win32';
const run = promisify(execFile);
const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

/** A PowerShell script's output (Windows). */
export const powershell = async (script: string, timeout = 30000) =>
  (await run('powershell.exe', [...PS, script], { timeout, maxBuffer: 1 << 24, windowsHide: true })).stdout;
const powershellSync = (script: string, timeout = 30000) =>
  execFileSync('powershell.exe', [...PS, script], { timeout, maxBuffer: 1 << 24, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).toString();

export type ProcessRow = { pid: number, ppid: number, rss: number, cmd: string }; // rss in KB

/** Every process: its id, its parent's, its resident memory (KB, the working set on Windows) and its command line. */
export function processRows(): ProcessRow[] {
  if (WINDOWS) {
    const out = powershellSync(`Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, [math]::Round($_.WorkingSetSize / 1KB), $_.CommandLine }`);
    return out.split(/\r?\n/).map((l) => l.match(/^(\d+)\|(\d+)\|(\d+)\|(.*)$/)).filter((m): m is RegExpMatchArray => m !== null)
      .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd: cmd.trim() }));
  }
  return (execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,command='], { maxBuffer: 1 << 24 }).toString().trim().split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean) as RegExpMatchArray[])
    .map(([, pid, ppid, rss, cmd]) => ({ pid: +pid, ppid: +ppid, rss: +rss, cmd }));
}

/**
 * Its resident memory in MB, and on Windows the memory only it holds (private bytes, what a leak grows: Windows trims
 * a working set whenever it likes, as macOS keeps freed pages resident, helpers.ts processMemory()).
 */
export async function residentMemory(pid: number | undefined): Promise<{ rss: number, private: number | null }> {
  if (WINDOWS) {
    const [priv, ws] = (await powershell(`$p = Get-Process -Id ${Number(pid)}; '{0} {1}' -f $p.PrivateMemorySize64, $p.WorkingSet64`)).trim().split(/\s+/).map(Number);
    return { rss: Math.round(ws / 1048576), private: Math.round(priv / 1048576) };
  }
  return { rss: Math.round(Number((await run('ps', ['-o', 'rss=', '-p', String(pid)])).stdout) / 1024), private: null };
}

/**
 * Its open files: lsof's rows on macOS and Linux; on Windows its handles, which also count threads and events, so
 * they move a little on their own (OPEN_FILES_SLACK).
 */
export async function openFiles(pid: number | undefined): Promise<number> {
  if (WINDOWS) return Number((await powershell(`(Get-Process -Id ${Number(pid)}).HandleCount`)).trim());
  return (await run('lsof', ['-p', String(pid)], { maxBuffer: 1 << 24 })).stdout.trim().split('\n').length - 1;
}
/** What openFiles() counts, for the reports, and how far it may move between two moments with the same files open. */
export const OPEN_FILES = WINDOWS ? 'handles' : 'open files';
export const OPEN_FILES_SLACK = WINDOWS ? 25 : 2;

const NT = `Add-Type -Namespace LT -Name Nt -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'`;
/** Freeze a process: it keeps its connections and answers nothing (SIGSTOP; NtSuspendProcess on Windows). */
export async function freeze(pid: number) {
  if (WINDOWS) await powershell(`${NT}; [void][LT.Nt]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`);
  else process.kill(pid, 'SIGSTOP');
}
/** Let a frozen process go on (SIGCONT; NtResumeProcess on Windows). */
export async function thaw(pid: number) {
  if (WINDOWS) await powershell(`${NT}; [void][LT.Nt]::NtResumeProcess((Get-Process -Id ${pid}).Handle)`);
  else process.kill(pid, 'SIGCONT');
}

/**
 * Keep the computer and its display awake until process `pid` ends (a sleeping computer stops the mics' clock, and a
 * 10-minute conversation lost 590 s that way, TESTING.md §12): caffeinate on macOS, SetThreadExecutionState on Windows,
 * systemd-inhibit on Linux where it is. Returns what does it, or null.
 */
export function keepAwake(pid: number): string | null {
  const start = (cmd: string, args: string[]) => {
    try {
      const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch {
      return false;
    }
  };
  if (process.platform === 'darwin') return start('caffeinate', ['-dis', '-w', String(pid)]) ? 'caffeinate' : null;
  if (WINDOWS) {
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED, held by this PowerShell until the run ends.
    const script = `Add-Type -Namespace LT -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void][LT.Power]::SetThreadExecutionState([uint32]'0x80000003'); Wait-Process -Id ${pid}`;
    return start('powershell.exe', [...PS, script]) ? 'SetThreadExecutionState' : null;
  }
  try {
    execFileSync('which', ['systemd-inhibit'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  return start('systemd-inhibit', ['--what=idle:sleep', '--who=transcriber tests', '--why=a test run', 'tail', `--pid=${pid}`, '-f', '/dev/null']) ? 'systemd-inhibit' : null;
}

/** On Windows: on mains power, and whether the power plan is Power saver (it holds the CPU back), or null if unknown. */
export async function windowsPower(): Promise<{ onAc: boolean | null, saver: boolean | null }> {
  let onAc: boolean | null = null;
  let saver: boolean | null = null;
  try {
    const line = (await powershell(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus`)).trim();
    onAc = line === 'Online' ? true : line === 'Offline' ? false : null;
  } catch {}
  try {
    // The scheme's GUID, not its name, which is in the system's language.
    saver = /a1841308-3541-4fab-bc81-f71556f20b4a/i.test(execFileSync('powercfg', ['/getactivescheme'], { windowsHide: true }).toString());
  } catch {}
  return { onAc, saver };
}
