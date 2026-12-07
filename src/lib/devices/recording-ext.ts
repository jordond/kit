/**
 * The container each platform prefers: the emulator's MP4 (an older emulator only takes `.webm`, and
 * the recording's own `file` says which it wrote), `simctl`'s QuickTime. Light: no devices import.
 */
export const recordingExt = (target: 'ios' | 'ipad' | 'android'): 'mp4' | 'mov' =>
  target === 'android' ? 'mp4' : 'mov'
