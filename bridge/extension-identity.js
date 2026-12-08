import crypto from 'node:crypto';
import path from 'node:path';

// Chrome derives an unpacked extension ID from its absolute directory path.
export function extensionIdForPath(directory) {
  let normalized = path.resolve(directory);
  if (process.platform === 'win32') normalized = normalized.replace(/^([a-z]):/, (_, drive) => drive.toUpperCase() + ':');
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
}
