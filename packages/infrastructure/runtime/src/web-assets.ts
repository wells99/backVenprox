import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { ConfigurationError } from './config.js';

const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
export async function webAssets(directory: string) {
  const root = await realpath(resolve(directory));
  if (!(await stat(resolve(root, 'index.html'))).isFile()) throw new ConfigurationError('WEB_DIST_DIR');
  return async (url: string) => {
    let path: string;
    try { path = decodeURIComponent(url.split('?')[0]!); } catch { return undefined; }
    if (path.includes('\\') || path.includes('\0') || path.split('/').some(part => part.startsWith('.'))) return undefined;
    const candidate = resolve(root, '.' + path);
    const file = await realpath(candidate).catch(() => undefined);
    const rel = relative(root, file ?? candidate);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return undefined;
    const extension = extname(path);
    const target = file && (await stat(file)).isFile() ? file : extension ? undefined : resolve(root, 'index.html');
    if (!target || !types[extname(target)]) return undefined;
    return { body: await readFile(target), contentType: types[extname(target)]!, cacheControl: target === resolve(root, 'index.html') ? 'no-store' : 'public, max-age=3600' };
  };
}
