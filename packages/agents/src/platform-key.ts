const KEY_BYTES = 32;

/**
 * The 32-byte root key, or null when unset or not canonical base64 of 32 bytes
 * (padded or not). Shared by the secret box and run tokens, so a key either
 * serves both or neither.
 */
export function parsePlatformKey(value: string | undefined): Buffer | null {
  if (!value) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== KEY_BYTES) return null;
  // Buffer.from skips what it cannot decode, so only a round trip proves the input was base64.
  const canonical = bytes.toString('base64');
  // '=' only ever appears as trailing padding, so the part before it is the unpadded spelling.
  const unpadded = canonical.split('=')[0];
  if (value !== canonical && value !== unpadded) return null;
  return bytes;
}
