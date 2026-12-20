'use strict';
/**
 * 守护进程：周期性检测网络，掉线自动重连，开机与休眠唤醒后智能恢复。
 */
const { checkInternet, detectLocalIP, isCampusIP } = require('./net');
const { DrcomClient } = require('./drcom');
const { sleep } = require('./util');

function todayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

class Guardian {
  constructor(cfg, logger, deps = {}) {
    this.cfg = cfg;
    this.log = logger;
    this.client = deps.client || new DrcomClient(cfg, logger);
    this.checkNet = deps.checkInternet || checkInternet;
    this.detectIP = deps.detectLocalIP || detectLocalIP;
    this.wait = deps.sleep || sleep;
    this.onDailyTick = deps.onDailyTick || null;

    const b = cfg.behavior || {};
    this.intervalMs = (b.checkIntervalSec || 40) * 1000;
    this.maxRetries = b.maxRetriesPerCycle || 3;
    this.backoff = (b.retryBackoffSec && b.retryBackoffSec.length) ? b.retryBackoffSec : [2, 5, 10];
    // 连续失败时的循环退避上限（默认 5 分钟），避免不在校园网时高频空转
    this.maxFailIntervalMs = (b.maxFailBackoffSec || 300) * 1000;
    // 休眠唤醒判定：正常每 intervalMs 检查一次，若单次"睡眠窗"远超阈值 = 系统经历过挂起
    this.detectWake = b.resumeWakeDetect !== false;
    this.wakeThresholdMs = (b.resumeGapThresholdSec || 90) * 1000;
    // 唤醒 / 冷启动的恢复窗口：给网卡（尤其 WiFi/DHCP）留足时间，避免刚就绪前空撞超时
    this.wakeWindowMs = (b.wakeRecoverWindowSec || 90) * 1000;
    this.startupWindowMs = (b.startupRecoverWindowSec || Math.min(b.wakeRecoverWindowSec || 90, 60)) * 1000;
    this.wakeGapMs = (b.wakeRecoverGapSec || 4) * 1000;
    // 持续在线时的降噪心跳日志间隔（默认 1 小时）
    this.healthyLogIntervalMs = (b.healthyLogIntervalSec || 3600) * 1000;

    this.running = false;
    this.lastOnline = null;
    this.lastHealthyLogAt = 0;
    this.healthyChecksSinceLog = 0;
    this.consecutiveFails = 0;
    this.lastPruneDay = todayKey();
    this.stats = { checks: 0, relogins: 0, wakeRecover: 0, fails: 0, startedAt: Date.now() };
  }

  /** 记录在线状态：仅在状态变化、显式触发或达到小时摘要间隔时写 INFO，减少日志噪音 */
  recordHealthy(detail, reason = '') {
    const now = Date.now();
    this.consecutiveFails = 0;
    const stateChanged = this.lastOnline !== true;
    this.lastOnline = true;

    if (stateChanged || reason) {
      this.healthyChecksSinceLog = 0;
      this.lastHealthyLogAt = now;
      this.log.info(`✅ 网络正常 (${detail})${reason ? ' [' + reason + ']' : ''}`);
      return;
    }

    this.healthyChecksSinceLog++;
    if (now - this.lastHealthyLogAt >= this.healthyLogIntervalMs) {
      const count = this.healthyChecksSinceLog;
      this.healthyChecksSinceLog = 0;
      this.lastHealthyLogAt = now;
      this.log.info(`✅ 网络持续正常 (${detail}) [近 1 小时巡检 ${count} 次均正常]`);
    } else {
      this.log.debug(`✅ 网络正常 (${detail})`);
    }
  }

  /** 计算连续失败时的目标等待时长（指数退避，封顶 maxFailIntervalMs） */
  nextWaitMs() {
    if (this.consecutiveFails <= 1) return this.intervalMs;
    const factor = Math.min(8, Math.pow(2, this.consecutiveFails - 1));
    return Math.min(this.intervalMs * factor, this.maxFailIntervalMs);
  }

  /** 确保在线：先探测，断了且在校园网内才登录；带重试。 */
  async ensureOnline(reason = '') {
    const net = await this.checkNet(this.cfg);
    this.stats.checks++;

    if (net.online) {
      this.recordHealthy(net.detail, reason);
      return true;
    }

    const ip = this.detectIP(this.cfg);
    const onCampus = !!net.portalRedirect || isCampusIP(ip, this.cfg);
    const stateChanged = this.lastOnline !== false;
    this.lastOnline = false;

    if (!onCampus) {
      this.consecutiveFails++;
      const nextSec = Math.round(this.nextWaitMs() / 1000);
      const msg = `⚠️  网络不通 (${net.detail})，当前无校园网 IP（本机 IP: ${ip || '无'}），跳过认证（${nextSec}s 后复检）${reason ? ' [' + reason + ']' : ''}`;
      if (stateChanged || this.consecutiveFails <= 2 || this.consecutiveFails % 6 === 0) {
        this.log.warn(msg);
      } else {
        this.log.debug(msg);
      }
      return false;
    }

    this.log.warn(`⚠️  网络不通 (${net.detail})${reason ? ' [' + reason + ']' : ''} — 开始重连`);
    if (ip) this.log.info(`本机 IP: ${ip}`);

    for (let i = 0; i < this.maxRetries; i++) {
      const res = await this.client.login();
      if (res.needConfig) {
        this.log.error('❌ ' + res.msg);
        return false;
      }
      if (res.ok) {
        this.stats.relogins++;
        const tag = res.already ? '已在线' : '登录成功';
        this.log.info(`✅ ${tag}: ${res.msg}`);
        // 登录后二次确认
        await this.wait(1200);
        const after = await this.checkNet(this.cfg);
        if (after.online) {
          this.consecutiveFails = 0;
          this.lastOnline = true;
          this.lastHealthyLogAt = Date.now();
          this.healthyChecksSinceLog = 0;
          this.log.info(`✅ 认证后网络已通 (${after.detail})`);
          return true;
        }
        this.log.warn(`登录返回成功但网络仍不通，继续重试… (${after.detail})`);
      } else {
        this.log.warn(`登录失败(${i + 1}/${this.maxRetries}): ${res.msg}`);
      }
      if (i < this.maxRetries - 1) {
        const wait = this.backoff[Math.min(i, this.backoff.length - 1)];
        await this.wait(wait * 1000);
      }
    }
    this.stats.fails++;
    this.consecutiveFails++;
    this.log.error(`❌ 本轮重连失败（已重试 ${this.maxRetries} 次）`);
    return false;
  }

  /**
   * 窗口恢复流程（用于休眠唤醒与开机冷启动）。
   * 在网卡（尤其 WiFi/DHCP）尚未拿到校园网 IP 时不空撞门户，等就绪后立即认证。
   */
  async recoverInWindow(label, windowMs, gapMs) {
    const deadline = Date.now() + windowMs;
    let attempt = 0;
    let waitedForIp = false;

    while (Date.now() < deadline && this.running) {
      attempt++;
      const net = await this.checkNet(this.cfg);
      this.stats.checks++;
      if (net.online) {
        this.recordHealthy(net.detail, `${label}第 ${attempt} 次探测`);
        return true;
      }

      const ip = this.detectIP(this.cfg);
      const onCampus = !!net.portalRedirect || isCampusIP(ip, this.cfg);
      if (!onCampus) {
        if (!waitedForIp) {
          this.log.info(`${label}：等待网卡获取校园网 IP（当前: ${ip || '无'}）…`);
          waitedForIp = true;
        }
        await this.wait(gapMs);
        continue;
      }

      this.log.info(`${label}第 ${attempt} 次：已获取校园网 IP (${ip || '门户重定向'})，尝试认证…`);
      const res = await this.client.login();
      if (res.needConfig) {
        this.log.error('❌ ' + res.msg);
        return false;
      }
      if (res.ok) {
        this.stats.relogins++;
        this.log.info(`✅ ${res.already ? '会话仍在线' : '重新认证成功'}: ${res.msg}`);
        await this.wait(1500);
        const after = await this.checkNet(this.cfg);
        if (after.online) {
          this.consecutiveFails = 0;
          this.lastOnline = true;
          this.lastHealthyLogAt = Date.now();
          this.healthyChecksSinceLog = 0;
          this.log.info(`✅ ${label}完成 (${after.detail})`);
          return true;
        }
      } else {
        this.log.warn(`认证未成功：${res.msg}`);
      }
      await this.wait(gapMs);
    }

    this.log.warn(`${label}窗口内仍未成功，转常规重连流程`);
    return this.ensureOnline(`${label}后常规重连`);
  }

  /** 休眠唤醒后的专用恢复流程 */
  async recoverAfterWake(gapMs) {
    this.stats.wakeRecover++;
    const mins = Math.max(1, Math.round(gapMs / 60000));
    this.log.info(`💤➡️⏰ 检测到休眠唤醒（睡眠约 ${mins} 分钟），开始恢复…`);
    return this.recoverInWindow('唤醒恢复', this.wakeWindowMs, this.wakeGapMs);
  }

  /**
   * 睡眠等待下一轮检测。
   * 处于退避期时按 intervalMs 分片睡眠：既保持每片都能准确检测休眠唤醒，
   * 又能在退避期间一旦发现校园网 IP 恢复就提前结束等待。
   * 返回 { woke: boolean, gap: number }
   */
  async sleepUntilNext() {
    const totalMs = this.nextWaitMs();
    let elapsed = 0;
    const ipBefore = this.consecutiveFails > 0 ? this.detectIP(this.cfg) : null;

    while (elapsed < totalMs && this.running) {
      const stepMs = Math.min(this.intervalMs, totalMs - elapsed);
      const t0 = Date.now();
      await this.wait(stepMs);
      if (!this.running) return { woke: false, gap: 0 };

      const gap = Date.now() - t0;
      if (this.detectWake && gap > this.wakeThresholdMs) {
        return { woke: true, gap };
      }
      elapsed += stepMs;

      // 退避期间若检测到 IP 变化且变成了校园网 IP，立即提前结束退避
      if (elapsed < totalMs && this.consecutiveFails > 0) {
        const ipNow = this.detectIP(this.cfg);
        if (ipNow !== ipBefore && isCampusIP(ipNow, this.cfg)) {
          this.log.info(`检测到校园网 IP 就绪 (${ipNow})，立即恢复检测`);
          return { woke: false, gap };
        }
      }
    }
    return { woke: false, gap: 0 };
  }

  /** 跨天回调（用于常驻期间定期清理过期日志） */
  maybeDailyTick() {
    const today = todayKey();
    if (today !== this.lastPruneDay) {
      this.lastPruneDay = today;
      if (typeof this.onDailyTick === 'function') {
        try { this.onDailyTick(today); } catch (_) {}
      }
    }
  }

  /** 主循环 */
  async run() {
    this.running = true;
    this.log.info('🚀 守护进程启动');
    this.log.info(`   门户: ${this.cfg.portal.host} | 账号: ${this.client.fullAccount()} | 检测间隔: ${this.intervalMs / 1000}s`);
    this.log.info(`   休眠唤醒检测: ${this.detectWake ? '开' : '关'} (阈值 ${this.wakeThresholdMs / 1000}s，恢复窗口 ${this.wakeWindowMs / 1000}s)`);

    // 启动检查：先快速探测，不通时走恢复窗口等待网卡/DHCP 就绪
    await this.recoverInWindow('启动恢复', this.startupWindowMs, this.wakeGapMs);

    while (this.running) {
      const { woke, gap } = await this.sleepUntilNext();
      if (!this.running) break;

      this.maybeDailyTick();

      if (woke) {
        await this.recoverAfterWake(gap);
        continue;
      }
      await this.ensureOnline();
    }
    this.log.info('🛑 守护进程停止');
  }

  stop() {
    this.running = false;
  }
}

module.exports = { Guardian };
