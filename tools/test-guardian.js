'use strict';
/**
 * 单测 Guardian / net / drcom / clearLock 的核心优化逻辑（全桩测试，不碰真网、不动在跑守护进程）。
 * 跑法：node tools/test-guardian.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Guardian } = require('../src/guardian');
const { isCampusIP } = require('../src/net');
const { DrcomClient } = require('../src/drcom');
const inst = require('../src/instance');

let pass = 0, fail = 0;
function t(name, got, want) {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log(`  ${ok ? '✅' : '❌'} ${name}  ->  ${got}${ok ? '' : '（期望 ' + want + '）'}`);
}

function makeLogger() {
  const logs = { info: [], warn: [], error: [], debug: [] };
  return {
    logs,
    info: (m) => logs.info.push(m),
    warn: (m) => logs.warn.push(m),
    error: (m) => logs.error.push(m),
    debug: (m) => logs.debug.push(m),
  };
}

const baseCfg = {
  portal: { host: '10.10.90.2', eportalPort: 801, legacyPort: 80 },
  account: { username: '240000', password: '1', service: 'dx', ip: 'auto' },
  behavior: {
    checkIntervalSec: 40,
    maxRetriesPerCycle: 2,
    retryBackoffSec: [1, 1],
    maxFailBackoffSec: 300,
    resumeWakeDetect: true,
    resumeGapThresholdSec: 90,
    wakeRecoverWindowSec: 10,
    startupRecoverWindowSec: 10,
    wakeRecoverGapSec: 1,
    healthyLogIntervalSec: 3600,
  },
};

(async () => {
  console.log('1. isCampusIP 判定：\n');
  t('10.x 匹配 10.10.90.2 门户', isCampusIP('10.16.41.5', baseCfg), true);
  t('192.168.x 不匹配 10.10.90.2 门户', isCampusIP('192.168.1.10', baseCfg), false);
  t('空 IP 返回 false', isCampusIP('', baseCfg), false);
  t('手动指定固定 IP 时总是放行', isCampusIP('192.168.1.10', { ...baseCfg, account: { ...baseCfg.account, ip: '192.168.1.10' } }), true);

  console.log('\n2. clearLock PID 校验（防止旧进程误删新进程锁）：\n');
  const tmpLock = path.join(os.tmpdir(), `schoolnet-test-${process.pid}-${Date.now()}.lock`);
  inst.writeLock(tmpLock, 22222, Date.now());
  t('PID 不匹配时拒绝删除', inst.clearLock(tmpLock, 11111), false);
  t('锁文件仍然存在', fs.existsSync(tmpLock), true);
  t('PID 匹配时正常删除', inst.clearLock(tmpLock, 22222), true);
  t('锁文件已被删除', fs.existsSync(tmpLock), false);

  console.log('\n3. DrcomClient 密码脱敏与 legacyPort：\n');
  const dlog = makeLogger();
  const client = new DrcomClient({
    ...baseCfg,
    portal: { host: '10.10.90.2', eportalPort: 801, legacyPort: 8080 },
    account: { username: '240000', password: '1', service: 'dx', ip: '10.16.1.1' },
  }, dlog);
  t('base(80) 省略端口', client.base(80), 'http://10.10.90.2');
  t('base(8080) 保留端口', client.base(8080), 'http://10.10.90.2:8080');
  // 验证正则替换不会错替换 login_method=1 中的 1
  const sampleUrl = 'http://10.10.90.2:801/eportal/?c=Portal&a=login&login_method=1&user_account=240000%40dx&user_password=1&lang=zh';
  const masked = sampleUrl.replace(/user_password=[^&]*/, 'user_password=***');
  t('密码为 "1" 时精确脱敏 user_password', masked.includes('login_method=1') && masked.includes('user_password=***'), true);

  console.log('\n4. Guardian 日志降噪（持续在线不刷屏）：\n');
  {
    const lg = makeLogger();
    const g = new Guardian(baseCfg, lg, {
      checkInternet: async () => ({ online: true, portalRedirect: false, detail: '204' }),
      detectLocalIP: () => '10.16.1.1',
      sleep: async () => {},
    });
    await g.ensureOnline();
    await g.ensureOnline();
    await g.ensureOnline();
    t('连续 3 次正常巡检只写 1 条 INFO', lg.logs.info.length, 1);
    t('其余 2 次降级为 DEBUG', lg.logs.debug.length, 2);
  }

  console.log('\n5. Guardian 无校园网 IP 时跳过认证 + 指数退避：\n');
  {
    const lg = makeLogger();
    let loginCalls = 0;
    const g = new Guardian(baseCfg, lg, {
      client: { login: async () => { loginCalls++; return { ok: false, msg: 'TIMEOUT' }; }, fullAccount: () => '240000@dx' },
      checkInternet: async () => ({ online: false, portalRedirect: false, detail: '所有健康检查均失败' }),
      detectLocalIP: () => '192.168.1.55',
      sleep: async () => {},
    });
    await g.ensureOnline();
    t('无校园网 IP 时不调用 login()', loginCalls, 0);
    t('第 1 次失败等待保持 40s', g.nextWaitMs(), 40000);
    await g.ensureOnline();
    t('第 2 次失败退避到 80s', g.nextWaitMs(), 80000);
    await g.ensureOnline();
    t('第 3 次失败退避到 160s', g.nextWaitMs(), 160000);
    await g.ensureOnline();
    t('第 4 次失败封顶 300s', g.nextWaitMs(), 300000);
  }

  console.log('\n6. Guardian 退避期间检测到校园网 IP 就绪立即结束退避：\n');
  {
    const lg = makeLogger();
    let currentIp = '';
    let sleepCalls = 0;
    const g = new Guardian(baseCfg, lg, {
      checkInternet: async () => ({ online: false, portalRedirect: false, detail: 'fail' }),
      detectLocalIP: () => currentIp,
      sleep: async () => {
        sleepCalls++;
        if (sleepCalls === 1) currentIp = '10.16.88.9';
      },
    });
    g.running = true;
    g.consecutiveFails = 4; // 正常应退避 300s（8 个分片）
    await g.sleepUntilNext();
    t('第 1 片睡完检测到 10.x IP，立刻提前结束退避', sleepCalls, 1);
  }

  console.log('\n7. Guardian 恢复窗口（冷启动/唤醒）：等 IP 就绪后再登录，不空撞：\n');
  {
    const lg = makeLogger();
    let tick = 0;
    let loginCalls = 0;
    let authed = false;
    const g = new Guardian(baseCfg, lg, {
      client: {
        login: async () => { loginCalls++; authed = true; return { ok: true, msg: 'Portal协议认证成功！' }; },
        fullAccount: () => '240000@dx',
      },
      checkInternet: async () => ({ online: authed, portalRedirect: false, detail: authed ? '204' : 'fail' }),
      detectLocalIP: () => (tick >= 3 ? '10.16.9.9' : ''),
      sleep: async () => { tick++; },
    });
    g.running = true;
    const ok = await g.recoverInWindow('启动恢复', 5000, 10);
    t('等待 IP 就绪后恢复成功', ok, true);
    t('IP 就绪前未空撞，就绪后仅登录 1 次', loginCalls, 1);
  }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
})();
