/** Minimal APK-shaped zips: just a central directory (and the v2/v3 signing block magic), enough for `isSignedApk`. */

function centralDirectory(name: string): Buffer {
  const b = Buffer.alloc(46 + name.length)
  b.writeUInt32LE(0x02014b50, 0)
  b.writeUInt16LE(name.length, 28)
  Buffer.from(name).copy(b, 46)
  return b
}

function endRecord(offset: number, size: number): Buffer {
  const b = Buffer.alloc(22)
  b.writeUInt32LE(0x06054b50, 0)
  b.writeUInt16LE(1, 10)
  b.writeUInt32LE(size, 12)
  b.writeUInt32LE(offset, 16)
  return b
}

/** `v1`: a META-INF certificate entry. `v2`: the APK Sig Block 42 magic before the central directory. `unsigned`: neither. */
export function fakeApk(kind: 'v1' | 'v2' | 'unsigned'): Buffer {
  if (kind === 'v2') {
    const magic = Buffer.from('APK Sig Block 42')
    const cd = centralDirectory('classes.dex')
    return Buffer.concat([magic, cd, endRecord(magic.length, cd.length)])
  }
  const cd = centralDirectory(kind === 'v1' ? 'META-INF/CERT.RSA' : 'classes.dex')
  return Buffer.concat([cd, endRecord(0, cd.length)])
}
