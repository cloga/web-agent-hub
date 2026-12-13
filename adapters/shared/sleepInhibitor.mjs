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
      '[void]$api::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED);',
      'try {',
      `  while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 5 }`,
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
  } = {}) {
    this.enabled = Boolean(enabled);
    this.platform = platform;
    this.parentPid = parentPid;
    this.spawnImpl = spawnImpl;
    this.logger = logger;
    this.child = null;
    this.stopped = false;
  }

  isActive() {
    return Boolean(this.child && !this.stopped);
  }

  start() {
    if (!this.enabled || this.child) return false;
    const spec = buildSleepInhibitorSpec(this.platform, this.parentPid);
    if (!spec) return false;
    this.stopped = false;
    try {
      const child = this.spawnImpl(spec.command, spec.args, {
        stdio: 'ignore',
        windowsHide: true,
      });
      this.child = child;
      if (child && typeof child.on === 'function') {
        child.on('error', (err) => {
          if (this.child === child) this.child = null;
          this.logger?.warn?.(
            '[web-agent-hub] sleep inhibitor failed to start:',
            err && err.message ? err.message : err,
          );
        });
        child.on('exit', () => {
          if (this.child === child) this.child = null;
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
      return false;
    }
  }

  stop() {
    this.stopped = true;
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
