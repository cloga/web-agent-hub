(function (global) {
  'use strict';

  // ISO/IEC 18004 Version 1..9 Error Correction Level M parameters
  // [version, totalDataBytes, ecPerBlock, [[blockCount, dataPerBlock], ...], alignmentCenters]
  const VERSIONS_M = [
    [1, 16, 10, [[1, 16]], []],
    [2, 28, 16, [[1, 28]], [6, 18]],
    [3, 44, 26, [[1, 44]], [6, 22]],
    [4, 64, 18, [[2, 32]], [6, 26]],
    [5, 86, 24, [[2, 43]], [6, 30]],
    [6, 108, 16, [[4, 27]], [6, 34]],
    [7, 124, 18, [[4, 31]], [6, 22, 38]],
    [8, 154, 22, [[2, 38], [2, 39]], [6, 24, 42]],
    [9, 182, 22, [[3, 36], [2, 37]], [6, 26, 46]],
  ];

  // GF(256) with primitive polynomial 0x11d
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGf() {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGenerator(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
      const next = new Array(poly.length + 1).fill(0);
      const root = GF_EXP[i];
      for (let j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const out = new Uint8Array(data.length + ecLen);
    out.set(data);
    for (let i = 0; i < data.length; i += 1) {
      const factor = out[i];
      if (factor === 0) continue;
      for (let j = 0; j < gen.length; j += 1) {
        out[i + j] ^= gfMul(gen[j], factor);
      }
    }
    return out.subarray(data.length);
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(text);
    }
    return Uint8Array.from(Buffer.from(text, 'utf8'));
  }

  function selectVersion(byteLen) {
    // Byte mode overhead: 4 bits mode + 8 bits length (v1..9) + 4 bits terminator = 2 bytes max
    const needed = byteLen + 2;
    for (const spec of VERSIONS_M) {
      if (needed <= spec[1]) return spec;
    }
    throw new Error('QR payload exceeds supported length (max 180 bytes).');
  }

  function buildCodewords(bytes, spec) {
    const [, totalData, ecPerBlock, groups] = spec;
    const bits = [];
    const pushBits = (val, count) => {
      for (let i = count - 1; i >= 0; i -= 1) {
        bits.push((val >>> i) & 1);
      }
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
      dataBytes.push(byte);
    }
    const pads = [0xec, 0x11];
    let padIdx = 0;
    while (dataBytes.length < totalData) {
      dataBytes.push(pads[padIdx % 2]);
      padIdx += 1;
    }

    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (const [count, len] of groups) {
      for (let i = 0; i < count; i += 1) {
        const block = Uint8Array.from(dataBytes.slice(offset, offset + len));
        offset += len;
        dataBlocks.push(block);
        ecBlocks.push(rsEncode(block, ecPerBlock));
      }
    }

    const result = [];
    const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
    for (let i = 0; i < maxDataLen; i += 1) {
      for (const b of dataBlocks) {
        if (i < b.length) result.push(b[i]);
      }
    }
    for (let i = 0; i < ecPerBlock; i += 1) {
      for (const b of ecBlocks) {
        result.push(b[i]);
      }
    }
    return result;
  }

  function formatInfoBits(mask) {
    // EC Level M = 00
    const data = (0b00 << 3) | (mask & 0x7);
    let rem = data;
    for (let i = 0; i < 10; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function versionInfoBits(version) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    return (version << 12) | rem;
  }

  function generateMatrix(text) {
    const bytes = utf8Bytes(String(text || ''));
    const spec = selectVersion(bytes.length);
    const [version, , , , alignCenters] = spec;
    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, val) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    };

    const drawFinder = (top, left) => {
      for (let r = -1; r <= 7; r += 1) {
        for (let c = -1; c <= 7; c += 1) {
          const inBox = r >= 0 && r <= 6 && c >= 0 && c <= 6;
          const dark = inBox && (
            r === 0 || r === 6 || c === 0 || c === 6
            || (r >= 2 && r <= 4 && c >= 2 && c <= 4)
          );
          setFunc(top + r, left + c, dark);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns (skip only the 3 finder corners, NOT timing-pattern overlaps)
    for (const r of alignCenters) {
      for (const c of alignCenters) {
        const inTopLeft = r <= 8 && c <= 8;
        const inTopRight = r <= 8 && c >= size - 9;
        const inBottomLeft = r >= size - 9 && c <= 8;
        if (inTopLeft || inTopRight || inBottomLeft) continue;
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(r + dr, c + dc, dark);
          }
        }
      }
    }

    // Reserve format info areas + dark module
    for (let i = 0; i <= 8; i += 1) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }
    for (let i = size - 8; i < size; i += 1) {
      if (!isFunc[8][i]) setFunc(8, i, 0);
      if (!isFunc[i][8]) setFunc(i, 8, 0);
    }
    setFunc(size - 8, 8, 1); // Dark module

    // Version info for version >= 7
    if (version >= 7) {
      const vBits = versionInfoBits(version);
      for (let i = 0; i < 18; i += 1) {
        const bit = (vBits >>> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setFunc(a, b, bit);
        setFunc(b, a, bit);
      }
    }

    // Place data bits in zigzag
    const codewords = buildCodewords(bytes, spec);
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let upward = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col -= 1;
      for (let step = 0; step < size; step += 1) {
        const row = upward ? size - 1 - step : step;
        for (let dc = 0; dc < 2; dc += 1) {
          const c = col - dc;
          if (isFunc[row][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx += 1;
          }
          modules[row][c] = bit;
        }
      }
      upward = !upward;
    }

    const maskPredicates = [
      (r, c) => (r + c) % 2 === 0,
      (r) => r % 2 === 0,
      (_, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
      (r, c) => (((r * c) % 2 + (r * c) % 3) % 2) === 0,
      (r, c) => (((r + c) % 2 + (r * c) % 3) % 2) === 0,
    ];

    const writeFormat = (grid, mask) => {
      const bits = formatInfoBits(mask);
      // ISO/IEC 18004 Figure 25: MSB (bit 14) at (8,0)/(size-1,8), LSB (bit 0) at (0,8)/(8,size-1).
      // First copy around top-left finder:
      for (let i = 0; i <= 5; i += 1) grid[8][i] = (bits >>> (14 - i)) & 1;
      grid[8][7] = (bits >>> 8) & 1;
      grid[8][8] = (bits >>> 7) & 1;
      grid[7][8] = (bits >>> 6) & 1;
      for (let i = 0; i <= 5; i += 1) grid[5 - i][8] = (bits >>> (5 - i)) & 1;

      // Second copy: 7 bits along bottom-left (leaving dark module at [size-8][8] = 1 intact) + 8 bits along top-right
      for (let i = 0; i < 7; i += 1) grid[size - 1 - i][8] = (bits >>> (14 - i)) & 1;
      grid[size - 8][8] = 1;
      for (let i = 0; i < 8; i += 1) grid[8][size - 8 + i] = (bits >>> (7 - i)) & 1;
    };

    const scoreGrid = (grid) => {
      let penalty = 0;
      let dark = 0;
      for (let r = 0; r < size; r += 1) {
        let runColor = grid[r][0];
        let runLen = 1;
        dark += grid[r][0];
        for (let c = 1; c < size; c += 1) {
          dark += grid[r][c];
          if (grid[r][c] === runColor) {
            runLen += 1;
          } else {
            if (runLen >= 5) penalty += 3 + (runLen - 5);
            runColor = grid[r][c];
            runLen = 1;
          }
        }
        if (runLen >= 5) penalty += 3 + (runLen - 5);
      }
      for (let c = 0; c < size; c += 1) {
        let runColor = grid[0][c];
        let runLen = 1;
        for (let r = 1; r < size; r += 1) {
          if (grid[r][c] === runColor) {
            runLen += 1;
          } else {
            if (runLen >= 5) penalty += 3 + (runLen - 5);
            runColor = grid[r][c];
            runLen = 1;
          }
        }
        if (runLen >= 5) penalty += 3 + (runLen - 5);
      }
      const ratio = Math.abs(Math.round((dark * 100) / (size * size)) - 50);
      penalty += Math.floor(ratio / 5) * 10;
      return penalty;
    };

    let bestGrid = null;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m += 1) {
      const pred = maskPredicates[m];
      const grid = modules.map((row, r) => {
        const copy = new Uint8Array(row);
        for (let c = 0; c < size; c += 1) {
          if (!isFunc[r][c] && pred(r, c)) copy[c] ^= 1;
        }
        return copy;
      });
      writeFormat(grid, m);
      const sc = scoreGrid(grid);
      if (sc < bestScore) {
        bestScore = sc;
        bestGrid = grid;
      }
    }
    return { size, matrix: bestGrid };
  }

  function renderQrSvg(text, { pixelSize = 220, margin = 4 } = {}) {
    const { size, matrix } = generateMatrix(text);
    const total = size + margin * 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
    svg.setAttribute('width', String(pixelSize));
    svg.setAttribute('height', String(pixelSize));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Passkey 绑定二维码');

    const bg = document.createElementNS(ns, 'rect');
    bg.setAttribute('width', String(total));
    bg.setAttribute('height', String(total));
    bg.setAttribute('fill', '#FFFFFF');
    svg.appendChild(bg);

    const parts = [];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (matrix[r][c]) {
          parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
        }
      }
    }
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', parts.join(''));
    path.setAttribute('fill', '#111111');
    svg.appendChild(path);
    return svg;
  }

  const api = { generateMatrix, renderQrSvg };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.HubQR = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
