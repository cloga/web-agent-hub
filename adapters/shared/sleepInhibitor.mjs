import { spawn } from 'node:child_process';

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);

export function shouldPreventSleep(config = {}, env = process.env) {
  if (typeof config.preventSleep === 'boolean') return config.preventSleep;
  const raw = env && (env.DSH_HUB_PREVENT_SLEEP ?? env.WEB_AGENT_HUB_PREVENT_SLEEP);
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  return !DISABLED_VALUES.has(String(raw).trim().toLowerCase());
}

export function buildSleepInhibitorSpec(platform = process.platform, parentPid = process.pid) {
  const pid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : process.pid;

  if (platform === 'win32') {
    // ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001):
    // keeps system awake on idle while still allowing display sleep / screen lock.
    // Polls parent PID so it self-exits if the host crashes abruptly.
    const script = [
      '$sig = \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);\';',
      '$api = Add-Type -MemberDefinition $sig -Name "HubPower" -Namespace "WebAgentHub" -PassThru;',
      '$ES_CONTINUOUS = [uint32]2147483648;',
      '$ES_SYSTEM_REQUIRED = [uint32]1;',
      '$flags = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED;',
      '[void]$api::SetThreadExecutionState($flags);',
      'try {',
      `  while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) {`,
      '    [void]$api::SetThreadExecutionState($flags);',
      '    Start-Sleep -Seconds 5',
      '  }',
      '} finally {',
      '  [void]$api::SetThreadExecutionState($ES_CONTINUOUS);',
      '}',
    ].join(' ');
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    };
  }

  if (platform === 'darwin') {
    return {
      command: 'caffeinate',
      args: ['-i', '-w', String(pid)],
    };
  }

  if (platform === 'linux') {
    return {
      command: 'systemd-inhibit',
      args: [
        '--what=idle',
        '--who=dsh-web-agent-hub',
        '--why=Keep host awake while connected to Web Agent Hub',
        '--mode=block',
        'sleep',
        'infinity',
      ],
    };
  }

  return null;
}

export class SleepInhibitor {
  constructor({
    enabled = true,
    platform = process.platform,
    parentPid = process.pid,
    spawnImpl = spawn,
    logger = console,
    maxRestartAttempts = 5,
    restartBaseDelayMs = 5000,
    restartMaxDelayMs = 60_000,
    stableResetMs = 60_000,
    nowFn = () => Date.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.platform = platform;
    this.parentPid = parentPid;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.maxRestartAttempts = Number.isInteger(maxRestartAttempts) && maxRestartAttempts >= 0 ? maxRestartAttempts : 5;
    this.restartBaseDelayMs = Number.isFinite(restartBaseDelayMs) && restartBaseDelayMs >= 0 ? restartBaseDelayMs : 5000;
    this.restartMaxDelayMs = Number.isFinite(restartMaxDelayMs) && restartMaxDelayMs >= this.restartBaseDelayMs
      ? restartMaxDelayMs
      : Math.max(this.restartBaseDelayMs, 60_000);
    this.stableResetMs = Number.isFinite(stableResetMs) && stableResetMs >= 0 ? stableResetMs : 60_000;
    this.nowFn = nowFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.child = null;
    this.stopped = false;
    this.restartTimer = null;
    this.restartAttempts = 0;
    this.lastStartedAtMs = 0;
  }

  isActive() {
    return Boolean(this.child && !this.stopped);
  }

  _clearRestartTimer() {
    if (this.restartTimer) {
      this.clearTimeoutFn(this.restartTimer);
      this.restartTimer = null;
    }
  }

  _scheduleRestart(reason) {
    if (this.stopped || !this.enabled || this.child || this.restartTimer) return false;
    const aliveMs = this.lastStartedAtMs > 0 ? Math.max(0, this.nowFn() - this.lastStartedAtMs) : 0;
    if (aliveMs >= this.stableResetMs) {
      this.restartAttempts = 0;
    }
    if (this.restartAttempts >= this.maxRestartAttempts) {
      this.logger?.warn?.(
        `[web-agent-hub] sleep inhibitor exited (${reason}); max restart attempts (${this.maxRestartAttempts}) reached`,
      );
      return false;
    }
    const attempt = this.restartAttempts;
    this.restartAttempts += 1;
    const delayMs = Math.min(this.restartMaxDelayMs, this.restartBaseDelayMs * (2 ** attempt));
    this.logger?.warn?.(
      `[web-agent-hub] sleep inhibitor exited unexpectedly (${reason}); scheduling restart #${this.restartAttempts} in ${delayMs}ms`,
    );
    const timer = this.setTimeoutFn(() => {
      this.restartTimer = null;
      if (this.stopped || !this.enabled || this.child) return;
      this.start();
    }, delayMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    this.restartTimer = timer;
    return true;
  }

  start() {
    if (!this.enabled || this.child) return false;
    const spec = buildSleepInhibitorSpec(this.platform, this.parentPid);
    if (!spec) return false;
    this._clearRestartTimer();
    this.stopped = false;
    this.lastStartedAtMs = this.nowFn();
    try {
      const child = this.spawnImpl(spec.command, spec.args, {
        stdio: 'ignore',
        windowsHide: true,
      });
      this.child = child;
      if (child && typeof child.on === 'function') {
        child.on('error', (err) => {
          if (this.child !== child) return;
          this.child = null;
          this.logger?.warn?.(
            '[web-agent-hub] sleep inhibitor failed to start:',
            err && err.message ? err.message : err,
          );
          this._scheduleRestart('error');
        });
        child.on('exit', (code, signal) => {
          if (this.child !== child) return;
          this.child = null;
          if (!this.stopped && this.enabled) {
            this._scheduleRestart(`code=${code ?? 'null'},signal=${signal ?? 'null'}`);
          }
        });
      }
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
      return true;
    } catch (err) {
      this.logger?.warn?.(
        '[web-agent-hub] sleep inhibitor spawn error:',
        err && err.message ? err.message : err,
      );
      this._scheduleRestart('spawn-throw');
      return false;
    }
  }

  stop() {
    this.stopped = true;
    this._clearRestartTimer();
    this.restartAttempts = 0;
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      if (typeof child.kill === 'function') child.kill();
    } catch {
      // Ignore already-exited child errors
    }
  }
}
