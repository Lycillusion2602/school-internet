'use strict';
/**
 * 网络模块：连通性探测、本机 IP 识别、校园网段判断
 */
const os = require('os');
const { request, sleep } = require('./util');

function evaluateProbe(url, r, portalHost) {
  if (!r || !r.ok) return null;

  // 被重定向到门户 = 明确未认证（且确认在校园网内）
  if (r.status >= 300 && r.status < 400) {
    const loc = r.location || '';
    if (portalHost && loc.includes(portalHost)) {
      return { online: false, portalRedirect: true, detail: '重定向到门户: ' + loc };
    }
    return null;
  }

  if (r.status === 204) return { online: true, portalRedirect: false, detail: '204 @ ' + url };
  if (r.status === 200) {
    const t = (r.text || '').trim();
    if (/connecttest\.com/.test(url)) {
      return /Microsoft Connect Test/i.test(t) ? { online: true, portalRedirect: false, detail: 'msft 200' } : null;
    }
    if (/captive\.apple\.com/.test(url)) {
      return /Success/i.test(t) ? { online: true, portalRedirect: false, detail: 'apple 200' } : null;
    }
    if (t.length > 0) return { online: true, portalRedirect: false, detail: '200 @ ' + url };
  }
  return null;
}

/**
 * 检测是否有真正的互联网（而非被 Portal 劫持）。
 * 并发探测所有健康检查 URL，任一得到明确结论（在线或重定向到门户）即短路返回并取消其余请求，
 * 避免断网时串行等待多个超时（从 15s 压到 <=5s）。
 * 返回 { online:boolean, portalRedirect:boolean, detail:string }
 */
function checkInternet(cfg) {
  const urls = (cfg.healthCheckUrls && cfg.healthCheckUrls.length)
    ? cfg.healthCheckUrls
    : ['http://connectivitycheck.gstatic.com/generate_204'];
  const timeout = (cfg.behavior && cfg.behavior.connectivityTimeoutMs) || 5000;
  const portalHost = cfg.portal && cfg.portal.host;

  return new Promise((resolve) => {
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    let settled = false;
    let remaining = urls.length;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (ac) {
        try { ac.abort(); } catch (_) {}
      }
      resolve(result);
    };

    for (const url of urls) {
      request(url, { timeout, signal: ac ? ac.signal : undefined }).then((r) => {
        if (settled) return;
        const verdict = evaluateProbe(url, r, portalHost);
        if (verdict) {
          finish(verdict);
          return;
        }
        remaining--;
        if (remaining <= 0) {
          finish({ online: false, portalRedirect: false, detail: '所有健康检查均失败' });
        }
      });
    }
  });
}

/**
 * 识别本机在校园网上的 IPv4 地址。
 * 过滤虚拟网卡与 169.254.x.x (APIPA 链路本地地址)，优先返回 10.x 地址（校园网段）。
 */
function detectLocalIP() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  const VIRTUAL = /vmware|virtualbox|vethernet|hyper-v|loopback|radmin|tap|docker|wsl|bluetooth|wi-?fi direct/i;

  for (const [name, list] of Object.entries(ifaces)) {
    if (VIRTUAL.test(name)) continue;
    for (const a of (list || [])) {
      const fam = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : '');
      if (fam !== 'IPv4' || a.internal) continue;
      // 过滤 Windows DHCP 失败时生成的链路本地地址（APIPA）
      if (a.address.startsWith('169.254.')) continue;
      candidates.push({ name, address: a.address });
    }
  }
  if (!candidates.length) return '';

  // 优先 10.x（校园网典型网段）
  const ten = candidates.find(c => c.address.startsWith('10.'));
  if (ten) return ten.address;
  // 其次 172.16-31 / 192.168
  const priv = candidates.find(c => /^172\.(1[6-9]|2\d|3[01])\./.test(c.address) || c.address.startsWith('192.168.'));
  return (priv || candidates[0]).address;
}

/**
 * 判断本机 IP 是否大概率处于校园网内（用于断网时避免在家庭 WiFi/无网卡状态下空撞门户）。
 */
function isCampusIP(ip, cfg) {
  if (!ip) return false;
  const cfgIp = cfg && cfg.account && cfg.account.ip;
  if (cfgIp && cfgIp !== 'auto') return true;
  const portalHost = (cfg && cfg.portal && cfg.portal.host) || '';
  if (portalHost.startsWith('10.')) return ip.startsWith('10.');
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(portalHost)) return /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  if (portalHost.startsWith('192.168.')) return ip.startsWith('192.168.');
  return true;
}

module.exports = { checkInternet, detectLocalIP, isCampusIP, sleep };
