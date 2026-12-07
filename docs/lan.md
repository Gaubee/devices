# 局域网直连（devices lan）

`devices lan` 让同一局域网内的浏览器直接控制本机屏幕，不经过 relay。
它把 screen-relay 的 engine（只监听 127.0.0.1）通过一个本机代理暴露到局域网，
并做 cookie 鉴权、Host 改写和 engine token 注入。

这个功能有两处浏览器安全策略导致的硬约束，踩过一次才通，记录在此。

## 一、必须走 HTTPS：WebCodecs 只在安全上下文可用

screen-relay 的 viewer 用 **WebCodecs** 解码 H.264 画面，入口判断是
`if (!("VideoDecoder" in window)) setStatus("WebCodecs unavailable in this browser")`。

`VideoDecoder` 属于安全上下文（secure context）能力。实测：

| 地址 | `isSecureContext` | `'VideoDecoder' in window` |
| --- | --- | --- |
| `http://192.168.31.162:8081` | false | false |
| `http://127.0.0.1:8081` | true | true |
| `http://localhost:8081` | true | true |
| `https://192.168.31.162:8081`（自签） | true | true |

也就是说，**局域网 IP 上的明文 http 永远跑不了这个 viewer**，它在建立 WebSocket
之前就退出了。回环地址能跑只是因为 localhost 被当作安全上下文，这很容易造成
"本机看着没问题、换台机器就白屏"的误判。

因此 `devices lan` 默认签发自签证书并监听 HTTPS：

- 证书落在 `~/.local/state/gaubee-devices/lan-tls/`
- 首次打开浏览器会提示证书不受信任，选择「高级 → 继续前往」即可
- SAN 覆盖当前所有 IPv4 与 mDNS 主机名；地址变化后自动重签

自签证书同样满足安全上下文（安全上下文看的是 scheme，不是证书是否可信），
所以点过警告之后 WebCodecs 就可用。想用别的反代接管时可以 `--no-tls`，
但要自己保证对外是 HTTPS。

## 二、证书必须用 RSA：ECDSA + TLS 1.3 在本机 Node 上互操作失败

第一版证书用 EC P-256。结果 **Chrome 与 curl 都报 `ERR_SSL_PROTOCOL_ERROR`**，
而 Node 自己的 https 客户端却正常，很容易误判成证书内容有问题。

用 openssl 分层复现后定位到差异只在 TLS 版本：

```
# EC 证书
TLSv1.2 → 握手成功
TLSv1.3 → 服务端回 tlsv1 alert decode error，握手失败

# RSA-2048 证书
TLSv1.2 → 成功
TLSv1.3 → 成功（curl http_code=302）
```

即本机 Node v26 / OpenSSL 3.5.9 在「ECDSA 证书 + TLS 1.3」组合下会向
BoringSSL（Chrome）、LibreSSL（curl/s_client）发出 decode_error 告警；
换成 RSA-2048 后三方全部正常。

所以证书固定用 RSA-2048，并在 `san.txt` 里写入 `v2-rsa2048` 作为方案版本，
一旦换证书方案就会自动重签，不会复用旧证书。

## 三、代理只允许发一个 `\r\n\r\n`：多发 4 字节就等于一个坏帧头

代理是裸 TCP 转发，自己解析 HTTP 头再改写。初版这样取 body：

```ts
const end = head.indexOf('\r\n\r\n');      // 指向终止符起点
const headText = head.subarray(0, end);        // 不含终止符
const rest = head.subarray(end);               // ← 错：还带着 \r\n\r\n
```

随后先写 `rewriteRequestHead()` 的输出（它自己会补一个 `\r\n\r\n`），
再写 `rest`，于是终止符被发了两次：

```
GET /stream?take=1 HTTP/1.1
...
Sec-WebSocket-Protocol: nsl1, bearer.<token>
\r\n\r\n\r\n\r\n      ← 多了 4 字节
```

普通 HTTP 请求下多几个空行无人介意，但 WebSocket 握手之后的那 4 字节会被引擎
当成帧头解析：`0x0d 0x0a 0x0d 0x0a` 意味着 FIN=0、RSV 全置位、opcode=13
（控制帧），正好命中引擎的协议错误文案 **`frag ctl`**，于是刚 101 升级成功就
被 1002 关闭，画面永远是黑的。

修复就一行：`const rest = head.subarray(end + 4)`。
回归测试 `packages/agent/src/local-proxy.test.ts` 断言上游收到的握手头
只能以一个 `\r\n\r\n` 结尾。

## 四、如何验证

协议层（不依赖浏览器，能证明帧真的流到局域网口）：

```bash
curl --noproxy '*' -k 'https://<IP>:8081/?key=<KEY>' -o /dev/null -w '%{http_code}\n'   # 302
```

浏览器层（唯一能证明"真的能看"的方式，必须用带 WebCodecs 的真实浏览器）：

1. 有头 Chrome 打开 `https://<IP>:8081/?key=<KEY>`
2. 点过证书警告后页面应显示镜像画面
3. 控制台检查 `isSecureContext === true`、`'VideoDecoder' in window === true`

注意 headless Chrome 缺少 `VideoDecoder`，用它截图只会得到
"WebCodecs unavailable in this browser" 的黑屏，不能用来验收。

验收通过的形态（有头 Chrome 经 `https://192.168.31.162:8081` 渲染本机屏幕，
画面里的递归镜像即证明帧在实时流动）：

![局域网直连在浏览器中渲染真实屏幕](images/lan-live.png)
