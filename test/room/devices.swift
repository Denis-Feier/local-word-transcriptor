// The Mac half of cables.ts: microphones and speakers with names of our own, laid over a virtual cable (BlackHole), that
// can be taken away and put back like a USB microphone. macOS calls them aggregate devices; Audio MIDI Setup makes the
// same ones by hand.
//
//   devices add <name> <uid of the cable>     devices remove <name>     devices default input|output <name>     devices list
import CoreAudio
import Foundation

let system = AudioObjectID(kAudioObjectSystemObject)

func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
}

func text(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
  var property = address(selector)
  var value: CFString = "" as CFString
  var size = UInt32(MemoryLayout<CFString>.size)
  _ = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(id, &property, 0, nil, &size, $0) }
  return value as String
}

func devices() -> [(id: AudioObjectID, name: String, uid: String)] {
  var property = address(kAudioHardwarePropertyDevices)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(system, &property, 0, nil, &size)
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  AudioObjectGetPropertyData(system, &property, 0, nil, &size, &ids)
  return ids.map { ($0, text($0, kAudioObjectPropertyName), text($0, kAudioDevicePropertyDeviceUID)) }
}

func fail(_ what: String) -> Never {
  FileHandle.standardError.write((what + "\n").data(using: .utf8)!)
  exit(1)
}

func named(_ name: String) -> AudioObjectID {
  guard let device = devices().first(where: { $0.name == name }) else { fail("no device \(name)") }
  return device.id
}

let args = Array(CommandLine.arguments.dropFirst())
var status: OSStatus = 0
switch args.first {
case "add" where args.count == 3:
  let description: [String: Any] = [
    kAudioAggregateDeviceNameKey: args[1],
    kAudioAggregateDeviceUIDKey: "live-transcriber-test-" + args[1],
    kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: args[2]]],
    kAudioAggregateDeviceMainSubDeviceKey: args[2],
    kAudioAggregateDeviceIsPrivateKey: 0, // for every program, and there until it is removed
  ]
  var id = AudioObjectID(0)
  status = AudioHardwareCreateAggregateDevice(description as CFDictionary, &id)
case "remove" where args.count == 2:
  status = AudioHardwareDestroyAggregateDevice(named(args[1]))
case "default" where args.count == 3:
  var property = address(args[1] == "input" ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice)
  var id = named(args[2])
  status = AudioObjectSetPropertyData(system, &property, 0, nil, UInt32(MemoryLayout<AudioObjectID>.size), &id)
case "list":
  for device in devices() { print("\(device.name)\t\(device.uid)") }
default:
  fail("devices add <name> <cable uid> | remove <name> | default input|output <name> | list")
}
if status != 0 { fail("\(args.joined(separator: " ")): error \(status)") }
