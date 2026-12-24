// Temporary: devices with names of our own on top of a cable, which can be taken away again.
import CoreAudio
import Foundation
let a = CommandLine.arguments
if a[1] == "add" {
  let d: [String: Any] = [kAudioAggregateDeviceNameKey: a[2], kAudioAggregateDeviceUIDKey: "qa-" + a[2],
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: a[3]]], kAudioAggregateDeviceMainSubDeviceKey: a[3], kAudioAggregateDeviceIsPrivateKey: 0]
  var id = AudioObjectID(0)
  print("add", a[2], AudioHardwareCreateAggregateDevice(d as CFDictionary, &id), id)
} else if a[1] == "list" {
  var p = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &p, 0, nil, &size)
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / 4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &p, 0, nil, &size, &ids)
  for id in ids {
    var out: [String] = []
    for sel in [kAudioObjectPropertyName, kAudioDevicePropertyDeviceUID] {
      var q = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      var s: CFString = "" as CFString
      var n = UInt32(MemoryLayout<CFString>.size)
      _ = withUnsafeMutablePointer(to: &s) { AudioObjectGetPropertyData(id, &q, 0, nil, &n, $0) }
      out.append(s as String)
    }
    print(id, out)
    if a.count > 2 && out[0] == a[2] { print("remove", AudioHardwareDestroyAggregateDevice(id)) }
  }
}
