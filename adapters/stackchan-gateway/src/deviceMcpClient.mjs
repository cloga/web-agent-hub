import { buildMcpRequest } from './protocol.mjs';
import { redactLogText } from './logRing.mjs';

function makeMcpError(message, code, extra = null) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

export function extractMcpToolText(result) {
  if (result && typeof result === 'object' && Array.isArray(result.content)) {
    return result.content
      .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n');
  }
  if (typeof result === 'string') return result;
  if (result !== null && result !== undefined) return String(result);
  return '';
}

export function formatUnhandledMcpError(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (payload.error) {
    const raw = typeof payload.error === 'string'
      ? payload.error
      : (payload.error?.message || JSON.stringify(payload.error));
    return redactLogText(raw, 200);
  }
  if (payload.result && typeof payload.result === 'object' && payload.result.isError === true) {
    return redactLogText(extractMcpToolText(payload.result) || 'Tool returned isError=true', 200);
  }
  return '';
}

export function parseMcpJsonResult(result) {
  if (result && typeof result === 'object' && !Array.isArray(result.content)) {
    return result;
  }
  const text = extractMcpToolText(result).trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createDeviceMcpClient({ nextId, defaultTimeoutMs = 4000, logger = console } = {}) {
  let fallbackSeq = 10000;
  const allocateId = typeof nextId === 'function' ? nextId : () => fallbackSeq++;
  const pendingByDevice = new WeakMap();

  const getDeviceMap = (device, create = false) => {
    if (!device || typeof device !== 'object') return null;
    let map = pendingByDevice.get(device);
    if (!map && create) {
      map = new Map();
      pendingByDevice.set(device, map);
    }
    return map || null;
  };

  const sendRequest = (device, method, params = {}, { timeoutMs = defaultTimeoutMs, signal = null } = {}) => {
    if (signal?.aborted) {
      return Promise.reject(makeMcpError('MCP request aborted', 'ABORTED', { method }));
    }
    if (!device || device?.conn?.readyState !== 'open') {
      return Promise.reject(makeMcpError('Device is not connected', 'DEVICE_NOT_CONNECTED', { method }));
    }
    if (!device.mcpSupported) {
      return Promise.reject(makeMcpError('Device does not support MCP', 'MCP_UNSUPPORTED', { method }));
    }

    const id = allocateId();
    const key = String(id);
    const toolName = method === 'tools/call' ? String(params?.name || '') : '';
    const effectiveTimeoutMs = Math.max(1, Number(timeoutMs) || Number(defaultTimeoutMs) || 4000);
    const deviceMap = getDeviceMap(device, true);

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener?.('abort', onAbort);
        }
        if (deviceMap.get(key) === entry) {
          deviceMap.delete(key);
        }
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        finishReject(makeMcpError('MCP request aborted', 'ABORTED', { method, toolName }));
      };

      timer = setTimeout(() => {
        logger?.debug?.(`[stackchan-gateway] MCP request timed out (${method}${toolName ? `:${toolName}` : ''}, id=${id})`);
        finishReject(makeMcpError(
          `MCP request timed out after ${effectiveTimeoutMs}ms (${method}${toolName ? `:${toolName}` : ''})`,
          'MCP_TIMEOUT',
          { method, toolName },
        ));
      }, effectiveTimeoutMs);

      const entry = {
        resolve: finishResolve,
        reject: finishReject,
        timer,
        method,
        toolName,
      };
      deviceMap.set(key, entry);

      if (signal) {
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      try {
        if (device.conn.sendJson(buildMcpRequest(id, method, params)) === false) {
          finishReject(makeMcpError('Device is not connected', 'DEVICE_NOT_CONNECTED', { method, toolName }));
        }
      } catch (sendErr) {
        finishReject(sendErr);
      }
    });
  };

  const callTool = (device, name, args = {}, opts = {}) => (
    sendRequest(device, 'tools/call', { name, arguments: args }, opts)
  );

  const listTools = async (device, { withUserTools = false, cacheTools = true, timeoutMs = defaultTimeoutMs, maxPages = 10, signal = null } = {}) => {
    const toolSet = new Set();
    const seenCursors = new Set();
    const pageLimit = Math.max(1, Number(maxPages) || 10);
    let cursor = '';

    for (let page = 0; page < pageLimit; page += 1) {
      const params = {};
      if (cursor) params.cursor = cursor;
      if (withUserTools) params.withUserTools = true;

      const result = await sendRequest(device, 'tools/list', params, { timeoutMs, signal });
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      for (const tool of tools) {
        const name = typeof tool === 'string' ? tool : tool?.name;
        if (typeof name === 'string' && name.trim()) {
          toolSet.add(name.trim());
        }
      }

      const nextCursor = typeof result?.nextCursor === 'string' ? result.nextCursor : '';
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    if (cacheTools && device && typeof device === 'object') {
      device.mcpTools = toolSet;
    }
    return Array.from(toolSet);
  };

  const handleMessage = (device, payload) => {
    if (!payload || (typeof payload.id !== 'number' && typeof payload.id !== 'string')) {
      return false;
    }
    const deviceMap = getDeviceMap(device, false);
    if (!deviceMap) return false;
    const key = String(payload.id);
    const entry = deviceMap.get(key);
    if (!entry) return false;

    if (payload.error !== undefined && payload.error !== null) {
      const rpcErr = payload.error;
      const errMsg = typeof rpcErr === 'string'
        ? rpcErr
        : (rpcErr?.message || `MCP error${rpcErr?.code !== undefined ? ` (${rpcErr.code})` : ''}`);
      entry.reject(makeMcpError(errMsg, 'MCP_TOOL_ERROR', {
        rpcCode: rpcErr?.code,
        rpcError: rpcErr,
        method: entry.method,
        toolName: entry.toolName,
      }));
      return true;
    }

    if (payload.result && typeof payload.result === 'object' && payload.result.isError === true) {
      const errText = extractMcpToolText(payload.result).trim();
      const errMsg = errText || (entry.toolName ? `MCP tool "${entry.toolName}" returned an error` : 'MCP tool returned an error');
      entry.reject(makeMcpError(errMsg, 'MCP_TOOL_ERROR', {
        result: payload.result,
        method: entry.method,
        toolName: entry.toolName,
      }));
      return true;
    }

    entry.resolve(payload.result);
    return true;
  };

  const clearDevice = (device, reason = 'Device disconnected') => {
    const deviceMap = getDeviceMap(device, false);
    if (!deviceMap || deviceMap.size === 0) return 0;
    const entries = Array.from(deviceMap.values());
    deviceMap.clear();
    pendingByDevice.delete(device);
    for (const entry of entries) {
      entry.reject(makeMcpError(reason, 'DEVICE_DISCONNECTED', {
        method: entry.method,
        toolName: entry.toolName,
      }));
    }
    return entries.length;
  };

  return {
    sendRequest,
    callTool,
    listTools,
    handleMessage,
    clearDevice,
  };
}
