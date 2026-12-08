import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const stateDir = process.env.ATB_STATE_DIR || path.join(os.homedir(), '.agent-tab-bridge');

export function readOrCreateKey(name) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, name);
  try {
    fs.writeFileSync(file, crypto.randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const key = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{48}$/.test(key)) throw new Error(`Invalid pairing key file: ${file}`);
  fs.chmodSync(file, 0o600);
  return key;
}
