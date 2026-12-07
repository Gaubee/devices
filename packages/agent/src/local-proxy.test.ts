import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { startLocalProxy } from './local-proxy.js';

/**
 * 回归：WebSocket 握手头只能带一个 \r\n\r\n 终止符。
 *
 * 历史 bug：代理用 head.subarray(end) 取 rest，把原始终止符也带上了，
 * 而 rewriteRequestHead 又会补一个终止符，于是引擎在握手后多读 4 字节
 * （0d 0a 0d 0a）当成 WebSocket 帧头，判为 frag ctl 直接以 1002 关闭。
 */
test('local proxy 转发的 WebSocket 握手头只有一个终止符', async () => {
  const KEY = 'test-key';
  const TOKEN = 'a'.repeat(64);
  const received: Buffer[] = [];

  const sink = net.createServer((socket) => {
    socket.on('data', (chunk) => received.push(Buffer.from(chunk)));
  });
  await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const enginePort = (sink.address() as net.AddressInfo).port;

  const proxy = startLocalProxy({
    listenHost: '127.0.0.1',
    listenPort: 0,
    enginePort,
    key: KEY,
    getEngineToken: () => TOKEN,
    log: { debug() {}, info() {}, warn() {}, error() {} } as never,
  });
  await new Promise<void>((resolve) => proxy.once('listening', () => resolve()));
  const proxyPort = (proxy.address() as net.AddressInfo).port;

  const client = net.connect({ host: '127.0.0.1', port: proxyPort }, () => {
    client.write(
      [
        'GET /stream?take=1 HTTP/1.1',
        `Host: 127.0.0.1:${proxyPort}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Protocol: nsl1',
        `Cookie: gd_lan=${KEY}`,
        '',
        '',
      ].join('\r\n'),
    );
  });
  client.on('error', () => {});

  await new Promise((resolve) => setTimeout(resolve, 150));
  client.destroy();
  sink.close();
  proxy.close();

  const upstream = Buffer.concat(received);
  const text = upstream.toString('latin1');
  assert.ok(text.includes(`bearer.${TOKEN}`), '应注入 engine token');

  const tail = text.slice(text.indexOf('\r\n\r\n'));
  assert.equal(tail, '\r\n\r\n', '握手头后不应再有多余的终止符字节');
});
