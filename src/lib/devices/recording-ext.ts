/** The container each platform writes: the emulator's WebM, `simctl`'s H.264 QuickTime. Light: no devices import. */
export const recordingExt = (target: 'ios' | 'ipad' | 'android'): 'webm' | 'mov' =>
  target === 'android' ? 'webm' : 'mov'
