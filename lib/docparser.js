const zlib = require('zlib');

const MAX_EXTRACTED_CHARS = 18000;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function cleanExtractedText(raw) {
  return String(raw || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_EXTRACTED_CHARS);
}

// ==================== TXT / MD ====================
function extractTxtText(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return cleanExtractedText(buffer.slice(2).toString('utf16le'));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2);
    for (let i = 2; i + 1 < buffer.length; i += 2) {
      swapped[i - 2] = buffer[i + 1];
      swapped[i - 1] = buffer[i];
    }
    return cleanExtractedText(swapped.toString('utf16le'));
  }
  const start = (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) ? 3 : 0;
  return cleanExtractedText(buffer.slice(start).toString('utf8'));
}

// ==================== DOCX (Zero-Dependency ZIP Reader) ====================
function findZipEocd(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function readZipEntries(buf) {
  const eocdOffset = findZipEocd(buf);
  if (eocdOffset < 0) throw new Error('无效的 DOCX 压缩包格式');

  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();

  let ptr = cdOffset;
  const cdEnd = Math.min(buf.length, cdOffset + cdSize);

  while (ptr + 46 <= cdEnd) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf.slice(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    entries.set(name, { method, data: buf.slice(dataStart, dataEnd) });
  }
  return entries;
}

function inflateZipEntry(entry) {
  if (!entry) return '';
  if (entry.method === 0) return entry.data.toString('utf8');
  if (entry.method === 8) return zlib.inflateRawSync(entry.data).toString('utf8');
  throw new Error(`不支持的 DOCX 压缩方式 (${entry.method})`);
}

function xmlWordToText(xml) {
  const prepared = String(xml || '')
    .replace(/<w:tab\b[^>]*\/>/g, ' ')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<w:cr\b[^>]*\/>/g, '\n')
    .replace(/<\/w:tc>/g, '  ')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n');

  const chunks = [];
  const tagRe = /<w:t(?:\s+[^>]*)?>([\s\S]*?)<\/w:t>|(\n)/g;
  let m;
  while ((m = tagRe.exec(prepared)) !== null) {
    if (m[2]) chunks.push('\n');
    else chunks.push(decodeXmlEntities(m[1]));
  }
  return cleanExtractedText(chunks.join(''));
}

function extractDocxText(buffer) {
  const entries = readZipEntries(buffer);
  const docEntry = entries.get('word/document.xml');
  if (!docEntry) throw new Error('未能找到 DOCX 正文内容（请确认文件未加密且为标准 .docx）');

  const parts = [];
  for (const [name, entry] of entries.entries()) {
    if (/^word\/header\d*\.xml$/i.test(name)) {
      try {
        const hdr = xmlWordToText(inflateZipEntry(entry));
        if (hdr) parts.push(hdr);
      } catch {}
    }
  }
  const mainText = xmlWordToText(inflateZipEntry(docEntry));
  if (mainText) parts.push(mainText);
  return cleanExtractedText(parts.join('\n'));
}

// ==================== PDF (Pure Node.js FlateDecode + ToUnicode CMap) ====================
function hexToUnicodeString(hex) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean) return '';
  if (clean.length % 4 === 0) {
    let out = '';
    for (let i = 0; i < clean.length; i += 4) {
      const code = parseInt(clean.slice(i, i + 4), 16);
      if (Number.isFinite(code) && code > 0) out += String.fromCharCode(code);
    }
    return out;
  }
  if (clean.length === 2) {
    const code = parseInt(clean, 16);
    return Number.isFinite(code) && code > 0 ? String.fromCharCode(code) : '';
  }
  return '';
}

function parseToUnicodeCMap(cmapText, cmap) {
  const text = String(cmapText || '');
  // beginbfchar ... endbfchar
  const bfCharBlocks = text.match(/beginbfchar[\s\S]*?endbfchar/g) || [];
  for (const block of bfCharBlocks) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let m;
    while ((m = pairRe.exec(block)) !== null) {
      const src = m[1].toUpperCase();
      const dst = hexToUnicodeString(m[2]);
      if (dst) cmap.set(src, dst);
    }
  }

  // beginbfrange ... endbfrange
  const bfRangeBlocks = text.match(/beginbfrange[\s\S]*?endbfrange/g) || [];
  for (const block of bfRangeBlocks) {
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]+\]|<[0-9a-fA-F]+>)/g;
    let m;
    while ((m = lineRe.exec(block)) !== null) {
      const startHex = m[1].toUpperCase();
      const endHex = m[2].toUpperCase();
      const padLen = startHex.length;
      const startCode = parseInt(startHex, 16);
      const endCode = parseInt(endHex, 16);
      if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode || endCode - startCode > 4096) {
        continue;
      }
      const target = m[3].trim();
      if (target.startsWith('[')) {
        const items = [...target.matchAll(/<([0-9a-fA-F]+)>/g)].map(x => x[1]);
        for (let i = 0; i <= endCode - startCode && i < items.length; i++) {
          const src = (startCode + i).toString(16).toUpperCase().padStart(padLen, '0');
          const dst = hexToUnicodeString(items[i]);
          if (dst) cmap.set(src, dst);
        }
      } else {
        const baseHex = target.slice(1, -1);
        const baseNum = parseInt(baseHex, 16);
        const dstLen = baseHex.length;
        if (!Number.isFinite(baseNum)) continue;
        for (let i = 0; i <= endCode - startCode; i++) {
          const src = (startCode + i).toString(16).toUpperCase().padStart(padLen, '0');
          const curHex = (baseNum + i).toString(16).toUpperCase().padStart(dstLen, '0');
          const dst = hexToUnicodeString(curHex);
          if (dst) cmap.set(src, dst);
        }
      }
    }
  }
}

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i++;
    } else if (next >= '0' && next <= '7') {
      let oct = next;
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      if (raw[i + 1] >= '0' && raw[i + 1] <= '7') oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  // Check UTF-16BE BOM inside literal string
  if (out.length >= 2 && out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    let u = '';
    for (let i = 2; i + 1 < out.length; i += 2) {
      u += String.fromCharCode((out.charCodeAt(i) << 8) | out.charCodeAt(i + 1));
    }
    return u;
  }
  return out;
}

function decodePdfHexString(hexRaw, cmap) {
  const hex = String(hexRaw || '').replace(/\s+/g, '').toUpperCase();
  if (!hex) return '';
  if (hex.startsWith('FEFF') && hex.length >= 8) {
    return hexToUnicodeString(hex.slice(4));
  }
  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) first, then 2-hex-digit (1-byte)
    if (hex.length % 4 === 0) {
      let matched = 0;
      let out = '';
      for (let i = 0; i < hex.length; i += 4) {
        const key = hex.slice(i, i + 4);
        if (cmap.has(key)) {
          out += cmap.get(key);
          matched++;
        } else {
          const k2a = key.slice(0, 2);
          const k2b = key.slice(2, 4);
          if (cmap.has(k2a) || cmap.has(k2b)) {
            out += (cmap.get(k2a) || '') + (cmap.get(k2b) || '');
            matched++;
          }
        }
      }
      if (matched > 0) return out;
    }
    if (hex.length % 2 === 0) {
      let matched = 0;
      let out = '';
      for (let i = 0; i < hex.length; i += 2) {
        const key = hex.slice(i, i + 2);
        if (cmap.has(key)) {
          out += cmap.get(key);
          matched++;
        }
      }
      if (matched > 0) return out;
    }
  }
  // Fallback ASCII/Latin-1 bytes
  let ascii = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const code = parseInt(hex.slice(i, i + 2), 16);
    if (code >= 32 && code <= 126) ascii += String.fromCharCode(code);
  }
  return ascii;
}

function extractTextFromPdfContentStream(content, cmap) {
  const out = [];
  const btBlocks = content.match(/BT[\s\S]*?ET/g) || [];
  for (const block of btBlocks) {
    const lines = [];
    let currentLine = '';
    // Match TJ arrays, Tj/'/" literal or hex strings, and line-moving ops
    const tokenRe = /\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^()\\]|\\.)*)\)\s*(?:Tj|'|"|\r|\n)|<([0-9a-fA-F\s]+)>\s*(?:Tj|'|")|\b(T\*|Td|TD|Tm)\b/g;
    let m;
    while ((m = tokenRe.exec(block)) !== null) {
      if (m[1] !== undefined) {
        // TJ array
        const inner = m[1];
        const partRe = /\(((?:[^()\\]|\\.)*)\)|<([0-9a-fA-F\s]+)>|(-?\d+(?:\.\d+)?)/g;
        let pm;
        while ((pm = partRe.exec(inner)) !== null) {
          if (pm[1] !== undefined) currentLine += decodePdfLiteralString(pm[1]);
          else if (pm[2] !== undefined) currentLine += decodePdfHexString(pm[2], cmap);
          else if (pm[3] !== undefined && parseFloat(pm[3]) < -180) currentLine += ' ';
        }
      } else if (m[2] !== undefined) {
        currentLine += decodePdfLiteralString(m[2]);
      } else if (m[3] !== undefined) {
        currentLine += decodePdfHexString(m[3], cmap);
      } else if (m[4]) {
        if (currentLine.trim()) {
          lines.push(currentLine.trim());
          currentLine = '';
        }
      }
    }
    if (currentLine.trim()) lines.push(currentLine.trim());
    if (lines.length) out.push(lines.join('\n'));
  }
  return out.join('\n');
}

function inflatePdfStream(rawBuf) {
  try { return zlib.inflateSync(rawBuf); } catch {}
  try { return zlib.inflateRawSync(rawBuf); } catch {}
  return null;
}

function extractPdfTextLocal(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) return '';
  const latin1 = buffer.toString('latin1');
  if (!latin1.includes('%PDF-')) return '';

  const decodedStreams = [];
  const cmap = new Map();

  // Locate all stream ... endstream blocks
  let searchPos = 0;
  while (searchPos < buffer.length) {
    const streamIdx = buffer.indexOf('stream', searchPos, 'latin1');
    if (streamIdx === -1) break;
    // Check dict right before stream
    const dictSlice = latin1.slice(Math.max(0, streamIdx - 400), streamIdx);
    let dataStart = streamIdx + 6;
    if (buffer[dataStart] === 0x0d && buffer[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buffer[dataStart] === 0x0a || buffer[dataStart] === 0x0d) dataStart += 1;

    const endIdx = buffer.indexOf('endstream', dataStart, 'latin1');
    if (endIdx === -1) break;
    searchPos = endIdx + 9;

    // Trim trailing CR/LF before endstream
    let dataEnd = endIdx;
    while (dataEnd > dataStart && (buffer[dataEnd - 1] === 0x0a || buffer[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }
    const rawSlice = buffer.slice(dataStart, dataEnd);
    const isFlate = /\/FlateDecode\b/.test(dictSlice);
    const isImage = /\/Subtype\s*\/Image\b/.test(dictSlice);
    if (isImage) continue;

    let streamStr = '';
    if (isFlate) {
      const inflated = inflatePdfStream(rawSlice);
      if (!inflated) continue;
      streamStr = inflated.toString('latin1');
    } else {
      streamStr = rawSlice.toString('latin1');
    }

    if (streamStr.includes('begincmap') || streamStr.includes('beginbfchar') || streamStr.includes('beginbfrange')) {
      parseToUnicodeCMap(streamStr, cmap);
    } else if (streamStr.includes('BT') && (streamStr.includes('Tj') || streamStr.includes('TJ'))) {
      decodedStreams.push(streamStr);
    }
  }

  const pieces = [];
  for (const s of decodedStreams) {
    const txt = extractTextFromPdfContentStream(s, cmap);
    if (txt) pieces.push(txt);
  }
  return cleanExtractedText(pieces.join('\n'));
}

function isReadableResumeText(text) {
  const s = String(text || '').trim();
  if (s.length < 30) return false;
  const meaningful = (s.match(/[\u4e00-\u9fa5A-Za-z0-9]/g) || []).length;
  const nonSpace = s.replace(/\s+/g, '').length || 1;
  return meaningful >= 25 && (meaningful / nonSpace) >= 0.45;
}

// ==================== TIER 2: DashScope qwen-long File Extract Fallback ====================
async function extractDocumentViaDashScope({
  buffer,
  fileName,
  apiBaseUrl,
  apiKey,
  timeoutMs = 50000,
  fetchImpl = fetch
}) {
  if (!apiKey) {
    throw new Error('该 PDF 为扫描件或特殊编码字体，暂无法离线提取，请改用「从相册选简历截图识别」');
  }

  const safeName = String(fileName || 'resume.pdf').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), safeName);
  form.append('purpose', 'file-extract');

  const uploadRes = await fetchImpl(`${apiBaseUrl}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal: AbortSignal.timeout(Math.min(timeoutMs, 25000))
  });
  const uploadRaw = await uploadRes.text();
  let uploadData = {};
  try { uploadData = JSON.parse(uploadRaw); } catch {}
  if (!uploadRes.ok || !uploadData.id) {
    throw new Error((uploadData.error && uploadData.error.message) || `文档上传解析服务失败 (${uploadRes.status})`);
  }

  const fileId = uploadData.id;
  try {
    const chatRes = await fetchImpl(`${apiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: 'qwen-long',
        temperature: 0.1,
        max_tokens: 4000,
        messages: [
          { role: 'system', content: `fileid://${fileId}` },
          {
            role: 'user',
            content: '请完整、准确地提取这份个人简历文档中的所有文字内容，按原始顺序分段输出纯文本。严格要求：不要省略项目经历和数字，不要改写润色，不要输出任何开场白或总结语。'
          }
        ]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const chatRaw = await chatRes.text();
    let chatData = {};
    try { chatData = JSON.parse(chatRaw); } catch {}
    if (!chatRes.ok) {
      throw new Error((chatData.error && chatData.error.message) || `文档识别接口报错 (${chatRes.status})`);
    }
    const content = chatData.choices && chatData.choices[0] && chatData.choices[0].message && chatData.choices[0].message.content;
    return cleanExtractedText(content || '');
  } finally {
    // Best-effort cleanup of remote temporary file
    try {
      await fetchImpl(`${apiBaseUrl}/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000)
      });
    } catch {}
  }
}

module.exports = {
  extractTxtText,
  extractDocxText,
  extractPdfTextLocal,
  isReadableResumeText,
  extractDocumentViaDashScope
};
