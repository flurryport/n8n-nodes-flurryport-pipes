const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * A FlurryPORT id as it is written in a URL. The API answers with ids as GUIDs and takes them
 * in routes as Base62, so the node converts on the way back in. The bytes are read in the
 * order .NET's Guid.ToByteArray() gives them, which swaps the first three groups.
 */
export function guidToBase62(guid: string): string {
  const hex = guid.replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new Error(`Not a GUID: ${guid}`);

  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  let value = 0n;
  for (let i = order.length - 1; i >= 0; i--) {
    const at = order[i] * 2;
    value = (value << 8n) | BigInt(parseInt(hex.substring(at, at + 2), 16));
  }
  if (value === 0n) return '0';

  let out = '';
  while (value > 0n) {
    out = ALPHABET[Number(value % 62n)] + out;
    value = value / 62n;
  }
  return out;
}
