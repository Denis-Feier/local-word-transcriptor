# The Windows half of cables.ts: takes a microphone away from every program and gives it back, as "Disable" in the
# system's sound settings does, also while it is in use. (Its driver cannot be switched off then.)
#
#   devices.ps1 remove|add "<the microphone's name>"
param([ValidateSet('remove', 'add')][string]$What, [string]$Name)
$ErrorActionPreference = 'Stop'
# Windows has no documented call for it: this is the one its own sound settings use. Only the last method is needed,
# but the eleven before it have to be there for its place in the table.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("870af99c-171d-4f9e-af0d-e63df40c2bc9")]
class PolicyConfigClient { }

[ComImport, Guid("f8679f50-850a-41cf-9c72-430f290290c8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IPolicyConfig {
  void GetMixFormat();
  void GetDeviceFormat();
  void ResetDeviceFormat();
  void SetDeviceFormat();
  void GetProcessingPeriod();
  void SetProcessingPeriod();
  void GetShareMode();
  void SetShareMode();
  void GetPropertyValue();
  void SetPropertyValue();
  void SetDefaultEndpoint();
  [PreserveSig] int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string id, [MarshalAs(UnmanagedType.Bool)] bool visible);
}

public static class Endpoint {
  public static int Show(string id, bool visible) { return ((IPolicyConfig)new PolicyConfigClient()).SetEndpointVisibility(id, visible); }
}
'@
$device = Get-PnpDevice -Class AudioEndpoint | Where-Object FriendlyName -eq $Name | Select-Object -First 1
if (!$device) { throw "no device $Name" }
$result = [Endpoint]::Show(($device.InstanceId -replace '^SWD\\MMDEVAPI\\', ''), $What -eq 'add')
if ($result -ne 0) { throw ('{0} {1}: error 0x{2:X8}' -f $What, $Name, $result) }
