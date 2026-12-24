# Temporary: what stops the Windows installer over an app that is open.
param([string]$Open)
$setup = (Get-ChildItem last\*.exe).FullName
$dir = "$env:LOCALAPPDATA\Programs\Live Transcriber"
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class W {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<string> Texts(int pid) {
    var all = new List<string>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid) { var s = new StringBuilder(500); GetWindowText(h, s, 500); all.Add("window: " + s); EnumChildWindows(h, (c, m) => { var t = new StringBuilder(1000); GetWindowText(c, t, 1000); if (t.Length > 0) all.Add("  " + t); return true; }, IntPtr.Zero); } return true; }, IntPtr.Zero);
    return all;
  }
  [StructLayout(LayoutKind.Sequential)] struct UP { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME t; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PI { public UP p; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string app; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string svc; public int type; public uint status; public uint session; [MarshalAs(UnmanagedType.Bool)] public bool r; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string k);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] f, uint a, IntPtr b, uint c, string[] d);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint need, ref uint n, [In, Out] PI[] i, ref uint why);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  public static string Who(string file) {
    uint h; RmStartSession(out h, 0, Guid.NewGuid().ToString()); RmRegisterResources(h, 1, new[] { file }, 0, IntPtr.Zero, 0, null);
    uint need, n = 20, why = 0; var i = new PI[20]; int e = RmGetList(h, out need, ref n, i, ref why); RmEndSession(h);
    var s = "error " + e + ":"; for (int k = 0; k < n; k++) s += " " + i[k].app + " (" + i[k].p.pid + ")"; return s;
  }
}
'@
function Say($x) { "$(Get-Date -Format HH:mm:ss) $x" }
Start-Process $setup '/S' -Wait; Say 'the old one is installed'
Start-Process "$dir\Live Transcriber.exe"; Start-Sleep 20
if ($Open -eq 'no') { Get-Process 'Live Transcriber' | Where-Object MainWindowHandle -ne 0 | ForEach-Object { $_.CloseMainWindow() }; Start-Sleep 12 }
Say "running before the update: $(@(Get-Process 'Live Transcriber' -ErrorAction SilentlyContinue).Count)"
$p = Start-Process $setup '/S' -PassThru; $null = $p.Handle
for ($i = 0; $i -lt 160; $i++) {
  Start-Sleep 1
  if ($p.HasExited) { Say "the installer ended with $($p.ExitCode)"; break }
  $texts = [W]::Texts($p.Id) | Where-Object { $_ -ne 'window: ' -and $_ -notmatch 'IME|MSCTF|verifying installer|Please wait while Setup|unpacking data' }
  if ($texts) {
    Say 'it asks:'; $texts
    Get-CimInstance Win32_Process | Where-Object { $_.Path -like "$dir*" -or $_.CommandLine -like '*Live*' } | ForEach-Object { "process $($_.ProcessId) $($_.Name) $($_.CommandLine)" }
    $busy = 0
    Get-ChildItem $dir -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { try { $f = [IO.File]::Open($_.FullName, 'Open', 'ReadWrite', 'None'); $f.Close() } catch { $busy++; if ($busy -le 12) { "busy: $($_.FullName): $($_.Exception.InnerException.Message) $([W]::Who($_.FullName))" } } }
    "$busy busy files of $(@(Get-ChildItem $dir -Recurse -File).Count)"; Get-ChildItem $dir | Select-Object -First 30 | ForEach-Object { "  $($_.Name)" }
    Get-ChildItem $env:TEMP -Filter 'ns*' -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 15 | ForEach-Object { "  temp: $($_.FullName)" }
    break
  }
}
if (!$p.HasExited) { $p.Kill() }
