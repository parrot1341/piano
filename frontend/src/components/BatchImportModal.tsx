import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Eye,
  Layers,
  Loader2,
  Music,
  Sparkles,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import {
  BatchAnalyzeResponse,
  BatchCandidateItem,
  BatchCommitResponse,
  Visibility,
} from '../core/types';
import { formatBytesHuman } from '../core/offlineLogic';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface BatchImportModalProps {
  analysis: BatchAnalyzeResponse | null;
  onClose: () => void;
  onCommitted: (res: BatchCommitResponse) => Promise<void>;
}

interface EditableBatchItem extends BatchCandidateItem {
  tagsText: string;
}

const SOURCE_LABELS: Record<BatchAnalyzeResponse['source_type'], string> = {
  files: '多文件批量上传',
  zip: 'ZIP 压缩包上传',
  directory: '服务端目录扫描',
  directory_zip: '服务端 ZIP 解压',
};

const TITLE_SOURCE_BADGE: Record<BatchCandidateItem['title_source'], { label: string; cls: string }> = {
  filename: { label: '文件名', cls: 'bg-slate-800 text-slate-300 border-slate-700' },
  pdf_text: { label: 'PDF首页识别', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  pdf_meta: { label: 'PDF元数据', cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
};

export const BatchImportModal: React.FC<BatchImportModalProps> = ({
  analysis,
  onClose,
  onCommitted,
}) => {
  const [items, setItems] = useState<EditableBatchItem[]>([]);
  const [batchTag, setBatchTag] = useState('');
  const [defaultComposer, setDefaultComposer] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [addToLibrary, setAddToLibrary] = useState(true);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [previewPage, setPreviewPage] = useState(1);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageBytesCacheRef = useRef<Map<string, ArrayBuffer>>(new Map());

  useEffect(() => {
    if (!analysis) return;
    setItems(
      analysis.items.map((it) => ({
        ...it,
        tagsText: it.tags.join(', '),
      }))
    );
    setBatchTag(analysis.suggested_batch_tag || '');
    setDefaultComposer('');
    setVisibility('public');
    setAddToLibrary(true);
    setShowSkipped(false);
    setError(null);
    setPreviewError(null);
    pageBytesCacheRef.current.clear();

    const first = analysis.items.find((it) => it.include) ?? analysis.items[0];
    setSelectedItemId(first?.item_id ?? null);
    setPreviewPage(1);
  }, [analysis?.session_id]);

  const selectedItem = items.find((it) => it.item_id === selectedItemId) ?? null;

  // Render preview page on demand with bounded 16-page in-memory cache
  useEffect(() => {
    if (!analysis || !selectedItemId) return;
    const sessionId = analysis.session_id;
    const cacheKey = `${selectedItemId}:${previewPage}`;
    let cancelled = false;
    let renderTask: { cancel: () => void } | null = null;
    let doc: pdfjsLib.PDFDocumentProxy | null = null;

    async function loadPreview() {
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        let bytes = pageBytesCacheRef.current.get(cacheKey);
        if (!bytes) {
          bytes = await api.fetchBatchItemPagePdf(sessionId, selectedItemId as string, previewPage);
          if (cancelled) return;
          if (pageBytesCacheRef.current.size >= 16) {
            const oldestKey = pageBytesCacheRef.current.keys().next().value;
            if (typeof oldestKey === 'string') {
              pageBytesCacheRef.current.delete(oldestKey);
            }
          }
          pageBytesCacheRef.current.set(cacheKey, bytes);
        }

        // Clone buffer before transferring to PDF.js worker
        const copy = bytes.slice(0);
        doc = await pdfjsLib.getDocument({ data: copy }).promise;
        if (cancelled) {
          await doc.destroy().catch(() => {});
          return;
        }
        const page = await doc.getPage(1);
        if (cancelled || !canvasRef.current) return;

        const base = page.getViewport({ scale: 1 });
        const targetW = 520;
        const scale = targetW / Math.max(1, base.width);
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        renderTask = page.render({ canvasContext: ctx, viewport });
        await (renderTask as unknown as { promise: Promise<void> }).promise;
      } catch (err) {
        if (!cancelled) {
          setPreviewError(err instanceof Error ? err.message : '预览加载失败');
        }
      } finally {
        if (doc) {
          doc.destroy().catch(() => {});
        }
        if (!cancelled) {
          setPreviewLoading(false);
        }
      }
    }

    void loadPreview();
    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // ignore
        }
      }
    };
  }, [analysis?.session_id, selectedItemId, previewPage]);

  if (!analysis) return null;

  const selectedItems = items.filter((it) => it.include);
  const canUsePdfTitlesCount = items.filter(
    (it) => it.detected_pdf_title && it.detected_pdf_title !== it.title
  ).length;

  const updateItem = (itemId: string, patch: Partial<EditableBatchItem>) => {
    setItems((prev) => prev.map((it) => (it.item_id === itemId ? { ...it, ...patch } : it)));
  };

  const handleSelectPreview = (itemId: string) => {
    setSelectedItemId(itemId);
    setPreviewPage(1);
  };

  const handleBulkSelect = (mode: 'all' | 'non_dup' | 'none') => {
    setItems((prev) =>
      prev.map((it) => ({
        ...it,
        include: mode === 'all' ? true : mode === 'none' ? false : !it.duplicate_score_id,
      }))
    );
  };

  const handleUseAllPdfTitles = () => {
    setItems((prev) =>
      prev.map((it) =>
        it.detected_pdf_title
          ? { ...it, title: it.detected_pdf_title, title_source: 'pdf_text' }
          : it
      )
    );
  };

  const handleCancel = () => {
    if (committing) return;
    api.cancelBatchSession(analysis.session_id).catch(() => {});
    onClose();
  };

  const handleCommit = async () => {
    if (selectedItems.length === 0) {
      setError('请至少勾选一首乐谱');
      return;
    }
    for (let i = 0; i < selectedItems.length; i++) {
      if (!selectedItems[i].title.trim()) {
        setError(`第 ${i + 1} 首勾选项的曲名不能为空`);
        return;
      }
    }

    setCommitting(true);
    setError(null);
    try {
      const payload = {
        items: selectedItems.map((it) => ({
          item_id: it.item_id,
          title: it.title.trim(),
          composer: it.composer.trim(),
          key_signature: it.key_signature.trim(),
          difficulty: it.difficulty.trim(),
          tags: it.tagsText,
        })),
        batch_tag: batchTag.trim(),
        default_composer: defaultComposer.trim(),
        visibility,
        add_to_library: addToLibrary,
      };
      const res = await api.commitBatchImport(analysis.session_id, payload);
      await onCommitted(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量入库失败');
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 sm:p-5">
      <div className="w-full max-w-6xl h-[92dvh] max-h-[920px] flex flex-col rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-slate-800 bg-slate-950/70">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Layers className="w-4 h-4 text-amber-400 shrink-0" />
              <h2 className="text-sm sm:text-base font-semibold text-slate-100 truncate">
                批量导入与识别确认 — {analysis.source_label}
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[11px] bg-slate-800 border border-slate-700 text-slate-300">
                {SOURCE_LABELS[analysis.source_type]}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400 mt-1">
              <span>共识别 {analysis.total_pdf_count} 首 PDF</span>
              <span className="text-emerald-300">自动配对对齐轨 {analysis.paired_align_count} 首</span>
              {analysis.duplicate_count > 0 && (
                <span className="text-amber-300">库中疑似重复 {analysis.duplicate_count} 首</span>
              )}
              {analysis.skipped_files.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowSkipped((v) => !v)}
                  className="inline-flex items-center gap-1 text-rose-300 hover:text-rose-200 underline underline-offset-2"
                >
                  <AlertTriangle className="w-3 h-3" />
                  已跳过 {analysis.skipped_files.length} 项（{showSkipped ? '收起' : '查看'}）
                </button>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={committing}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 disabled:opacity-40"
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Collapsible skipped list */}
        {showSkipped && analysis.skipped_files.length > 0 && (
          <div className="max-h-28 overflow-y-auto px-5 py-2 bg-rose-950/30 border-b border-rose-500/20 text-[11px] text-rose-200 space-y-0.5">
            {analysis.skipped_files.map((msg, i) => (
              <p key={`${i}-${msg}`} className="truncate">
                • {msg}
              </p>
            ))}
          </div>
        )}

        {/* Global metadata & bulk actions */}
        <div className="px-5 py-2.5 border-b border-slate-800 bg-slate-900/90 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input
              value={batchTag}
              onChange={(e) => setBatchTag(e.target.value)}
              placeholder="统一标签（可选，如 考级曲集）"
              className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            />
            <input
              value={defaultComposer}
              onChange={(e) => setDefaultComposer(e.target.value)}
              placeholder="默认作曲家（单曲留空时填充）"
              className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            />
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="px-2.5 py-1.5 text-xs rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            >
              <option value="public">公共曲库</option>
              <option value="private">仅自己可见</option>
            </select>
            <label className="flex items-center gap-2 text-xs text-slate-300 px-1">
              <input
                type="checkbox"
                checked={addToLibrary}
                onChange={(e) => setAddToLibrary(e.target.checked)}
                className="accent-amber-500"
              />
              同时加入我的曲库
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <button
              type="button"
              onClick={() => handleBulkSelect('all')}
              className="px-2 py-1 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700"
            >
              全选
            </button>
            <button
              type="button"
              onClick={() => handleBulkSelect('non_dup')}
              className="px-2 py-1 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700"
            >
              仅选未入库
            </button>
            <button
              type="button"
              onClick={() => handleBulkSelect('none')}
              className="px-2 py-1 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700"
            >
              清空
            </button>
            {canUsePdfTitlesCount > 0 && (
              <button
                type="button"
                onClick={handleUseAllPdfTitles}
                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-sky-500/15 border border-sky-500/30 text-sky-200 hover:bg-sky-500/25"
              >
                <Sparkles className="w-3 h-3" />
                全部采用首页识别曲名（{canUsePdfTitlesCount}）
              </button>
            )}
            <span className="ml-auto text-slate-400">
              已选 <span className="text-amber-300 font-semibold">{selectedItems.length}</span> / {items.length} 首
            </span>
          </div>
        </div>

        {/* Body: Left editable list + Right on-demand PDF preview */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
          <div className="flex-1 lg:w-[58%] min-h-0 overflow-y-auto p-3 sm:p-4 space-y-2.5 border-b lg:border-b-0 lg:border-r border-slate-800">
            {items.map((item) => {
              const isSelected = selectedItemId === item.item_id;
              const badge = TITLE_SOURCE_BADGE[item.title_source];
              return (
                <div
                  key={item.item_id}
                  className={`p-3 rounded-xl border transition-colors space-y-2 ${
                    isSelected
                      ? 'bg-slate-800/80 border-amber-500/60'
                      : item.include
                        ? 'bg-slate-800/45 border-slate-700/70'
                        : 'bg-slate-900/50 border-slate-800 opacity-65'
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={item.include}
                      onChange={(e) => updateItem(item.item_id, { include: e.target.checked })}
                      className="mt-1.5 accent-amber-500 shrink-0"
                    />
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          value={item.title}
                          onChange={(e) => updateItem(item.item_id, { title: e.target.value })}
                          placeholder="曲名"
                          className="flex-1 min-w-[160px] px-2.5 py-1 text-xs font-medium rounded-lg bg-slate-950/80 border border-slate-700 text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => handleSelectPreview(item.item_id)}
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] border shrink-0 ${
                            isSelected
                              ? 'bg-amber-500 text-slate-950 border-amber-400 font-medium'
                              : 'bg-slate-900 text-slate-300 border-slate-700 hover:bg-slate-700'
                          }`}
                        >
                          <Eye className="w-3 h-3" />
                          预览
                        </button>
                      </div>

                      {item.detected_pdf_title && item.detected_pdf_title !== item.title && (
                        <button
                          type="button"
                          onClick={() =>
                            updateItem(item.item_id, {
                              title: item.detected_pdf_title,
                              title_source: 'pdf_text',
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-500/10 border border-sky-500/25 text-[11px] text-sky-300 hover:bg-sky-500/20"
                        >
                          <Sparkles className="w-3 h-3" />
                          用首页识别名：{item.detected_pdf_title}
                        </button>
                      )}

                      <div className="grid grid-cols-3 gap-1.5">
                        <input
                          value={item.key_signature}
                          onChange={(e) => updateItem(item.item_id, { key_signature: e.target.value })}
                          placeholder="调号（如 d小调）"
                          className="px-2 py-1 text-[11px] rounded-lg bg-slate-950/60 border border-slate-700/80 text-slate-200"
                        />
                        <input
                          value={item.composer}
                          onChange={(e) => updateItem(item.item_id, { composer: e.target.value })}
                          placeholder="作曲家"
                          className="px-2 py-1 text-[11px] rounded-lg bg-slate-950/60 border border-slate-700/80 text-slate-200"
                        />
                        <input
                          value={item.tagsText}
                          onChange={(e) => updateItem(item.item_id, { tagsText: e.target.value })}
                          placeholder="标签（逗号分隔）"
                          className="px-2 py-1 text-[11px] rounded-lg bg-slate-950/60 border border-slate-700/80 text-slate-200"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                        <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300">
                          {item.page_count} 页 · {formatBytesHuman(item.pdf_size_bytes)}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded border ${badge.cls}`}>
                          {badge.label}
                        </span>
                        {item.paired_align_name && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                            <Music className="w-2.5 h-2.5" />
                            对齐轨：{item.paired_align_name}
                          </span>
                        )}
                        {item.duplicate_score_id && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">
                            库中已有：{item.duplicate_reason}
                          </span>
                        )}
                      </div>

                      <p className="text-[10px] text-slate-500 truncate" title={`${item.rel_path} · ${item.recognition_note}`}>
                        {item.rel_path} · {item.recognition_note}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Right PDF preview pane */}
          <div className="h-[38%] lg:h-auto lg:w-[42%] flex flex-col min-h-0 bg-slate-950/60">
            <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-800">
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-200 truncate">
                  {selectedItem ? selectedItem.title : '点击左侧「预览」查看乐谱'}
                </p>
                {selectedItem && (
                  <p className="text-[10px] text-slate-500 truncate">{selectedItem.rel_path}</p>
                )}
              </div>
              {selectedItem && selectedItem.page_count > 1 && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={previewPage <= 1}
                    onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                    className="p-1 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-35"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span className="text-[11px] text-slate-300 min-w-[44px] text-center">
                    {previewPage} / {selectedItem.page_count}
                  </span>
                  <button
                    type="button"
                    disabled={previewPage >= selectedItem.page_count}
                    onClick={() => setPreviewPage((p) => Math.min(selectedItem.page_count, p + 1))}
                    className="p-1 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-35"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>

            <div className="relative flex-1 min-h-0 overflow-auto flex items-start justify-center p-3">
              {previewLoading && (
                <div className="absolute inset-0 flex items-center justify-center bg-slate-950/60 text-xs text-slate-300 gap-2 z-10">
                  <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
                  正在加载第 {previewPage} 页预览...
                </div>
              )}
              {previewError ? (
                <p className="text-xs text-rose-400 mt-8">{previewError}</p>
              ) : selectedItem ? (
                <canvas
                  ref={canvasRef}
                  className="max-w-full h-auto rounded shadow-lg bg-white"
                />
              ) : (
                <p className="text-xs text-slate-500 mt-10">选择左侧任意曲目即可预览首页与内页</p>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-slate-800 bg-slate-950/70">
          <div className="min-w-0 text-xs">
            {error ? (
              <span className="text-rose-400">{error}</span>
            ) : (
              <span className="text-slate-400">
                提示：提交后将逐首入库并自动编译同名对齐轨（不会删除服务端 batch_import 目录原文件）。
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCancel}
              disabled={committing}
              className="px-3.5 py-2 rounded-xl text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void handleCommit()}
              disabled={committing || selectedItems.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-45"
            >
              {committing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  正在批量入库...
                </>
              ) : (
                <>
                  <Layers className="w-3.5 h-3.5" />
                  确认批量入库（{selectedItems.length} 首）
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
