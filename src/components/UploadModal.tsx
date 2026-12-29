import { useRef, useState } from 'react';
import { FileText, Upload, X, AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { uploadContractStream } from '../api/client';
import type { ContractRecord, StageStatusEvent } from '../core/types';

interface UploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUploaded: (contract: ContractRecord) => void;
  onStageEvent?: (evt: StageStatusEvent) => void;
}

const SAMPLE_PASTE_PLACEHOLDER = `MASTER VENDOR AGREEMENT

ARTICLE I — TERM AND TERMINATION
Section 1.1 Term
This Agreement commences on April 1, 2026 and runs for twelve (12) months with automatic renewal unless written notice is provided 30 days in advance.

Section 1.2 Termination for Cause
Either party may terminate upon material breach not cured within 30 days of written notice.

ARTICLE II — LIABILITY AND GOVERNING LAW
Section 2.1 Liability Cap
Total liability shall not exceed fees paid in the preceding twelve (12) months.`;

export function UploadModal({ isOpen, onClose, onUploaded, onStageEvent }: UploadModalProps) {
  const [tab, setTab] = useState<'file' | 'paste'>('file');
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('Master Services Agreement');
  const [file, setFile] = useState<File | null>(null);
  const [rawText, setRawText] = useState('');
  const [dragActive, setDragActive] = useState(false);
  const [stage, setStage] = useState<'idle' | 'parsing' | 'segmenting' | 'indexing' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  if (!isOpen) return null;

  const reset = () => {
    setTitle('');
    setFile(null);
    setRawText('');
    setStage('idle');
    setError(null);
  };

  const handleClose = () => {
    if (stage === 'parsing' || stage === 'segmenting' || stage === 'indexing') return;
    reset();
    onClose();
  };

  const handleFilePick = (picked: File | null) => {
    if (!picked) return;
    setError(null);
    const ext = picked.name.toLowerCase();
    if (!ext.endsWith('.pdf') && !ext.endsWith('.docx') && !ext.endsWith('.txt') && !ext.endsWith('.md')) {
      setError('Unsupported file format. Please upload a PDF, DOCX, TXT, or MD file.');
      return;
    }
    setFile(picked);
    if (!title.trim()) {
      setTitle(picked.name.replace(/\.(pdf|docx|txt|md)$/i, '').replace(/[_-]+/g, ' '));
    }
  };

  const fileToBase64 = (f: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result ?? '');
        const commaIdx = res.indexOf(',');
        resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
      };
      reader.onerror = () => reject(new Error('Failed to read selected file.'));
      reader.readAsDataURL(f);
    });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const cleanTitle = title.trim();
    if (cleanTitle.length < 2) {
      setError('Please enter a contract title.');
      return;
    }

    if (tab === 'file' && !file) {
      setError('Please choose a PDF, DOCX, TXT, or MD file.');
      return;
    }
    if (tab === 'paste' && rawText.trim().length < 40) {
      setError('Please paste at least 40 characters of contract text.');
      return;
    }

    try {
      setStage('parsing');
      let payload: Parameters<typeof uploadContractStream>[0];
      if (tab === 'file' && file) {
        const fileBase64 = await fileToBase64(file);
        payload = {
          title: cleanTitle,
          category,
          fileName: file.name,
          fileBase64,
          mimeType: file.type,
        };
      } else {
        payload = {
          title: cleanTitle,
          category,
          fileName: `${cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.txt`,
          text: rawText,
        };
      }

      const contract = await uploadContractStream(payload, (evt) => {
        onStageEvent?.(evt);
        if (evt.stage === 'parse' && evt.state === 'running') setStage('parsing');
        if (evt.stage === 'segment' && evt.state === 'running') setStage('segmenting');
        if (evt.stage === 'index' && evt.state === 'running') setStage('indexing');
      });
      setStage('done');
      await new Promise((r) => setTimeout(r, 180));
      reset();
      onUploaded(contract);
      onClose();
    } catch (err) {
      setStage('idle');
      setError((err as Error).message);
    }
  };

  const isBusy = stage === 'parsing' || stage === 'segmenting' || stage === 'indexing';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
    >
      <div className="w-full max-w-xl rounded-2xl border border-slate-200 dark:border-[#2A3448] bg-white dark:bg-[#121826] text-slate-900 dark:text-[#F4F1EA] shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-[#2A3448]">
          <div>
            <h2 id="upload-modal-title" className="text-lg font-semibold font-display">
              Ingest Contract
            </h2>
            <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0] mt-0.5">
              Parse offsets · Build clause tree · Create isolated hybrid index
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close upload dialog"
            className="p-2 rounded-lg text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-5">
          {/* Segmented mode control */}
          <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#1A2233] border border-slate-200 dark:border-[#2A3448]">
            <button
              type="button"
              onClick={() => {
                setTab('file');
                setError(null);
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                tab === 'file'
                  ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                  : 'text-slate-600 dark:text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Upload File
            </button>
            <button
              type="button"
              onClick={() => {
                setTab('paste');
                setError(null);
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                tab === 'paste'
                  ? 'bg-white dark:bg-[#1A2233] text-slate-900 dark:text-[#F4F1EA] shadow-sm'
                  : 'text-slate-600 dark:text-[#A7AFC0] hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Paste Text
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-[#D5DAE5]">Contract Title</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g., Acme SaaS Agreement"
                disabled={isBusy}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-[#2A3448] bg-white dark:bg-[#0B0F1A] focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-[#D5DAE5]">Category</span>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                disabled={isBusy}
                className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-[#2A3448] bg-white dark:bg-[#0B0F1A] focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60"
              >
                <option>Master Services Agreement</option>
                <option>Non-Disclosure Agreement</option>
                <option>Software License & SLA</option>
                <option>Employment Agreement</option>
                <option>Data Processing Addendum</option>
                <option>Commercial Agreement</option>
              </select>
            </label>
          </div>

          {tab === 'file' ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={() => setDragActive(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragActive(false);
                handleFilePick(e.dataTransfer.files?.[0] ?? null);
              }}
              className={`rounded-xl border border-dashed p-7 text-center transition-colors ${
                dragActive
                  ? 'border-[#D4AF6A] bg-[#D4AF6A]/8'
                  : 'border-slate-300 dark:border-[#2A3448] bg-slate-50/70 dark:bg-[#0B0F1A]'
              }`}
            >
              <input
                ref={inputRef}
                type="file"
                accept=".pdf,.docx,.txt,.md"
                onChange={(e) => handleFilePick(e.target.files?.[0] ?? null)}
                className="sr-only"
                aria-label="Choose contract file"
              />
              {file ? (
                <div className="flex flex-col items-center gap-2">
                  <FileText className="w-8 h-8 text-[#D4AF6A]" />
                  <div className="text-sm font-medium">{file.name}</div>
                  <div className="text-xs font-mono text-[#A7AFC0] tabular-nums">
                    {(file.size / 1024).toFixed(1)} KB
                  </div>
                  <button
                    type="button"
                    onClick={() => inputRef.current?.click()}
                    className="mt-1 text-xs font-medium text-[#D4AF6A] hover:underline cursor-pointer"
                  >
                    Replace file
                  </button>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  <Upload className="w-8 h-8 text-[#A7AFC0]" />
                  <div className="text-sm font-medium text-slate-800 dark:text-[#F4F1EA]">
                    Drop a contract PDF, DOCX, TXT, or MD
                  </div>
                  <p className="text-xs text-[#A7AFC0] dark:text-[#A7AFC0]">
                    Text-based PDFs only · Scanned image PDFs are detected and rejected · Max 8 MB
                  </p>
                  <button
                    type="button"
                    onClick={() => inputRef.current?.click()}
                    className="mt-2 px-4 py-1.5 rounded-lg text-xs font-medium border border-slate-300 dark:border-[#2A3448] hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors cursor-pointer"
                  >
                    Browse files
                  </button>
                </div>
              )}
            </div>
          ) : (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-700 dark:text-[#D5DAE5]">Contract Text</span>
              <textarea
                rows={9}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                disabled={isBusy}
                placeholder={SAMPLE_PASTE_PLACEHOLDER}
                className="w-full px-3 py-2.5 text-xs font-mono leading-relaxed rounded-lg border border-slate-300 dark:border-[#2A3448] bg-slate-50 dark:bg-[#0B0F1A] focus:outline-none focus:ring-2 focus:ring-[#D4AF6A]/60 workspace-scroll"
              />
            </label>
          )}

          {isBusy && (
            <div className="rounded-lg border border-[#D4AF6A]/35 bg-[#D4AF6A]/8 p-3 flex items-center gap-3">
              <Loader2 className="w-4 h-4 text-[#D4AF6A] animate-spin shrink-0" />
              <div className="text-xs text-slate-700 dark:text-[#D5DAE5]">
                {stage === 'parsing' && 'Extracting text layer and page character offsets...'}
                {stage === 'segmenting' && 'Segmenting hierarchical clause tree and detecting cross-references...'}
                {stage === 'indexing' && 'Indexing isolated BM25, semantic vector, and 512-token baseline collections...'}
              </div>
            </div>
          )}

          {stage === 'done' && (
            <div className="rounded-lg border border-[#3FBF8F]/35 bg-[#3FBF8F]/12 p-3 flex items-center gap-2 text-xs text-[#3FBF8F]">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              Contract ingested and indexed. Opening workspace...
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-lg border border-[#E5636B]/40 bg-[#E5636B]/12 p-3 flex items-start gap-2.5 text-xs text-[#E5636B]"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-200 dark:border-[#2A3448]">
            <button
              type="button"
              onClick={handleClose}
              disabled={isBusy}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-300 dark:border-[#2A3448] hover:bg-slate-100 dark:hover:bg-[#1A2233] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isBusy}
              className="px-5 py-2 text-xs font-medium rounded-lg bg-[#D4AF6A] text-[#0B0F1A] font-semibold hover:bg-[#E0BE7D] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
            >
              {isBusy ? 'Processing...' : 'Parse & Index Contract'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
