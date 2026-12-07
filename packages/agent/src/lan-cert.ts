import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './paths.js';

export interface LanCert {
  key: string;
  cert: string;
  /** 生成位置，便于在提示里告诉用户怎么信任证书。 */
  dir: string;
}

/** 自签证书有效期；Chrome 对公有 CA 限制 398 天，自签不受限，取一年便于轮换。 */
const CERT_DAYS = '365';

/**
 * 证书方案版本，写进 san.txt 参与缓存比对。
 *
 * v1 用的是 EC P-256，实测本机 Node/OpenSSL 3.5.9 在「ECDSA 证书 + TLS 1.3」
 * 下会让 Chrome / curl 握手失败（服务端回 decode_error 告警），改用 RSA-2048
 * 后 TLS 1.3 恢复正常。改版本号即可让旧 EC 证书自动失效重签。
 */
const CERT_SCHEME = 'v2-rsa2048';

function sanFor(ips: string[], mdnsHost: string | null): string {
  const parts = new Set<string>(['IP:127.0.0.1', 'DNS:localhost']);
  for (const ip of ips) parts.add(`IP:${ip}`);
  if (mdnsHost) parts.add(`DNS:${mdnsHost}.local`);
  return [...parts].join(',');
}

/**
 * 生成或复用局域网自签证书。
 *
 * 为什么局域网必须走 https：画面用 WebCodecs（VideoDecoder）解码，而 WebCodecs
 * 只在安全上下文存在；http://<局域网 IP> 不是安全上下文，VideoDecoder 直接缺失，
 * viewer 会在建立 WebSocket 之前就放弃（页面上表现为
 * "WebCodecs unavailable in this browser"）。https 即使证书自签也算安全上下文，
 * 用户点一次「继续前往」即可，这是局域网直连能真正跑起来的唯一路径。
 *
 * SAN 里带上当前所有 IPv4 与 mDNS 主机名；地址变化后重新签发，避免浏览器因为
 * IP 不匹配而拒绝 TLS（这不会影响安全上下文判定，但会多一层警告）。
 */
export function ensureLanCert(ips: string[], mdnsHost: string | null): LanCert {
  const dir = join(stateDir(), 'lan-tls');
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const sanPath = join(dir, 'san.txt');
  const san = sanFor(ips, mdnsHost);

  const cached = (() => {
    try {
      if (!existsSync(keyPath) || !existsSync(certPath) || !existsSync(sanPath)) return null;
      if (readFileSync(sanPath, 'utf8').trim() !== `${CERT_SCHEME}\n${san}`) return null;
      const key = readFileSync(keyPath, 'utf8');
      const cert = readFileSync(certPath, 'utf8');
      if (!key.includes('PRIVATE KEY') || !cert.includes('CERTIFICATE')) return null;
      return { key, cert, dir };
    } catch {
      return null;
    }
  })();
  if (cached) return cached;

  mkdirSync(dir, { recursive: true });
  execFileSync('/usr/bin/openssl', [
    'req', '-x509',
    '-newkey', 'rsa:2048',
    '-nodes',
    '-keyout', keyPath,
    '-out', certPath,
    '-days', CERT_DAYS,
    '-subj', '/CN=Gaubee Devices LAN',
    '-addext', `subjectAltName=${san}`,
  ], { stdio: 'pipe' });
  chmodSync(keyPath, 0o600);
  writeFileSync(sanPath, `${CERT_SCHEME}\n${san}\n`, { mode: 0o600 });

  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8'), dir };
}
