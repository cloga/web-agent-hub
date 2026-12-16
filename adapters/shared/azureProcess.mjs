import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SAFE_ARG = /^[a-zA-Z0-9_-]+$/;

export function resolveAzExecutable({ env = process.env, platform = process.platform, fsImpl = fs } = {}) {
  const win = platform === 'win32';
  const paths = win ? path.win32 : path;
  const value = (name) => String(env[Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase())] || '');
  const usable = (file) => {
    try {
      if (!fsImpl.statSync(file).isFile()) return false;
      fsImpl.accessSync(file, win ? fs.constants.F_OK : fs.constants.X_OK);
      return true;
    } catch { return false; }
  };
  const dirs = value('PATH').split(win ? ';' : ':').filter(Boolean).map((dir) => dir.replace(/^"|"$/g, ''));
  if (win) {
    for (const root of [value('ProgramFiles'), value('ProgramFiles(x86)')].filter(Boolean)) {
      dirs.push(paths.join(root, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin'));
    }
  }
  for (const dir of dirs) {
    for (const name of win ? ['az.cmd', 'az'] : ['az']) {
      const file = paths.resolve(dir, name);
      if (!usable(file)) continue;
      if (win && name === 'az.cmd') {
        const python = paths.resolve(dir, '..', 'python.exe');
        if (usable(python)) return { command: python, prefix: ['-m', 'azure.cli'] };
        // cmd expands these characters even inside quoted strings.
        if (/[%!^&|<>"\r\n()]/.test(file)) continue;
        const systemRoot = value('SystemRoot') || 'C:\\Windows';
        if (/[%!^&|<>"\r\n()]/.test(systemRoot)) continue;
        return { command: paths.join(systemRoot, 'System32', 'cmd.exe'), prefix: [], wrapper: file };
      }
      return { command: file, prefix: [] };
    }
  }
  const error = new Error('Azure CLI is unavailable.');
  error.code = 'AZURE_CLI_UNAVAILABLE';
  throw error;
}

export function launchAzureProcess(args, {
  executable = resolveAzExecutable(), env = process.env, platform = process.platform,
  spawnImpl = spawn, timeoutMs = 8000, onData = null, captureStdout = true,
  killImpl = (pid, signal) => process.kill(pid, signal),
  terminationTimeoutMs = 2000, terminationPollMs = 25,
} = {}) {
  let commandArgs = [...(executable.prefix || []), ...args];
  if (executable.wrapper) {
    if (/[%!^&|<>"\r\n()]/.test(executable.wrapper) || !args.every((arg) => SAFE_ARG.test(arg))) {
      throw new Error('Unsafe Azure CLI invocation.');
    }
    // All dynamic arguments are restricted to flags, fixed words or validated UUIDs.
    commandArgs = ['/d', '/s', '/c', `""${executable.wrapper}" ${args.join(' ')}"`];
  }
  let child;
  let timer;
  let killTimer;
  let settled = false;
  let cancelled = false;
  let timedOut = false;
  let output = '';
  let finishProcess;
  let treePending = false;
  let childClosed = false;
  let killerConfirmed128 = false;
  const isPidGone = (pid) => {
    try { killImpl(pid, 0); return false; }
    catch (error) { return error?.code === 'ESRCH'; }
  };
  const cancel = () => {
    if (settled || cancelled) return;
    cancelled = true;
    treePending = true;
    if (!Number.isSafeInteger(child?.pid) || child.pid <= (platform === 'win32' ? 0 : 1)) {
      finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true);
      return;
    }
    if (platform === 'win32') {
      const rootKey = Object.keys(env).find((key) => key.toLowerCase() === 'systemroot');
      const root = String(env[rootKey] || 'C:\\Windows');
      try {
        const killer = spawnImpl(path.win32.join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true, shell: false, stdio: 'ignore',
        });
        killer.on('error', () => finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true));
        killer.on('close', (code) => {
          if (code === 0 || (code === 128 && childClosed)) {
            finishProcess(null, '', false);
          } else if (code === 128 && isPidGone(child.pid)) {
            // Wait for child 'close' (stdio EOF) before killTimer expires; fail closed if descendants hold pipes open.
            killerConfirmed128 = true;
          } else {
            finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true);
          }
        });
        killTimer = setTimeout(() => finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true), 8000);
        killTimer.unref?.();
      } catch { finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true); }
    } else {
      const group = -child.pid;
      try { killImpl(group, 'SIGKILL'); } catch (error) {
        finishProcess(null, error.code === 'ESRCH' ? '' : 'AZURE_TERMINATION_UNCONFIRMED', error.code !== 'ESRCH');
        return;
      }
      const deadline = Date.now() + Math.max(1, Math.min(8000, Number(terminationTimeoutMs) || 2000));
      const pollMs = Math.max(1, Math.min(100, Number(terminationPollMs) || 25));
      const confirmGroupGone = () => {
        try { killImpl(group, 0); } catch (error) {
          finishProcess(null, error.code === 'ESRCH' ? '' : 'AZURE_TERMINATION_UNCONFIRMED', error.code !== 'ESRCH');
          return;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) finishProcess(null, 'AZURE_TERMINATION_UNCONFIRMED', true);
        else killTimer = setTimeout(confirmGroupGone, Math.min(pollMs, remaining));
      };
      confirmGroupGone();
    }
  };
  const completion = new Promise((resolve) => {
    const finish = (code, error = '', terminationUnconfirmed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ code, stdout: output, error, timedOut, cancelled, terminationUnconfirmed });
    };
    finishProcess = finish;
    try {
      child = spawnImpl(executable.command, commandArgs, {
        env: { ...env }, shell: false, windowsHide: true,
        ...(platform !== 'win32' ? { detached: true } : {}),
        ...(executable.wrapper ? { windowsVerbatimArguments: true } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (data) => {
        const text = String(data);
        if (captureStdout) output = (output + text).slice(0, 256 * 1024);
        onData?.(text);
      });
      child.stderr?.on('data', (data) => onData?.(String(data)));
      child.on('error', () => { if (!treePending) finish(null, 'AZURE_CLI_UNAVAILABLE'); });
      child.on('close', (code) => {
        childClosed = true;
        if (!treePending) finish(code);
        else if (killerConfirmed128) finish(null, '', false);
      });
      timer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, timeoutMs);
      timer.unref?.();
    } catch { finish(null, 'AZURE_CLI_UNAVAILABLE'); }
  });
  return { completion, cancel };
}

export function azureChildEnvironment(configDir, env = process.env, turnContext) {
  const overrides = {
    AZURE_CONFIG_DIR: configDir,
    AZURE_CORE_LOGIN_EXPERIENCE_V2: 'off',
    AZURE_CORE_ENABLE_BROKER_ON_WINDOWS: 'false',
    AZURE_CORE_ENABLE_BROKER_ON_MAC: 'false',
    AZURE_CORE_COLLECT_TELEMETRY: 'false',
    ...(turnContext ? { AZURE_SUBSCRIPTION_ID: turnContext.subscriptionId || '' } : {}),
  };
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !Object.keys(overrides).includes(key.toUpperCase())));
  return { ...childEnv, ...overrides };
}
