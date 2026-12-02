import { Buffer } from 'node:buffer';
import { gunzip } from 'node:zlib';
import nbt from 'prismarine-nbt';

// Bound both representations before passing bytes to a parser. In particular,
// prismarine-nbt's gzip handling does not impose an output limit.
export const SCHEMATIC_NBT_LIMIT = 32 * 1024 * 1024;

export async function boundedNbtBytes(input) {
  const bytes = input instanceof ArrayBuffer ? Buffer.from(input) : input;
  if (!Buffer.isBuffer(bytes)) throw new TypeError('Schematic NBT must be a Buffer or ArrayBuffer');
  if (bytes.length > SCHEMATIC_NBT_LIMIT) throw new Error('Schematic NBT input exceeds size limit');
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const result = await new Promise((resolve, reject) => {
    gunzip(bytes, { maxOutputLength: SCHEMATIC_NBT_LIMIT }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
  });
  // Otherwise prismarine-nbt would transparently inflate a second, unbounded layer.
  if (result[0] === 0x1f && result[1] === 0x8b) throw new Error('Nested gzip schematic NBT is not supported');
  return result;
}

export async function parseBoundedNbt(input) {
  return nbt.parse(await boundedNbtBytes(input));
}
