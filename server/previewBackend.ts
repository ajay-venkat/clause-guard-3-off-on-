/**
 * Cloud Preview Online 3-Agent Fallback Backend (Express).
 *
 * Strictly used when the canonical Python FastAPI backend (`backend/app/main.py`)
 * is not reachable on FASTAPI_URL — such as inside the AI Studio cloud preview
 * container where Python ML deps, ChromaDB, and Ollama are unavailable.
 *
 * When Python FastAPI IS running locally (Docker Compose / uvicorn), `server.ts`
 * proxies 100% of `/api/*` traffic straight to FastAPI and never invokes this module.
 *
 * All LLM calls here are real server-side API calls (Gemini via @google/genai
 * `ai.interactions.create` or OpenRouter when OPENROUTER_API_KEY is configured).
 * Zero mock or hardcoded legal answers.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import { extractText as extractPdfText } from 'unpdf';
import mammoth from 'mammoth';

// ── Paths & Constants ────────────────────────────────────────────────────────

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONTRACTS_DIR = path.join(DATA_DIR, 'contracts');
const DEBATES_DIR = path.join(DATA_DIR, 'debates');
const GATE_LOG_PATH = path.join(DATA_DIR, 'gate_decisions.jsonl');
const VERIFIER_LOG_PATH = path.join(DATA_DIR, 'verifier_failures.jsonl');

const DEFAULT_OPENROUTER_MODELS = {
  drafter: 'nvidia/nemotron-3.5-lightning',
  adversarial: 'google/gemma-4-31b-it',
  mediator: 'openai/gpt-oss-120b',
};

const DEFAULT_GEMINI_MODEL = 'gemini-helium';

const SECRET_PREFIX_RE =
  /^(?:sk-[a-zA-Z0-9_-]{8,}|or-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{16,})/i;
const INLINE_SECRET_RE =
  /(?:sk-or-v1-[0-9a-zA-Z_-]{16,}|sk-[0-9a-zA-Z_-]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[0-9A-Za-z._-]{20,})/gi;

const DEFAULT_GATE = {
  w1: 0.6,
  w2: 0.25,
  w3: 0.15,
  tau: 0.42,
  delta: 0.05,
  use_reranker: true,
};

function ensureDirs(): void {
  fs.mkdirSync(CONTRACTS_DIR, { recursive: true });
  fs.mkdirSync(DEBATES_DIR, { recursive: true });
}

function redactText(text: string): string {
  return (text || '').replace(INLINE_SECRET_RE, '[REDACTED]');
}

function isSecretLikeModelId(val: string): boolean {
  const t = (val || '').trim();
  if (!t) return false;
  return SECRET_PREFIX_RE.test(t) || t.length > 96;
}

function resolveModelSlug(envName: string, fallback: string): {
  model: string;
  warning?: { role: string; env_var: string; model: string; exists: boolean; error: string };
} {
  const raw = (process.env[envName] || '').trim();
  if (!raw) return { model: fallback };
  if (isSecretLikeModelId(raw)) {
    const role = envName.startsWith('DRAFTER')
      ? 'drafter'
      : envName.startsWith('ADVERSARY')
        ? 'adversarial'
        : 'mediator';
    return {
      model: fallback,
      warning: {
        role,
        env_var: envName,
        model: '[redacted — expected model ID, not API key]',
        exists: false,
        error: `${envName} appears to contain an API key instead of a model ID (value redacted).`,
      },
    };
  }
  return { model: raw };
}

function getConfiguredProviders() {
  const hasGemini = Boolean((process.env.GEMINI_API_KEY || '').trim());
  const hasOpenRouter = Boolean((process.env.OPENROUTER_API_KEY || '').trim());

  const dRes = resolveModelSlug('DRAFTER_MODEL', DEFAULT_OPENROUTER_MODELS.drafter);
  const aRes = resolveModelSlug('ADVERSARY_MODEL', DEFAULT_OPENROUTER_MODELS.adversarial);
  const mRes = resolveModelSlug('MEDIATOR_MODEL', DEFAULT_OPENROUTER_MODELS.mediator);
  const validation = [dRes.warning, aRes.warning, mRes.warning].filter(Boolean);

  const openRouterModels = {
    drafter: dRes.model,
    adversarial: aRes.model,
    mediator: mRes.model,
  };
  const geminiModels = {
    drafter: DEFAULT_GEMINI_MODEL,
    adversarial: DEFAULT_GEMINI_MODEL,
    mediator: DEFAULT_GEMINI_MODEL,
  };

  const providers: Array<{
    id: 'gemini' | 'openrouter';
    model: string;
    agent_models: typeof geminiModels;
    external: boolean;
    configured: boolean;
  }> = [];

  if (hasOpenRouter) {
    providers.push({
      id: 'openrouter',
      model: `${openRouterModels.drafter} / ${openRouterModels.adversarial} / ${openRouterModels.mediator}`,
      agent_models: openRouterModels,
      external: true,
      configured: true,
    });
  }
  if (hasGemini) {
    providers.push({
      id: 'gemini',
      model: DEFAULT_GEMINI_MODEL,
      agent_models: geminiModels,
      external: true,
      configured: true,
    });
  }

  return { providers, hasGemini, hasOpenRouter, validation };
}

// ── File Parsing & Multipart ─────────────────────────────────────────────────

interface MultipartResult {
  fields: Record<string, string>;
  file?: { filename: string; contentType: string; data: Buffer };
}

async function readRawBody(req: Request, maxBytes = 25 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Upload exceeds 25 MB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseMultipart(body: Buffer, contentType: string): MultipartResult {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!match) {
    throw new Error('Missing multipart boundary header.');
  }
  const boundary = match[1] || match[2];
  const sep = Buffer.from(`--${boundary}`);
  const crlfCrlf = Buffer.from('\r\n\r\n');

  const fields: Record<string, string> = {};
  let file: MultipartResult['file'];

  let pos = body.indexOf(sep);
  while (pos !== -1) {
    pos += sep.length;
    if (body.subarray(pos, pos + 2).toString() === '--') break;
    if (body.subarray(pos, pos + 2).toString() === '\r\n') pos += 2;

    const next = body.indexOf(sep, pos);
    if (next === -1) break;
    let part = body.subarray(pos, next);
    if (part.subarray(part.length - 2).toString() === '\r\n') {
      part = part.subarray(0, part.length - 2);
    }

    const headerEnd = part.indexOf(crlfCrlf);
    if (headerEnd === -1) {
      pos = next;
      continue;
    }
    const headerText = part.subarray(0, headerEnd).toString('utf8');
    const content = part.subarray(headerEnd + 4);

    const nameMatch = /name="([^"]+)"/i.exec(headerText);
    const filenameMatch = /filename="([^"]*)"/i.exec(headerText);
    const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText);

    if (nameMatch) {
      const name = nameMatch[1];
      if (filenameMatch) {
        file = {
          filename: filenameMatch[1] || 'contract.txt',
          contentType: (ctMatch?.[1] || 'application/octet-stream').trim(),
          data: Buffer.from(content),
        };
      } else {
        fields[name] = content.toString('utf8');
      }
    }
    pos = next;
  }

  return { fields, file };
}

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/json') && (req as unknown as { body?: unknown }).body && typeof (req as unknown as { body?: unknown }).body === 'object') {
    return (req as unknown as { body: Record<string, unknown> }).body;
  }
  const raw = await readRawBody(req, 5 * 1024 * 1024);
  if (!raw.length) return {};
  return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
}

interface ParsedPage {
  page_number: number;
  start_char: number;
  end_char: number;
  text: string;
}

async function parseUploadedFile(fileName: string, data: Buffer): Promise<{
  text: string;
  pages: ParsedPage[];
  source_format: 'pdf' | 'docx' | 'txt' | 'md';
  warnings: string[];
}> {
  const lower = fileName.toLowerCase();
  const warnings: string[] = [];

  if (lower.endsWith('.pdf')) {
    const res = await extractPdfText(new Uint8Array(data), { mergePages: false });
    const pageTexts: string[] = Array.isArray(res.text) ? res.text : [String(res.text ?? '')];
    const pages: ParsedPage[] = [];
    let full = '';
    pageTexts.forEach((pt, idx) => {
      const clean = (pt || '').replace(/\r\n/g, '\n').trim();
      const start = full.length;
      if (full.length > 0) full += '\n\n';
      const pStart = full.length;
      full += clean;
      pages.push({
        page_number: idx + 1,
        start_char: pStart,
        end_char: full.length,
        text: clean,
      });
      void start;
    });
    if (full.trim().length < 20) {
      warnings.push('Very little selectable text extracted; scanned PDFs require OCR.');
    }
    return { text: full, pages, source_format: 'pdf', warnings };
  }

  if (lower.endsWith('.docx')) {
    const extracted = await mammoth.extractRawText({ buffer: data });
    const clean = (extracted.value || '').replace(/\r\n/g, '\n').trim();
    if (extracted.messages?.length) {
      warnings.push(`DOCX parser reported ${extracted.messages.length} note(s).`);
    }
    const pages = paginateByLength(clean);
    return { text: clean, pages, source_format: 'docx', warnings };
  }

  const fmt: 'txt' | 'md' = lower.endsWith('.md') ? 'md' : 'txt';
  const clean = data.toString('utf8').replace(/\r\n/g, '\n').trim();
  return { text: clean, pages: paginateByLength(clean), source_format: fmt, warnings };
}

function paginateByLength(text: string, charsPerPage = 3000): ParsedPage[] {
  if (!text) return [{ page_number: 1, start_char: 0, end_char: 0, text: '' }];
  const pages: ParsedPage[] = [];
  let offset = 0;
  let pageNum = 1;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + charsPerPage);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > offset + charsPerPage * 0.6) end = nl;
    }
    pages.push({
      page_number: pageNum++,
      start_char: offset,
      end_char: end,
      text: text.slice(offset, end),
    });
    offset = end;
  }
  return pages;
}

function pageRangeForSpan(pages: ParsedPage[], start: number, end: number): [number, number] {
  let first = 1;
  let last = pages.length || 1;
  for (const p of pages) {
    if (start >= p.start_char && start <= p.end_char) {
      first = p.page_number;
      break;
    }
  }
  for (const p of pages) {
    if (end >= p.start_char && end <= p.end_char) {
      last = p.page_number;
      break;
    }
  }
  return [first, Math.max(first, last)];
}

function countTokensApprox(text: string): number {
  return Math.max(1, Math.round(text.split(/\s+/).filter(Boolean).length * 1.3));
}

function extractCrossRefs(text: string): string[] {
  const refs = new Set<string>();
  const re = /\b(?:Section|Article|Clause)\s+(\d+(?:\.\d+)*|[IVXLCDM]+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    refs.add(m[0].trim());
  }
  return Array.from(refs);
}

interface ClauseNode {
  clause_id: string;
  parent_id: string | null;
  level: 'article' | 'section' | 'clause' | 'subclause' | 'window';
  heading: string;
  text: string;
  section_path: string;
  page_range: [number, number];
  char_span: [number, number];
  token_count: number;
  cross_refs: string[];
  children_ids: string[];
  fallback_warning?: string;
}

interface ChunkNode {
  chunk_id: string;
  text: string;
  page_range: [number, number];
  char_span: [number, number];
  token_count: number;
  heading: string;
}

function segmentClauses(text: string, pages: ParsedPage[]): ClauseNode[] {
  const lines = text.split('\n');
  const headingRe =
    /^(?:(ARTICLE\s+[IVXLCDM\d]+[\s:—.-]*.*)|(Section\s+\d+(?:\.\d+)*[\s:—.-]*.*)|(\d+(?:\.\d+){0,3}\.?\s+[A-Z][^\n]{1,90}))$/i;

  const markers: Array<{ offset: number; heading: string; level: ClauseNode['level'] }> = [];
  let cursor = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length >= 4 && trimmed.length <= 120 && headingRe.test(trimmed)) {
      const level: ClauseNode['level'] = /^ARTICLE\b/i.test(trimmed)
        ? 'article'
        : /^Section\s+\d+\.\d+/i.test(trimmed) || /^\d+\.\d+/.test(trimmed)
          ? 'clause'
          : 'section';
      markers.push({ offset: cursor, heading: trimmed, level });
    }
    cursor += line.length + 1;
  }

  const clauses: ClauseNode[] = [];
  let currentArticleId: string | null = null;
  let currentArticleHeading = '';

  if (markers.length >= 2) {
    for (let i = 0; i < markers.length; i++) {
      const cur = markers[i];
      const nextOffset = i + 1 < markers.length ? markers[i + 1].offset : text.length;
      const body = text.slice(cur.offset, nextOffset).trim();
      if (body.length < 18) continue;

      const clauseId = `sec-${i + 1}`;
      if (cur.level === 'article') {
        currentArticleId = clauseId;
        currentArticleHeading = cur.heading;
      }
      const parentId = cur.level === 'article' ? null : currentArticleId;
      const sectionPath =
        parentId && currentArticleHeading ? `${currentArticleHeading} > ${cur.heading}` : cur.heading;

      const node: ClauseNode = {
        clause_id: clauseId,
        parent_id: parentId,
        level: cur.level,
        heading: cur.heading,
        text: body,
        section_path: sectionPath,
        page_range: pageRangeForSpan(pages, cur.offset, cur.offset + body.length),
        char_span: [cur.offset, cur.offset + body.length],
        token_count: countTokensApprox(body),
        cross_refs: extractCrossRefs(body),
        children_ids: [],
      };
      if (parentId) {
        const parent = clauses.find((c) => c.clause_id === parentId);
        if (parent) parent.children_ids.push(clauseId);
      }
      clauses.push(node);
    }
  }

  if (clauses.length === 0) {
    // Fallback sliding-window segmentation when no legal headings exist
    const windowSize = 950;
    const step = 800;
    let offset = 0;
    let idx = 1;
    while (offset < text.length) {
      let end = Math.min(text.length, offset + windowSize);
      if (end < text.length) {
        const sp = text.lastIndexOf(' ', end);
        if (sp > offset + 400) end = sp;
      }
      const slice = text.slice(offset, end).trim();
      if (slice.length > 0) {
        clauses.push({
          clause_id: `win-${idx}`,
          parent_id: null,
          level: 'window',
          heading: `Excerpt ${idx}`,
          text: slice,
          section_path: `Excerpt ${idx}`,
          page_range: pageRangeForSpan(pages, offset, end),
          char_span: [offset, end],
          token_count: countTokensApprox(slice),
          cross_refs: extractCrossRefs(slice),
          children_ids: [],
          fallback_warning: 'No numbered headings detected; segmented by text window.',
        });
        idx += 1;
      }
      if (end >= text.length) break;
      offset += step;
    }
  }

  return clauses;
}

function segmentChunks(text: string, pages: ParsedPage[]): ChunkNode[] {
  const chunks: ChunkNode[] = [];
  const size = 650;
  const overlap = 100;
  let offset = 0;
  let i = 1;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + size);
    if (end < text.length) {
      const sp = text.lastIndexOf(' ', end);
      if (sp > offset + 300) end = sp;
    }
    const slice = text.slice(offset, end).trim();
    if (slice) {
      chunks.push({
        chunk_id: `chk-${i}`,
        text: slice,
        page_range: pageRangeForSpan(pages, offset, end),
        char_span: [offset, end],
        token_count: countTokensApprox(slice),
        heading: `Chunk ${i}`,
      });
      i += 1;
    }
    if (end >= text.length) break;
    offset += size - overlap;
  }
  return chunks;
}

// ── Persistence ──────────────────────────────────────────────────────────────

interface StoredContract {
  id: string;
  title: string;
  category: string;
  file_name: string;
  source_format: 'pdf' | 'docx' | 'txt' | 'md';
  page_count: number;
  clause_count: number;
  chunk_count: number;
  cross_ref_count: number;
  max_depth: number;
  warning_count: number;
  created_at: string;
  is_sample: boolean;
  full_text: string;
  pages: ParsedPage[];
  clauses: ClauseNode[];
  chunks: ChunkNode[];
  warnings: string[];
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '');
}

function loadContracts(): StoredContract[] {
  ensureDirs();
  const out: StoredContract[] = [];
  for (const name of fs.readdirSync(CONTRACTS_DIR)) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, name), 'utf8')) as StoredContract;
      if (parsed && parsed.id && Array.isArray(parsed.clauses)) {
        out.push(parsed);
      }
    } catch {
      // Skip corrupt file
    }
  }
  out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return out;
}

function loadContract(id: string): StoredContract | null {
  const safe = sanitizeId(id);
  const p = path.join(CONTRACTS_DIR, `${safe}.json`);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as StoredContract;
  } catch {
    return null;
  }
}

function saveContract(c: StoredContract): void {
  ensureDirs();
  fs.writeFileSync(path.join(CONTRACTS_DIR, `${sanitizeId(c.id)}.json`), JSON.stringify(c, null, 2), 'utf8');
}

function contractSummary(c: StoredContract) {
  return {
    id: c.id,
    title: c.title,
    category: c.category,
    file_name: c.file_name,
    source_format: c.source_format,
    page_count: c.page_count,
    clause_count: c.clause_count,
    chunk_count: c.chunk_count,
    cross_ref_count: c.cross_ref_count,
    max_depth: c.max_depth,
    warning_count: c.warning_count,
    created_at: c.created_at,
    is_sample: c.is_sample,
  };
}

function loadDebates(contractId: string): Array<Record<string, unknown>> {
  ensureDirs();
  const p = path.join(DEBATES_DIR, `${sanitizeId(contractId)}.json`);
  if (!fs.existsSync(p)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveDebate(contractId: string, record: Record<string, unknown>): void {
  ensureDirs();
  const list = loadDebates(contractId);
  const next = [record, ...list.filter((d) => d.id !== record.id)].slice(0, 40);
  fs.writeFileSync(
    path.join(DEBATES_DIR, `${sanitizeId(contractId)}.json`),
    JSON.stringify(next, null, 2),
    'utf8',
  );
}

function appendJsonl(filePath: string, entry: Record<string, unknown>): void {
  try {
    ensureDirs();
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Non-fatal logging
  }
}

function readJsonl(filePath: string, limit = 100): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  try {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

// ── Hybrid Retrieval (BM25 + TF-IDF Cosine + RRF) & Confidence Gate ─────────

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'what', 'which', 'who', 'when', 'where',
  'how', 'does', 'did', 'will', 'can', 'any', 'all', 'its', 'into', 'upon',
  'under', 'such', 'other', 'than', 'then', 'about', 'after', 'before', 'each',
]);

function tokenize(text: string): string[] {
  return (text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function runHybridRetrieval(
  contract: StoredContract,
  query: string,
  mode: 'clause' | 'chunk',
  topK = 5,
) {
  const t0 = performance.now();
  const docs =
    mode === 'clause'
      ? contract.clauses.map((c) => ({
          id: c.clause_id,
          heading: c.heading,
          section_path: c.section_path,
          text: c.text,
          page_range: c.page_range,
          char_span: c.char_span,
        }))
      : contract.chunks.map((c) => ({
          id: c.chunk_id,
          heading: c.heading,
          section_path: c.heading,
          text: c.text,
          page_range: c.page_range,
          char_span: c.char_span,
        }));

  const qTokens = tokenize(query);
  const qSet = new Set(qTokens);
  const docTokens = docs.map((d) => tokenize(`${d.heading} ${d.text}`));
  const N = Math.max(1, docs.length);
  const avgdl = docTokens.reduce((s, dt) => s + dt.length, 0) / N || 1;

  const df = new Map<string, number>();
  for (const dt of docTokens) {
    const seen = new Set(dt);
    for (const tok of seen) {
      df.set(tok, (df.get(tok) || 0) + 1);
    }
  }

  // BM25 + TF-IDF Cosine
  const k1 = 1.5;
  const b = 0.75;
  const bm25Scores: number[] = [];
  const denseScores: number[] = [];

  for (let i = 0; i < docs.length; i++) {
    const dt = docTokens[i];
    const tf = new Map<string, number>();
    for (const tok of dt) tf.set(tok, (tf.get(tok) || 0) + 1);

    let bm25 = 0;
    let dot = 0;
    let dNorm = 0;
    let qNorm = 0;

    for (const qt of qSet) {
      const f = tf.get(qt) || 0;
      const docFreq = df.get(qt) || 0;
      const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      if (f > 0) {
        bm25 += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + b * (dt.length / avgdl)));
        dot += idf * (1 + Math.log(f)) * idf;
      }
      qNorm += idf * idf;
    }
    for (const [tok, f] of tf.entries()) {
      const docFreq = df.get(tok) || 0;
      const idf = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      const w = idf * (1 + Math.log(f));
      dNorm += w * w;
    }
    const cosine = qNorm > 0 && dNorm > 0 ? dot / (Math.sqrt(qNorm) * Math.sqrt(dNorm)) : 0;

    bm25Scores.push(bm25);
    denseScores.push(cosine);
  }

  const bm25Order = docs
    .map((d, i) => ({ id: d.id, score: bm25Scores[i], idx: i }))
    .sort((a, b) => b.score - a.score);
  const denseOrder = docs
    .map((d, i) => ({ id: d.id, score: denseScores[i], idx: i }))
    .sort((a, b) => b.score - a.score);

  const bm25RankMap = new Map(bm25Order.map((r, i) => [r.id, i + 1]));
  const denseRankMap = new Map(denseOrder.map((r, i) => [r.id, i + 1]));

  const maxBm25 = Math.max(0.0001, ...bm25Scores);
  const rrfK = 60;

  const hits = docs.map((d, i) => {
    const bRank = bm25RankMap.get(d.id) ?? N;
    const dRank = denseRankMap.get(d.id) ?? N;
    const rrf = 1 / (rrfK + bRank) + 1 / (rrfK + dRank);
    const normBm25 = bm25Scores[i] / maxBm25;
    const termCoverage =
      qSet.size > 0
        ? Array.from(qSet).filter((t) => docTokens[i].includes(t)).length / qSet.size
        : 0;
    // Calibrated preview confidence score [0, 1] combining coverage, cosine, and normalized BM25
    const finalScore =
      qSet.size > 0 && termCoverage === 0
        ? 0.05
        : Math.min(0.99, 0.45 * termCoverage + 0.30 * Math.min(1, denseScores[i] * 2.2) + 0.25 * normBm25);

    return {
      ...d,
      dense_score: Number(denseScores[i].toFixed(4)),
      bm25_score: Number(bm25Scores[i].toFixed(4)),
      rrf_score: Number(rrf.toFixed(4)),
      rerank_score: Number(finalScore.toFixed(4)),
      final_score: Number(finalScore.toFixed(4)),
      dense_rank: denseScores[i] > 0 ? dRank : null,
      bm25_rank: bm25Scores[i] > 0 ? bRank : null,
    };
  });

  hits.sort((a, b) => b.final_score - a.final_score);
  const topHits = hits.slice(0, Math.min(topK, hits.length));

  const topDenseIds = denseOrder.filter((r) => r.score > 0).slice(0, topK).map((r) => r.id);
  const topBm25Ids = bm25Order.filter((r) => r.score > 0).slice(0, topK).map((r) => r.id);
  const union = new Set([...topDenseIds, ...topBm25Ids]);
  const inter = topDenseIds.filter((id) => topBm25Ids.includes(id));
  const agreement = union.size > 0 ? inter.length / union.size : 0;

  return {
    mode,
    hits: topHits,
    agreement: Number(agreement.toFixed(4)),
    used_reranker: false,
    latency_ms: Math.round(performance.now() - t0),
    top_dense_ids: topDenseIds,
    top_bm25_ids: topBm25Ids,
  };
}

function evaluateGate(retrieval: ReturnType<typeof runHybridRetrieval>, cfgOverride?: Record<string, unknown>) {
  const cfg = {
    w1: Number(cfgOverride?.w1 ?? DEFAULT_GATE.w1),
    w2: Number(cfgOverride?.w2 ?? DEFAULT_GATE.w2),
    w3: Number(cfgOverride?.w3 ?? DEFAULT_GATE.w3),
    tau: Number(cfgOverride?.tau ?? DEFAULT_GATE.tau),
    delta: Number(cfgOverride?.delta ?? DEFAULT_GATE.delta),
    use_reranker: Boolean(cfgOverride?.use_reranker ?? DEFAULT_GATE.use_reranker),
  };

  if (!retrieval.hits.length) {
    return {
      passed: false,
      reason_code: 'empty_retrieval',
      reason: 'No clauses were retrieved from this contract.',
      confidence_score: 0,
      s1: 0,
      s2: 0,
      margin: 0,
      agreement: 0,
      top_candidates: [],
      config_used: cfg,
    };
  }

  const s1 = retrieval.hits[0].final_score;
  const s2 = retrieval.hits[1]?.final_score ?? 0;
  const margin = Math.max(0, s1 - s2);
  const a = retrieval.agreement;
  const k = cfg.w1 * s1 + cfg.w2 * margin + cfg.w3 * a;

  let passed = true;
  let reasonCode: 'passed' | 'low_confidence' | 'ambiguous_margin' = 'passed';
  let reason = `Confidence k=${k.toFixed(3)} >= τ=${cfg.tau.toFixed(2)} and margin Δ=${margin.toFixed(3)} >= δ=${cfg.delta.toFixed(2)}.`;

  if (k < cfg.tau) {
    passed = false;
    reasonCode = 'low_confidence';
    reason = `Insufficient contract evidence: k=${k.toFixed(3)} is below threshold τ=${cfg.tau.toFixed(2)}.`;
  } else if (margin < cfg.delta && s1 < 0.72) {
    passed = false;
    reasonCode = 'ambiguous_margin';
    reason = `Ambiguous top clauses: margin Δ=${margin.toFixed(3)} is below δ=${cfg.delta.toFixed(2)}.`;
  }

  return {
    passed,
    reason_code: reasonCode,
    reason,
    confidence_score: Number(k.toFixed(4)),
    s1: Number(s1.toFixed(4)),
    s2: Number(s2.toFixed(4)),
    margin: Number(margin.toFixed(4)),
    agreement: Number(a.toFixed(4)),
    top_candidates: retrieval.hits.slice(0, 3),
    config_used: cfg,
  };
}

// ── Quote Verifier (Normalization + Exact / Fuzzy + Critical Tokens) ─────────

function normalizeForVerify(s: string): string {
  return (s || '')
    .replace(/(\w)-\s*\n\s*(\w)/g, '$1$2')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractCriticalTokens(s: string) {
  const low = normalizeForVerify(s);
  const negations = Array.from(low.matchAll(/\b(?:shall not|must not|may not|not|never|neither|nor|none|except|unless|without)\b/g)).map((m) => m[0]);
  const modals = Array.from(low.matchAll(/\b(?:shall|must|may|should|will)\b/g)).map((m) => m[0]);
  const numbers = Array.from(low.matchAll(/\$?\d+(?:[.,]\d+)*(?:%|days?|months?|years?)?/g)).map((m) => m[0]);
  return { negations: new Set(negations), modals: new Set(modals), numbers: new Set(numbers) };
}

function diceBigramSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const mapA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    mapA.set(bg, (mapA.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const cnt = mapA.get(bg) || 0;
    if (cnt > 0) {
      inter++;
      mapA.set(bg, cnt - 1);
    }
  }
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

function verifyQuoteAgainstClauses(
  clauses: ClauseNode[],
  agent: string,
  round: number,
  attempt: number,
  targetId: string,
  clauseId: string,
  quote: string,
  threshold = 0.9,
) {
  const clause = clauses.find((c) => c.clause_id === clauseId);
  const nliUnavailable = {
    label: 'unavailable' as const,
    score: 0,
    model: 'cross-encoder/nli-deberta-v3-base',
    detail: 'Local NLI check runs only in the Python FastAPI offline backend.',
  };

  if (!clause) {
    return {
      agent,
      round,
      attempt,
      target_id: targetId,
      clause_id: clauseId,
      clause_exists: false,
      match_score: 0,
      passed: false,
      fuzzy_pass: false,
      match_type: 'rejected_missing_clause',
      critical_token_issues: [],
      reason: `Clause '${clauseId}' does not exist in this contract.`,
      quote,
      groundedness: nliUnavailable,
    };
  }

  const normQuote = normalizeForVerify(quote);
  if (normQuote.length < 12) {
    return {
      agent,
      round,
      attempt,
      target_id: targetId,
      clause_id: clauseId,
      clause_exists: true,
      match_score: 0,
      passed: false,
      fuzzy_pass: false,
      match_type: 'rejected_too_short',
      critical_token_issues: [],
      reason: 'Quoted text is too short to verify (< 12 characters).',
      quote,
      groundedness: nliUnavailable,
    };
  }

  const normClause = normalizeForVerify(clause.text);
  const exactIdx = normClause.indexOf(normQuote);
  if (exactIdx >= 0) {
    const rawIdx = clause.text.toLowerCase().indexOf(quote.trim().slice(0, 24).toLowerCase());
    const spanStart = clause.char_span[0] + Math.max(0, rawIdx >= 0 ? rawIdx : 0);
    const spanEnd = Math.min(clause.char_span[1], spanStart + quote.trim().length);
    return {
      agent,
      round,
      attempt,
      target_id: targetId,
      clause_id: clauseId,
      clause_exists: true,
      match_score: 1,
      passed: true,
      fuzzy_pass: false,
      match_type: 'exact_pass',
      critical_token_issues: [],
      reason: 'Exact normalized quote verified against source clause.',
      matched_span: [spanStart, spanEnd],
      quote,
      groundedness: nliUnavailable,
    };
  }

  // Sliding-window fuzzy match fallback
  const qLen = normQuote.length;
  const step = Math.max(4, Math.floor(qLen / 10));
  let bestScore = 0;
  let bestStart = 0;
  let bestSlice = '';
  for (let i = 0; i <= Math.max(0, normClause.length - Math.floor(qLen * 0.7)); i += step) {
    const slice = normClause.slice(i, i + qLen);
    const sc = diceBigramSimilarity(normQuote, slice);
    if (sc > bestScore) {
      bestScore = sc;
      bestStart = i;
      bestSlice = slice;
    }
  }

  if (bestScore >= threshold) {
    const qt = extractCriticalTokens(normQuote);
    const ct = extractCriticalTokens(bestSlice);
    const issues: string[] = [];
    for (const tok of qt.negations) if (!ct.negations.has(tok)) issues.push(`negation mismatch: '${tok}'`);
    for (const tok of qt.modals) if (!ct.modals.has(tok)) issues.push(`modal mismatch: '${tok}'`);
    for (const tok of qt.numbers) if (!ct.numbers.has(tok)) issues.push(`number/term mismatch: '${tok}'`);

    if (issues.length > 0) {
      return {
        agent,
        round,
        attempt,
        target_id: targetId,
        clause_id: clauseId,
        clause_exists: true,
        match_score: Number(bestScore.toFixed(4)),
        passed: false,
        fuzzy_pass: false,
        match_type: 'rejected_critical_token',
        critical_token_issues: issues,
        reason: `Fuzzy match blocked by critical-token check: ${issues.join(', ')}.`,
        quote,
        groundedness: nliUnavailable,
      };
    }

    const spanStart = clause.char_span[0] + Math.min(clause.text.length, bestStart);
    const spanEnd = Math.min(clause.char_span[1], spanStart + quote.trim().length);
    return {
      agent,
      round,
      attempt,
      target_id: targetId,
      clause_id: clauseId,
      clause_exists: true,
      match_score: Number(bestScore.toFixed(4)),
      passed: true,
      fuzzy_pass: true,
      match_type: 'fuzzy_pass',
      critical_token_issues: [],
      reason: `Fuzzy match passed (${Math.round(bestScore * 100)}%) with critical tokens intact.`,
      matched_span: [spanStart, spanEnd],
      quote,
      groundedness: nliUnavailable,
    };
  }

  return {
    agent,
    round,
    attempt,
    target_id: targetId,
    clause_id: clauseId,
    clause_exists: true,
    match_score: Number(bestScore.toFixed(4)),
    passed: false,
    fuzzy_pass: false,
    match_type: 'rejected_low_similarity',
    critical_token_issues: [],
    reason: `Best similarity ${Math.round(bestScore * 100)}% is below required ${Math.round(threshold * 100)}%.`,
    quote,
    groundedness: nliUnavailable,
  };
}

// ── External LLM Callers (Gemini Interactions API + OpenRouter) ──────────────

interface LLMCallResult {
  rawText: string;
  parsed: Record<string, unknown>;
  model: string;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost_usd: number;
    cost_source: 'provider' | 'catalog' | 'unknown';
  };
  latencyMs: number;
}

function stripReasoningTags(text: string): string {
  return (text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim();
}

function stripJsonFences(text: string): string {
  const t = stripReasoningTags(text);
  if (t.startsWith('```')) {
    return t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const firstBrace = t.indexOf('{');
  const lastBrace = t.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return t.slice(firstBrace, lastBrace + 1);
  }
  return t;
}

function temperatureForSeat(seat?: 'drafter' | 'adversarial' | 'mediator'): number {
  if (seat === 'drafter') return 0.2;
  if (seat === 'adversarial') return 0.5;
  return 0.1;
}

async function callExternalAgentLLM(params: {
  provider: 'gemini' | 'openrouter';
  model: string;
  seat?: 'drafter' | 'adversarial' | 'mediator';
  systemPrompt: string;
  userPrompt: string;
  schema: Record<string, unknown>;
}): Promise<LLMCallResult> {
  const t0 = performance.now();

  if (params.provider === 'gemini') {
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured on the preview server.');
    }
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const interaction = await ai.interactions.create({
      model: params.model || DEFAULT_GEMINI_MODEL,
      input: params.userPrompt,
      system_instruction: params.systemPrompt,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: params.schema,
      },
      generation_config: { thinking_level: 'low' },
      store: false,
    });
    const rawText = interaction.output_text ?? '';
    const cleaned = stripJsonFences(rawText);
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const promptTok = Math.max(1, Math.round((params.systemPrompt.length + params.userPrompt.length) / 4));
    const compTok = Math.max(1, Math.round(rawText.length / 4));
    return {
      rawText,
      parsed,
      model: params.model || DEFAULT_GEMINI_MODEL,
      usage: {
        prompt_tokens: promptTok,
        completion_tokens: compTok,
        total_tokens: promptTok + compTok,
        cost_usd: 0,
        cost_source: 'unknown',
      },
      latencyMs: Math.round(performance.now() - t0),
    };
  }

  // OpenRouter (matches backend/app/agents/external_providers.py)
  const orKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!orKey) {
    throw new Error('OPENROUTER_API_KEY is not configured on the preview server.');
  }
  const sysWithSchema =
    `${params.systemPrompt}\n\n` +
    'Put `message` FIRST in every JSON object. ' +
    `Respond ONLY with a valid JSON object matching schema:\n${JSON.stringify(params.schema)}`;
  const temp = temperatureForSeat(params.seat);
  let lastErr: Error | null = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const body: Record<string, unknown> = {
      model: params.model,
      temperature: temp,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: sysWithSchema },
        {
          role: 'user',
          content:
            attempt === 1 || !lastErr
              ? params.userPrompt
              : `${params.userPrompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION: ${lastErr.message}\nReturn ONLY valid JSON matching the schema.`,
        },
      ],
    };
    if (params.model.toLowerCase().includes('nemotron')) {
      body.reasoning = { effort: 'none' };
    }

    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${orKey}`,
          'X-Title': 'ClauseGuard Contract Review',
        },
        body: JSON.stringify(body),
      });
      if ((resp.status === 429 || resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt === 1) {
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      if (!resp.ok) {
        const errText = redactText(await resp.text());
        throw new Error(`OpenRouter HTTP ${resp.status} (${params.model}): ${errText.slice(0, 260)}`);
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cost?: number };
      };
      const rawText = stripReasoningTags(data.choices?.[0]?.message?.content ?? '{}');
      const parsed = JSON.parse(stripJsonFences(rawText)) as Record<string, unknown>;
      const u = data.usage || {};
      return {
        rawText,
        parsed,
        model: params.model,
        usage: {
          prompt_tokens: Number(u.prompt_tokens || 0),
          completion_tokens: Number(u.completion_tokens || 0),
          total_tokens: Number(u.total_tokens || 0),
          cost_usd: Number(u.cost || 0),
          cost_source: typeof u.cost === 'number' ? 'provider' : 'unknown',
        },
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(redactText(String(err)));
      if (attempt === 2) throw lastErr;
    }
  }
  throw lastErr ?? new Error(`OpenRouter failed for ${params.model}.`);
}

// ── JSON Schemas (message FIRST) ─────────────────────────────────────────────

const CLAIMS_SCHEMA = {
  type: 'object',
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          claim_id: { type: 'string' },
          topic: { type: 'string' },
          clause_id: { type: 'string' },
          quote: { type: 'string' },
          finding: { type: 'string' },
          risk_level: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        },
        required: ['message', 'claim_id', 'topic', 'clause_id', 'quote', 'finding', 'risk_level'],
      },
    },
  },
  required: ['claims'],
};

const OBJECTIONS_SCHEMA = {
  type: 'object',
  properties: {
    objections: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          claim_id: { type: 'string' },
          clause_id: { type: 'string' },
          attack_type: { type: 'string', enum: ['unsupported', 'miscited', 'overbroad', 'missing_exception'] },
          reason: { type: 'string' },
          counter_quote: { type: 'string' },
          severity: { type: 'string', enum: ['minor', 'major'] },
        },
        required: ['message', 'claim_id', 'clause_id', 'attack_type', 'reason', 'counter_quote', 'severity'],
      },
    },
  },
  required: ['objections'],
};

const REBUTTALS_SCHEMA = {
  type: 'object',
  properties: {
    rebuttals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          claim_id: { type: 'string' },
          clause_id: { type: 'string' },
          stance: { type: 'string', enum: ['defend', 'concede', 'amend'] },
          response: { type: 'string' },
          rebuttal_quote: { type: 'string' },
        },
        required: ['message', 'claim_id', 'clause_id', 'stance', 'response', 'rebuttal_quote'],
      },
    },
  },
  required: ['rebuttals'],
};

const VERDICTS_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'string' },
          claim_id: { type: 'string' },
          topic: { type: 'string' },
          clause_id: { type: 'string' },
          status: { type: 'string', enum: ['grounded', 'disputed', 'refused'] },
          risk_level: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
          finding: { type: 'string' },
          quote: { type: 'string' },
          rationale: { type: 'string' },
          dissent_summary: { type: 'string' },
          confidence: { type: 'number' },
        },
        required: ['message', 'claim_id', 'topic', 'clause_id', 'status', 'risk_level', 'finding', 'quote', 'rationale', 'dissent_summary', 'confidence'],
      },
    },
  },
  required: ['verdicts'],
};

function sendSse(res: Response, type: string, payload: unknown): void {
  const frame = JSON.stringify({ type, timestamp: new Date().toISOString(), payload });
  res.write(`event: ${type}\ndata: ${frame}\n\n`);
}

function buildHealthPayload() {
  const { providers, hasGemini, hasOpenRouter, validation } = getConfiguredProviders();
  const primary = providers[0] ?? {
    id: 'gemini' as const,
    model: DEFAULT_GEMINI_MODEL,
    agent_models: {
      drafter: DEFAULT_GEMINI_MODEL,
      adversarial: DEFAULT_GEMINI_MODEL,
      mediator: DEFAULT_GEMINI_MODEL,
    },
    external: true,
    configured: false,
  };
  return {
    status: 'ok',
    run_mode: 'external',
    provider: primary.id,
    model: primary.model,
    agent_models: primary.agent_models,
    external: true,
    has_api_key: hasGemini || hasOpenRouter,
    model_validation: validation,
    secret_model_var_warnings: validation.map((v) => v!.env_var),
    available_providers: providers,
    contract_count: loadContracts().length,
    embedding_model: 'lexical-bm25-tfidf (cloud preview)',
    reranker_model: 'none (cloud preview)',
    nli_model: 'cross-encoder/nli-deberta-v3-base (local FastAPI only)',
    hf_offline: false,
    embedder_cached: false,
    reranker_cached: false,
    nli_cached: false,
    ollama_reachable: false,
    model_pulled: false,
    ollama_models: [],
    network_guard_active: false,
    network_guard_blocked_count: 0,
    fully_offline_ready: false,
    external_confirmed: false,
    preview_fallback: true,
  };
}

// ── Route Dispatcher ─────────────────────────────────────────────────────────

export async function handlePreviewApiRequest(req: Request, res: Response): Promise<void> {
  ensureDirs();
  const urlPath = (req.originalUrl || req.url).split('?')[0].replace(/^\/api(?=\/|$)/, '') || '/';
  const method = req.method.toUpperCase();

  try {
    // GET /health or GET /mode
    if ((urlPath === '/health' || urlPath === '/mode') && method === 'GET') {
      res.status(200).json(buildHealthPayload());
      return;
    }

    // POST /mode
    if (urlPath === '/mode' && method === 'POST') {
      const body = await readJsonBody(req);
      if (body.run_mode === 'offline') {
        res.status(503).json({
          detail:
            'Offline Local mode (Ollama + ChromaDB + network guard) requires running ClauseGuard locally with Docker/FastAPI. Use Online 3-Agent here in cloud preview.',
        });
        return;
      }
      res.status(200).json({ ...buildHealthPayload(), external_confirmed: Boolean(body.external_confirmed) });
      return;
    }

    // GET /contracts
    if (urlPath === '/contracts' && method === 'GET') {
      res.status(200).json({ contracts: loadContracts().map(contractSummary) });
      return;
    }

    // GET /contracts/:id
    const singleMatch = /^\/contracts\/([^/]+)$/.exec(urlPath);
    if (singleMatch && method === 'GET') {
      const c = loadContract(decodeURIComponent(singleMatch[1]));
      if (!c) {
        res.status(404).json({ detail: 'Contract not found.' });
        return;
      }
      res.status(200).json({ contract: c });
      return;
    }

    // DELETE /contracts/:id
    if (singleMatch && method === 'DELETE') {
      const safe = sanitizeId(decodeURIComponent(singleMatch[1]));
      const cp = path.join(CONTRACTS_DIR, `${safe}.json`);
      const dp = path.join(DEBATES_DIR, `${safe}.json`);
      if (fs.existsSync(cp)) fs.unlinkSync(cp);
      if (fs.existsSync(dp)) fs.unlinkSync(dp);
      res.status(200).json({ ok: true });
      return;
    }

    // GET /contracts/:id/debates
    const debatesMatch = /^\/contracts\/([^/]+)\/debates$/.exec(urlPath);
    if (debatesMatch && method === 'GET') {
      res.status(200).json({ debates: loadDebates(decodeURIComponent(debatesMatch[1])) });
      return;
    }

    // DELETE /contracts/:id/debates/:debateId
    const delDebateMatch = /^\/contracts\/([^/]+)\/debates\/([^/]+)$/.exec(urlPath);
    if (delDebateMatch && method === 'DELETE') {
      const cid = sanitizeId(decodeURIComponent(delDebateMatch[1]));
      const did = decodeURIComponent(delDebateMatch[2]);
      const list = loadDebates(cid).filter((d) => d.id !== did);
      fs.writeFileSync(path.join(DEBATES_DIR, `${cid}.json`), JSON.stringify(list, null, 2), 'utf8');
      res.status(200).json({ ok: true });
      return;
    }

    // POST /upload or /upload/stream
    if ((urlPath === '/upload' || urlPath === '/upload/stream') && method === 'POST') {
      const isStream = urlPath === '/upload/stream';
      if (isStream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
      }

      const raw = await readRawBody(req);
      const { fields, file } = parseMultipart(raw, String(req.headers['content-type'] || ''));
      if (!file) {
        if (isStream) {
          sendSse(res, 'pipeline_error', { message: 'Missing uploaded contract file.' });
          res.end();
        } else {
          res.status(400).json({ detail: 'Missing uploaded contract file.' });
        }
        return;
      }

      if (isStream) sendSse(res, 'stage_status', { stage: 'parse', state: 'running', message: `Parsing ${file.filename}...` });
      const parsed = await parseUploadedFile(file.filename, file.data);
      if (parsed.text.trim().length < 20) {
        const msg = 'Could not extract readable text from this file.';
        if (isStream) {
          sendSse(res, 'stage_status', { stage: 'parse', state: 'error', message: msg });
          sendSse(res, 'pipeline_error', { message: msg });
          res.end();
        } else {
          res.status(400).json({ detail: msg });
        }
        return;
      }
      if (isStream) sendSse(res, 'stage_status', { stage: 'parse', state: 'completed', message: `${parsed.pages.length} page(s) parsed.` });

      if (isStream) sendSse(res, 'stage_status', { stage: 'segment', state: 'running', message: 'Segmenting hierarchical clauses...' });
      const clauses = segmentClauses(parsed.text, parsed.pages);
      const chunks = segmentChunks(parsed.text, parsed.pages);
      if (isStream) sendSse(res, 'stage_status', { stage: 'segment', state: 'completed', message: `${clauses.length} clauses · ${chunks.length} chunks.` });

      if (isStream) sendSse(res, 'stage_status', { stage: 'index', state: 'running', message: 'Building isolated preview hybrid index...' });
      const contractId = `ctr-${crypto.randomUUID().slice(0, 12)}`;
      const maxDepth = clauses.some((c) => c.parent_id) ? 2 : 1;
      const crossRefCount = clauses.reduce((s, c) => s + c.cross_refs.length, 0);
      const record: StoredContract = {
        id: contractId,
        title: (fields.title || file.filename.replace(/\.[^.]+$/, '')).trim(),
        category: (fields.category || 'Contract').trim(),
        file_name: file.filename,
        source_format: parsed.source_format,
        page_count: parsed.pages.length,
        clause_count: clauses.length,
        chunk_count: chunks.length,
        cross_ref_count: crossRefCount,
        max_depth: maxDepth,
        warning_count: parsed.warnings.length + clauses.filter((c) => c.fallback_warning).length,
        created_at: new Date().toISOString(),
        is_sample: false,
        full_text: parsed.text,
        pages: parsed.pages,
        clauses,
        chunks,
        warnings: parsed.warnings,
      };
      saveContract(record);
      if (isStream) {
        sendSse(res, 'stage_status', {
          stage: 'index',
          state: 'completed',
          message: `Indexed ${record.clause_count} clause(s) locally in cloud preview.`,
          contract_id: record.id,
        });
        sendSse(res, 'final_answer', { status: 'complete', contract_id: record.id, contract: record });
        res.end();
      } else {
        res.status(200).json({ contract: record });
      }
      return;
    }

    // POST /compare
    if (urlPath === '/compare' && method === 'POST') {
      const body = await readJsonBody(req);
      const c = loadContract(String(body.contract_id || ''));
      if (!c) {
        res.status(404).json({ detail: 'Contract not found.' });
        return;
      }
      const query = String(body.query || '').trim();
      const gateCfg = (body.gate_config as Record<string, unknown> | undefined) ?? undefined;
      const clauseRet = runHybridRetrieval(c, query, 'clause', 5);
      const chunkRet = runHybridRetrieval(c, query, 'chunk', 5);
      res.status(200).json({
        query,
        contract_title: c.title,
        clause_mode: { retrieval: clauseRet, gate: evaluateGate(clauseRet, gateCfg) },
        chunk_mode: { retrieval: chunkRet, gate: evaluateGate(chunkRet, gateCfg) },
      });
      return;
    }

    // Logs / Queue / Eval
    if (urlPath === '/queue' && method === 'GET') {
      res.status(200).json({ queue: [] });
      return;
    }
    if (urlPath === '/verifier-logs' && method === 'GET') {
      res.status(200).json({ logs: readJsonl(VERIFIER_LOG_PATH) });
      return;
    }
    if (urlPath === '/gate-logs' && method === 'GET') {
      res.status(200).json({ logs: readJsonl(GATE_LOG_PATH) });
      return;
    }
    if (urlPath === '/eval/results' && method === 'GET') {
      res.status(404).json({ detail: 'Run `make eval` locally with the CUAD dataset to generate evaluation reports.' });
      return;
    }
    if (urlPath === '/evaluate' && method === 'POST') {
      res.status(503).json({ detail: 'Reproducible CUAD evaluation runs locally via `make eval` (Python FastAPI backend).' });
      return;
    }

    // POST /query/:id/stream — Live 3-agent / 4-round Online debate!
    const queryMatch = /^\/query\/([^/]+)\/stream$/.exec(urlPath);
    if (queryMatch && method === 'POST') {
      const contractId = decodeURIComponent(queryMatch[1]);
      const contract = loadContract(contractId);
      const body = await readJsonBody(req);
      const query = String(body.query || '').trim();
      const topK = Math.min(8, Math.max(2, Number(body.top_k || 5)));
      const gateCfg = (body.gate_config as Record<string, unknown> | undefined) ?? undefined;

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      if (!contract) {
        sendSse(res, 'pipeline_error', { message: 'Contract not found.' });
        res.end();
        return;
      }
      if (!query) {
        sendSse(res, 'pipeline_error', { message: 'Query text is required.' });
        res.end();
        return;
      }

      const startMs = performance.now();
      const { providers } = getConfiguredProviders();
      const requestedProvider = String(body.provider || '');
      const chosen =
        providers.find((p) => p.id === requestedProvider) ?? providers[0];

      if (!chosen) {
        sendSse(res, 'pipeline_error', {
          message:
            'No external LLM API key is configured in this preview environment (GEMINI_API_KEY or OPENROUTER_API_KEY).',
        });
        res.end();
        return;
      }

      // Stage 4: Retrieve
      sendSse(res, 'stage_status', { stage: 'retrieve', state: 'running', message: 'Running preview hybrid retrieval...' });
      const retrieval = runHybridRetrieval(contract, query, 'clause', topK);
      sendSse(res, 'retrieval_result', retrieval);
      sendSse(res, 'stage_status', {
        stage: 'retrieve',
        state: 'completed',
        message: `Top ${retrieval.hits.length} clause(s) retrieved.`,
        latency_ms: retrieval.latency_ms,
      });

      // Stage 5: Gate
      sendSse(res, 'stage_status', { stage: 'gate', state: 'running', message: 'Evaluating Confidence Gate...' });
      const gate = evaluateGate(retrieval, gateCfg);
      appendJsonl(GATE_LOG_PATH, {
        timestamp: new Date().toISOString(),
        job_id: `job-${crypto.randomUUID().slice(0, 8)}`,
        contract_id: contract.id,
        contract_title: contract.title,
        query,
        s1: gate.s1,
        s2: gate.s2,
        a: gate.agreement,
        k: gate.confidence_score,
        tau: gate.config_used.tau,
        delta: gate.config_used.delta,
        margin: gate.margin,
        passed: gate.passed,
        reason_code: gate.reason_code,
        reason: gate.reason,
        top_candidate_ids: gate.top_candidates.map((h) => h.id),
      });
      sendSse(res, 'gate_decision', gate);

      if (!gate.passed) {
        sendSse(res, 'stage_status', { stage: 'gate', state: 'refused', message: gate.reason });
        const refusedRecord = {
          id: `dbt-${crypto.randomUUID().slice(0, 10)}`,
          contract_id: contract.id,
          contract_title: contract.title,
          query,
          created_at: new Date().toISOString(),
          elapsed_ms: Math.round(performance.now() - startMs),
          status: 'refused',
          run_mode: 'external',
          provider: chosen.id,
          model: chosen.model,
          agent_models: chosen.agent_models,
          gate,
          retrieval,
          timeline: [],
          final_answer: null,
          verifier_checks: [],
          round_summaries: [],
        };
        saveDebate(contract.id, refusedRecord);
        sendSse(res, 'debate_saved', refusedRecord);
        sendSse(res, 'final_answer', {
          status: 'refused',
          agent_models: chosen.agent_models,
          total_latency_ms: refusedRecord.elapsed_ms,
        });
        res.end();
        return;
      }

      sendSse(res, 'stage_status', { stage: 'gate', state: 'completed', message: gate.reason });
      sendSse(res, 'stage_status', {
        stage: 'agents',
        state: 'running',
        message: `Running 3-agent debate via ${chosen.id}...`,
      });

      const clauseContext = retrieval.hits
        .map((h) => `[${h.id}] ${h.heading} (p.${h.page_range[0]})\n${h.text}`)
        .join('\n\n---\n\n');

      const timeline: Array<Record<string, unknown>> = [];
      const allChecks: Array<Record<string, unknown>> = [];
      const roundSummaries: Array<Record<string, unknown>> = [];
      const usageByAgent = {
        drafter: { model: chosen.agent_models.drafter, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: 0, turns: 0 },
        adversarial: { model: chosen.agent_models.adversarial, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: 0, turns: 0 },
        mediator: { model: chosen.agent_models.mediator, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: 0, turns: 0 },
      };

      const recordUsage = (seat: 'drafter' | 'adversarial' | 'mediator', u: LLMCallResult['usage']) => {
        usageByAgent[seat].prompt_tokens += u.prompt_tokens;
        usageByAgent[seat].completion_tokens += u.completion_tokens;
        usageByAgent[seat].total_tokens += u.total_tokens;
        usageByAgent[seat].cost_usd += u.cost_usd;
        usageByAgent[seat].turns += 1;
      };

      const emitRoundTurn = async (opts: {
        round: 1 | 2 | 3 | 4;
        role: 'drafter' | 'adversarial' | 'drafter_rebuttal' | 'mediator';
        seat: 'drafter' | 'adversarial' | 'mediator';
        systemPrompt: string;
        userPrompt: string;
        schema: Record<string, unknown>;
        extractItems: (parsed: Record<string, unknown>) => Array<{ id: string; clauseId: string; quote: string; raw: Record<string, unknown> }>;
      }) => {
        const roundStart = performance.now();
        let feedback = '';
        let verifiedItems: Array<Record<string, unknown>> = [];
        let lastChecks: Array<Record<string, unknown>> = [];
        let lastParsed: Record<string, unknown> = {};
        let retried = false;

        for (let attempt = 1; attempt <= 2; attempt++) {
          const turnId = `trn-${opts.round}-${opts.role}-${attempt}`;
          sendSse(res, 'agent_status', {
            role: opts.seat,
            sub_role: opts.role,
            round: opts.round,
            attempt,
            model: chosen.agent_models[opts.seat],
            status: 'thinking',
            message: attempt === 1 ? `Drafting Round ${opts.round}...` : 'Retrying after verifier feedback...',
          });

          const prompt = feedback ? `${opts.userPrompt}\n\nVERIFIER FEEDBACK (fix exact quotes):\n${feedback}` : opts.userPrompt;
          const result = await callExternalAgentLLM({
            provider: chosen.id,
            model: chosen.agent_models[opts.seat],
            seat: opts.seat,
            systemPrompt: opts.systemPrompt,
            userPrompt: prompt,
            schema: opts.schema,
          });
          recordUsage(opts.seat, result.usage);
          lastParsed = result.parsed;

          sendSse(res, 'agent_token', {
            turn_id: turnId,
            round: opts.round,
            role: opts.role,
            model: result.model,
            attempt,
            delta: result.rawText,
            done: true,
          });

          sendSse(res, 'agent_turn', {
            turn_id: turnId,
            round: opts.round,
            role: opts.role,
            agent: opts.role,
            attempt,
            output: result.parsed,
          });

          const items = opts.extractItems(result.parsed);
          const checks = items.map((it) =>
            verifyQuoteAgainstClauses(
              contract.clauses,
              opts.role,
              opts.round,
              attempt,
              it.id,
              it.clauseId,
              it.quote,
            ),
          );
          lastChecks = checks;
          allChecks.push(...checks);

          for (const ch of checks) {
            if (!ch.passed) {
              appendJsonl(VERIFIER_LOG_PATH, {
                timestamp: new Date().toISOString(),
                contract_id: contract.id,
                query,
                agent: opts.role,
                claim_id: ch.target_id,
                clause_id: ch.clause_id,
                quote: ch.quote,
                match_score: ch.match_score,
                reason: ch.reason,
                action: attempt === 1 ? 'retry' : 'refused',
              });
            }
          }

          const passedItems = items.filter((_it, idx) => checks[idx]?.passed).map((it, idx) => ({
            ...it.raw,
            verified: true,
            match_score: checks[idx]?.match_score ?? 1,
            fuzzy_pass: checks[idx]?.fuzzy_pass ?? false,
            char_span: checks[idx]?.matched_span,
            groundedness: checks[idx]?.groundedness,
          }));

          const allPassed = checks.length > 0 && checks.every((c) => c.passed);
          const retrying = attempt === 1 && checks.length > 0 && !allPassed;
          sendSse(res, 'verifier_result', {
            turn_id: turnId,
            round: opts.round,
            role: opts.role,
            attempt,
            checks,
            retrying,
          });

          const firstRaw = items[0]?.raw || {};
          const msgText = String(
            firstRaw.message || firstRaw.finding || firstRaw.reason || firstRaw.response || '',
          );
          timeline.push({
            turn_id: turnId,
            round: opts.round,
            role: opts.role,
            model: result.model,
            attempt,
            message: msgText,
            raw_text: result.rawText,
            status: retrying ? 'retrying' : checks.length === 0 || checks.some((c) => c.passed) ? 'passed' : 'rejected',
            withdrawn: retrying || (checks.length > 0 && checks.every((c) => !c.passed)),
            claims: Array.isArray(result.parsed.claims) ? result.parsed.claims : undefined,
            objections: Array.isArray(result.parsed.objections) ? result.parsed.objections : undefined,
            rebuttals: Array.isArray(result.parsed.rebuttals) ? result.parsed.rebuttals : undefined,
            verdicts: Array.isArray(result.parsed.verdicts) ? result.parsed.verdicts : undefined,
            checks,
            usage: result.usage,
            timestamp: new Date().toISOString(),
            latency_ms: result.latencyMs,
          });

          if (retrying) {
            retried = true;
            feedback = checks
              .filter((c) => !c.passed)
              .map((c) => `- ${c.target_id} (${c.clause_id}): ${c.reason}`)
              .join('\n');
            continue;
          }

          verifiedItems = passedItems;
          sendSse(res, 'agent_status', {
            role: opts.seat,
            sub_role: opts.role,
            round: opts.round,
            attempt,
            model: result.model,
            status: 'done',
            message: `Completed (${verifiedItems.length}/${checks.length} quotes verified).`,
          });
          break;
        }

        const verifiedCount = lastChecks.filter((c) => c.passed).length;
        const failedCount = lastChecks.length - verifiedCount;
        const summary = {
          round: opts.round,
          role: opts.role,
          title:
            opts.round === 1
              ? 'Drafter Claims'
              : opts.round === 2
                ? 'Adversarial Counsel Objections'
                : opts.round === 3
                  ? 'Drafter Rebuttal'
                  : 'Mediator Final Verdict',
          item_count: lastChecks.length,
          verified_count: verifiedCount,
          failed_count: failedCount,
          retried,
          status: failedCount > 0 && verifiedCount === 0 ? 'degraded' : 'complete',
          summary: `${verifiedCount}/${lastChecks.length} quote(s) verified.`,
          latency_ms: Math.round(performance.now() - roundStart),
        };
        roundSummaries.push(summary);
        sendSse(res, 'debate_round_summary', summary);
        return { verifiedItems, lastParsed };
      };

      // Round 1: Drafter
      const r1 = await emitRoundTurn({
        round: 1,
        role: 'drafter',
        seat: 'drafter',
        systemPrompt:
          'You are the Drafter in ClauseGuard, a strict legal contract reviewer. Respond ONLY with valid JSON. Every `quote` MUST be copied verbatim character-for-character from the provided clauses. Put `message` (concise plain-English summary) FIRST.',
        userPrompt: `Question: ${query}\n\nRetrieved Contract Clauses:\n${clauseContext}\n\nProduce 1-3 grounded claims answering the question strictly using verbatim quotes from the clauses above.`,
        schema: CLAIMS_SCHEMA,
        extractItems: (p) =>
          ((p.claims as Array<Record<string, unknown>>) || []).map((c, idx) => ({
            id: String(c.claim_id || `clm-${idx + 1}`),
            clauseId: String(c.clause_id || ''),
            quote: String(c.quote || ''),
            raw: c,
          })),
      });

      // Round 2: Adversarial Counsel
      const r2 = await emitRoundTurn({
        round: 2,
        role: 'adversarial',
        seat: 'adversarial',
        systemPrompt:
          'You are Adversarial Counsel in ClauseGuard. Challenge the Drafter claims strictly using verbatim quotes from the clauses (missing exceptions, carve-outs, overbroad phrasing, caps). Respond ONLY with valid JSON with `message` FIRST.',
        userPrompt: `Question: ${query}\n\nDrafter Verified Claims:\n${JSON.stringify(r1.verifiedItems)}\n\nContract Clauses:\n${clauseContext}\n\nRaise 0-2 sharp, evidence-backed objections using verbatim ` + '`counter_quote` text from the clauses.',
        schema: OBJECTIONS_SCHEMA,
        extractItems: (p) =>
          ((p.objections as Array<Record<string, unknown>>) || []).map((o, idx) => ({
            id: String(o.claim_id || `obj-${idx + 1}`),
            clauseId: String(o.clause_id || ''),
            quote: String(o.counter_quote || ''),
            raw: o,
          })),
      });

      // Round 3: Conditional Rebuttal
      let r3Verified: Array<Record<string, unknown>> = [];
      if (r2.verifiedItems.length > 0) {
        const r3 = await emitRoundTurn({
          round: 3,
          role: 'drafter_rebuttal',
          seat: 'drafter',
          systemPrompt:
            'You are the Drafter rebutting Adversarial Counsel objections. Respond with stance defend/concede/amend using verbatim `rebuttal_quote` from the clauses. Respond ONLY with valid JSON with `message` FIRST.',
          userPrompt: `Question: ${query}\n\nVerified Objections:\n${JSON.stringify(r2.verifiedItems)}\n\nContract Clauses:\n${clauseContext}`,
          schema: REBUTTALS_SCHEMA,
          extractItems: (p) =>
            ((p.rebuttals as Array<Record<string, unknown>>) || []).map((rb, idx) => ({
              id: String(rb.claim_id || `reb-${idx + 1}`),
              clauseId: String(rb.clause_id || ''),
              quote: String(rb.rebuttal_quote || ''),
              raw: rb,
            })),
        });
        r3Verified = r3.verifiedItems;
      } else {
        const skipped = {
          round: 3,
          role: 'drafter_rebuttal',
          title: 'Drafter Rebuttal',
          item_count: 0,
          verified_count: 0,
          failed_count: 0,
          retried: false,
          status: 'skipped',
          summary: 'Skipped — no verified objections raised.',
          latency_ms: 0,
        };
        roundSummaries.push(skipped);
        sendSse(res, 'debate_round_summary', skipped);
      }

      // Round 4: Mediator
      const r4 = await emitRoundTurn({
        round: 4,
        role: 'mediator',
        seat: 'mediator',
        systemPrompt:
          'You are the Mediator in ClauseGuard. Synthesize the final contract verdict ONLY from the verified claims, objections, and rebuttals. Every `quote` MUST be copied verbatim from the provided clauses. Respond ONLY with valid JSON with `message` FIRST.',
        userPrompt: `Question: ${query}\n\nVerified Drafter Claims:\n${JSON.stringify(r1.verifiedItems)}\n\nVerified Objections:\n${JSON.stringify(r2.verifiedItems)}\n\nVerified Rebuttals:\n${JSON.stringify(r3Verified)}\n\nContract Clauses:\n${clauseContext}`,
        schema: VERDICTS_SCHEMA,
        extractItems: (p) =>
          ((p.verdicts as Array<Record<string, unknown>>) || []).map((v, idx) => ({
            id: String(v.claim_id || `vrd-${idx + 1}`),
            clauseId: String(v.clause_id || ''),
            quote: String(v.quote || ''),
            raw: v,
          })),
      });

      sendSse(res, 'stage_status', { stage: 'agents', state: 'completed', message: 'Debate complete.' });
      sendSse(res, 'stage_status', {
        stage: 'verify',
        state: allChecks.every((c) => c.passed) ? 'completed' : 'completed',
        message: `${allChecks.filter((c) => c.passed).length}/${allChecks.length} quotes verified.`,
      });

      const verifiedVerdicts = r4.verifiedItems;
      const riskOrder: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };
      const topRisk = verifiedVerdicts.reduce<string>(
        (acc, v) => ((riskOrder[String(v.risk_level)] ?? 0) > (riskOrder[acc] ?? 0) ? String(v.risk_level) : acc),
        'low',
      );
      const finalAnswer =
        verifiedVerdicts.length === 0
          ? {
              plain_language_answer:
                'No verified claim survived quote verification against this contract. Rejected claims have been withdrawn.',
              verdict: 'refused',
              risk_level: 'low',
              supporting_quotes: [],
              dissent: [],
              verified_claim_count: 0,
              withdrawn_claim_count: allChecks.filter((c) => !c.passed).length,
            }
          : {
              plain_language_answer: verifiedVerdicts.map((v) => String(v.finding || v.message || '')).filter(Boolean).join(' '),
              verdict: verifiedVerdicts.some((v) => v.status === 'disputed') ? 'disputed' : 'grounded',
              risk_level: topRisk,
              supporting_quotes: verifiedVerdicts.map((v) => ({
                claim_id: String(v.claim_id),
                clause_id: String(v.clause_id),
                quote: String(v.quote),
                heading: contract.clauses.find((cl) => cl.clause_id === String(v.clause_id))?.heading,
                page_range: contract.clauses.find((cl) => cl.clause_id === String(v.clause_id))?.page_range,
                char_span: (v.char_span as [number, number] | undefined) ?? contract.clauses.find((cl) => cl.clause_id === String(v.clause_id))?.char_span,
                match_score: Number(v.match_score ?? 1),
                fuzzy_pass: Boolean(v.fuzzy_pass),
                groundedness: v.groundedness,
              })),
              dissent: verifiedVerdicts
                .map((v) => String(v.dissent_summary || '').trim())
                .filter((s) => s && !/^(none|n\/a|-)$/i.test(s)),
              verified_claim_count: verifiedVerdicts.length,
              withdrawn_claim_count: allChecks.filter((c) => !c.passed).length,
            };

      const usageSummary = {
        prompt_tokens: usageByAgent.drafter.prompt_tokens + usageByAgent.adversarial.prompt_tokens + usageByAgent.mediator.prompt_tokens,
        completion_tokens: usageByAgent.drafter.completion_tokens + usageByAgent.adversarial.completion_tokens + usageByAgent.mediator.completion_tokens,
        total_tokens: usageByAgent.drafter.total_tokens + usageByAgent.adversarial.total_tokens + usageByAgent.mediator.total_tokens,
        cost_usd: Number((usageByAgent.drafter.cost_usd + usageByAgent.adversarial.cost_usd + usageByAgent.mediator.cost_usd).toFixed(6)),
        by_agent: usageByAgent,
      };

      const totalLatencyMs = Math.round(performance.now() - startMs);
      const savedRecord = {
        id: `dbt-${crypto.randomUUID().slice(0, 10)}`,
        contract_id: contract.id,
        contract_title: contract.title,
        query,
        created_at: new Date().toISOString(),
        elapsed_ms: totalLatencyMs,
        status: 'complete',
        run_mode: 'external',
        provider: chosen.id,
        model: chosen.model,
        agent_models: chosen.agent_models,
        usage_summary: usageSummary,
        gate,
        retrieval,
        timeline,
        final_answer: finalAnswer,
        verifier_checks: allChecks,
        round_summaries: roundSummaries,
      };
      saveDebate(contract.id, savedRecord);
      sendSse(res, 'debate_saved', savedRecord);
      sendSse(res, 'final_answer', {
        status: 'complete',
        final_answer: finalAnswer,
        agent_models: chosen.agent_models,
        usage_summary: usageSummary,
        verdicts: verifiedVerdicts,
        drafter_claims: r1.verifiedItems,
        objections: r2.verifiedItems,
        verifier_checks: allChecks,
        timeline,
        total_latency_ms: totalLatencyMs,
      });
      res.end();
      return;
    }

    res.status(404).json({ detail: `Unknown preview API route: ${method} ${urlPath}` });
  } catch (err) {
    const msg = redactText((err as Error)?.message || 'Internal preview backend error.');
    if (res.headersSent) {
      sendSse(res, 'pipeline_error', { message: msg });
      res.end();
    } else {
      res.status(500).json({ detail: msg, error: msg });
    }
  }
}
