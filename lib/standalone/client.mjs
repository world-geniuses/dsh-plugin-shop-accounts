import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../store.mjs';

export const endpointFile = (dir = dataDir()) => join(dir, '.shelfhub', 'service.json');
export function endpoint() {
  try {
    const info = JSON.parse(readFileSync(endpointFile(), 'utf8'));
    if (/^[a-f0-9]{64}$/.test(info.token) && Number.isInteger(info.port) && info.port > 0 && info.port <= 65535) return info;
  } catch {}
  throw Error('请先启动 ShelfHub Accounts 本地服务');
}
export async function request(action, args = {}) {
  const {port, token} = endpoint();
  const response = await fetch('http://127.0.0.1:' + port + '/api', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
    headers: {authorization: 'Bearer ' + token, 'content-type':'application/json'},
    body: JSON.stringify({action, args})
  }).catch(() => { throw Error('未连接到本地服务，请检查服务进程'); });
  const {ok, data, error, code} = await response.json();
  if (!ok) throw Object.assign(Error(error), {code});
  return data;
}
