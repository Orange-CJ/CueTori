/** @param {Buffer} header @param {number} size @param {boolean} model */
export function hasGgufHeader(header, size, model) {
  // The pinned loader requires GGUF v3. A prompt needs feat, embedding, tokens and text.
  if (header.length !== 24 || header.toString('latin1', 0, 4) !== 'GGUF' || header.readUInt32LE(4) !== 3) return false
  const tensors = header.readBigInt64LE(8)
  const metadata = header.readBigInt64LE(16)
  // Minimum bytes per tensor descriptor and metadata entry, excluding names and tensor data.
  return tensors >= (model ? 1n : 4n) && metadata >= (model ? 1n : 0n) &&
    tensors * 24n + metadata * 13n <= BigInt(size - 24)
}
