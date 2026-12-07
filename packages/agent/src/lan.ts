import { networkInterfaces, hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomToken } from '@gaubee/devices-shared';
import type { Logger } from './log.js';
import { ensureEngine } from './engine.js';
import { ensureLanCert } from './lan-cert.js';
import { startLocalProxy } from './local-proxy.js';
import { isMac, stateDir } from './paths.js';

export interface LanOptions {
  port: number;
  proxyPort: number;
  bind: string;
  /** 默认开启：WebCodecs 只在安全上下文可用，明文 http 下 viewer 无法解码。 */
  tls: boolean;
  json: boolean;
  log: Logger;
}

function lanKey(): string {
  const dir = stateDir();
  const path = join(dir, 'lan.key');
  try {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 16) return existing;
  } catch { /* create */ }
  mkdirSync(dir, { recursive: true });
  const key = randomToken(18);
  writeFileSync(path, key + '\n', { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort */ }
  return key;
}

function ipv4Addresses(): string[] {
  const out: string[] = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (name === 'utun' || name.startsWith('utun')) continue;
      out.push(address.address);
    }
  }
  return out;
}

function localHostName(): string | null {
  if (isMac) {
    try { return execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim() || null; } catch { return null; }
  }
  const name = hostname().replace(/\.local$/i, '');
  return name || null;
}

export async function runLan(options: LanOptions, log: Logger): Promise<void> {
  const engine = await ensureEngine({ port: options.port }, log);
  if (options.proxyPort === options.port) throw new Error('--proxy-port 不能与 --port 相同');
  const key = lanKey();
  const ips = ipv4Addresses();
  const mdnshost = localHostName();
  const lanCert = options.tls ? ensureLanCert(ips, mdnshost) : null;
  const scheme = lanCert ? 'https' : 'http';
  const urls: string[] = [];
  for (const ip of ips) urls.push(`${scheme}://${ip}:${options.proxyPort}/?key=${key}`);
  if (mdnshost) urls.push(`${scheme}://${mdnshost}.local:${options.proxyPort}/?key=${key}`);

  const proxy = startLocalProxy({
    listenHost: options.bind,
    listenPort: options.proxyPort,
    enginePort: engine.port,
    getEngineToken: () => engine.token,
    key,
    tls: lanCert ?? undefined,
    log,
  });

  if (options.json) {
    process.stdout.write(JSON.stringify({ port: engine.port, proxyPort: options.proxyPort, token: engine.token, key, tls: Boolean(lanCert), certDir: lanCert?.dir ?? null, urls }, null, 2) + '\n');
  } else {
    console.log('');
    console.log('  局域网直连已开启（保持此进程运行，Ctrl-C 结束）');
    console.log('');
    for (const url of urls) console.log(`    ${url}`);
    console.log('');
    console.log(`  engine:  http://127.0.0.1:${engine.port}（仅回环，token ${engine.token ? '已注入' : '不需要'}）`);
    if (lanCert) {
      console.log('');
      console.log('  证书: 自签（局域网内由本机生成），首次打开浏览器会提示不安全，');
      console.log('        选择「高级 → 继续前往」即可。必须用 https：屏幕解码依赖');
      console.log('        WebCodecs，只有安全上下文才提供该能力。');
      console.log(`        证书目录: ${lanCert.dir}`);
    }
    if (isMac) console.log('  提示: macOS 需要在「系统设置 > 隐私与安全性」授予启动本命令的终端 App 屏幕录制与辅助功能权限。');
    console.log('');
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => { proxy.close(); resolve(); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
