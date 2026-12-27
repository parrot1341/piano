import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  ArrowUpToLine,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Eye,
  Loader2,
  Plus,
  Scissors,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import {
  BookAnalyzeResponse,
  BookCommitResponse,
  BookPieceCandidate,
  Visibility,
} from '../core/types';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface BookSplitterModalProps {
  analysis: BookAnalyzeResponse | null;
  onClose: () => void;
  onCommitted: (res: BookCommitResponse) => Promise<void>;
}

const METHOD_LABELS: Record<BookAnalyzeResponse['detected_method'], string> = {
  pdf_outline: '已读取 PDF 书签目录',
  text_layout_heuristic: '已通过文本层版式识别',
  manual_fallback: '未检测到曲头，请手动拆分',
};

export const BookSplitterModal: React.FC<BookSplitterModalProps> = ({
  analysis,
  onClose,
  onCommitted,
}) => {
  const [pieces, setPieces] = useState<BookPieceCandidate[]>([]);
  const [bookTag, setBookTag] = useState('');
  const [defaultComposer, setDefaultComposer] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('public');
  const [addToLibrary, setAddToLibrary] = useState(true);
  const [previewPage, setPreviewPage] = useState(1);
  const [selectedPieceId, setSelectedPieceId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pageBytesCacheRef = useRef<Map<number, ArrayBuffer>>(new Map());

  useEffect(() => {
    if (!analysis) return;
    setPieces(analysis.pieces.map((p) => ({ ...p })));
    const stem = analysis.source_name.replace(/\.pdf$/i, '').trim();
    setBookTag(stem.slice(0, 80));
    setDefaultComposer('');
    setVisibility('public');
    setAddToLibrary(true);
    setError(null);
    setPreviewError(null);
    pageBytesCacheRef.current.clear();

    const firstIncluded = analysis.pieces.find((p) => p.include) ?? analysis.pieces[0];
    setSelectedPieceId(firstIncluded?.id ?? null);
    setPreviewPage(firstIncluded?.start_page ?? 1);
  }, [analysis?.session_id]);

  // Render preview page on demand with in-memory byte cache
  useEffect(() => {
    if (!analysis) return;
    const sessionId = analysis.session_id;
    let cancelled = false;
    let renderTask: { cancel: () => void } | null = null;
    let doc: pdfjsLib.PDFDocumentProxy | null = null;

    async function loadPreview() {
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        let bytes = pageBytesCacheRef.current.get(previewPage);
        if (!bytes) {
          bytes = await api.fetchBookSessionPagePdf(sessionId, previewPage);
          if (cancelled) return;
          // Keep cache bounded to 16 pages
          if (pageBytesCacheRef.current.size >= 16) {
            const firstKey = pageBytesCacheRef.current.keys().next().value;
            if (typeof firstKey === 'number') {
              pageBytesCacheRef.current.delete(firstKey);
            }
          }
          pageBytesCacheRef.current.set(previewPage, bytes);
        }

        // Clone buffer because pdf.js may transfer/detach it to worker
        const copy = bytes.slice(0);
        doc = await pdfjsLib.getDocument({ data: copy }).promise;
        if (cancelled) {
          await doc.destroy().catch(() => {});
          return;
        }
        const page = await doc.getPage(1);
        if (cancelled || !canvasRef.current) return;

        const base = page.getViewport({ scale: 1 });
        const targetW = 540;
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
  }, [analysis?.session_id, previewPage]);

  if (!analysis) return null;

  const totalPages = analysis.page_count;
  const selectedPieces = pieces.filter((p) => p.include);

  const handleCancel = () => {
    if (committing) return;
    api.cancelBookSession(analysis.session_id).catch(() => {});
    onClose();
  };

  const updatePiece = (id: string, patch: Partial<BookPieceCandidate>) => {
    setPieces((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  };

  const handleMergePrev = (idx: number) => {
    if (idx <= 0) return;
    setPieces((prev) => {
      const target = prev[idx];
      const upper = prev[idx - 1];
      if (!target || !upper) return prev;
      const next = prev.slice(0, idx - 1);
      next.push({
        ...upper,
        end_page: Math.max(upper.end_page, target.end_page),
        include: upper.include || target.include,
        is_front_matter: false,
      });
      next.push(...prev.slice(idx + 1));
      setSelectedPieceId(upper.id);
      return next;
    });
  };

  const handleSplitPiece = (idx: number) => {
    setPieces((prev) => {
      const cur = prev[idx];
      if (!cur || cur.end_page <= cur.start_page) return prev;

      const splitAt =
        previewPage > cur.start_page && previewPage <= cur.end_page
          ? previewPage
          : Math.floor((cur.start_page + cur.end_page) / 2) + 1;

      const newId = `p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const firstPart: BookPieceCandidate = {
        ...cur,
        end_page: splitAt - 1,
      };
      const secondPart: BookPieceCandidate = {
        id: newId,
        title: `第 ${splitAt} 页曲目`,
        composer: cur.composer,
        key_signature: '',
        start_page: splitAt,
        end_page: cur.end_page,
        include: true,
        is_front_matter: false,
        confidence: 0.5,
        reason: '手动拆分',
      };
      setSelectedPieceId(newId);
      setPreviewPage(splitAt);
      return [...prev.slice(0, idx), firstPart, secondPart, ...prev.slice(idx + 1)];
    });
  };

  const handleRemovePiece = (id: string) => {
    setPieces((prev) => prev.filter((p) => p.id !== id));
    if (selectedPieceId === id) {
      setSelectedPieceId(null);
    }
  };

  const handleAddManualPiece = () => {
    const newId = `p-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const safeStart = Math.max(1, Math.min(totalPages, previewPage));
    const safeEnd = Math.min(totalPages, safeStart + 1);
    const added: BookPieceCandidate = {
      id: newId,
      title: `第 ${safeStart} 页曲目`,
      composer: '',
      key_signature: '',
      start_page: safeStart,
      end_page: safeEnd,
      include: true,
      is_front_matter: false,
      confidence: 0.5,
      reason: '手动新增',
    };
    setPieces((prev) => [...prev, added]);
    setSelectedPieceId(newId);
  };

  const handleSetSelectedBound = (bound: 'start_page' | 'end_page') => {
    if (!selectedPieceId) return;
    setPieces((prev) =>
      prev.map((p) => {
        if (p.id !== selectedPieceId) return p;
        if (bound === 'start_page') {
          return {
            ...p,
            start_page: previewPage,
            end_page: Math.max(previewPage, p.end_page),
          };
        }
        return {
          ...p,
          end_page: previewPage,
          start_page: Math.min(previewPage, p.start_page),
        };
      })
    );
  };

  const handleCommit = async () => {
    setError(null);
    if (selectedPieces.length === 0) {
      setError('请至少勾选一首需要入库的曲目');
      return;
    }

    for (const p of selectedPieces) {
      if (!p.title.trim()) {
        setError(`第 ${p.start_page}-${p.end_page} 页曲目缺少曲名`);
        return;
      }
      if (p.start_page < 1 || p.end_page < p.start_page || p.end_page > totalPages) {
        setError(`《${p.title}》页码范围无效：${p.start_page}-${p.end_page}（共 ${totalPages} 页）`);
        return;
      }
    }

    setCommitting(true);
    try {
      const res = await api.commitBookSplit(analysis.session_id, {
        pieces: selectedPieces.map((p) => ({
          title: p.title.trim(),
          composer: p.composer.trim(),
          key_signature: p.key_signature.trim(),
          start_page: p.start_page,
          end_page: p.end_page,
        })),
        book_tag: bookTag.trim(),
        default_composer: defaultComposer.trim(),
        visibility,
        add_to_library: addToLibrary,
      });
      await onCommitted(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '批量拆分入库失败');
    } finally {
      setCommitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 sm:p-5">
      <div className="w-full max-w-6xl max-h-[92vh] rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-800 bg-slate-950/60">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-slate-100 truncate">
              <BookOpen className="w-5 h-5 text-amber-400 shrink-0" />
              <span className="truncate">曲集拆书核对：{analysis.source_name}</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5 flex flex-wrap items-center gap-2">
              <span>共 {totalPages} 页</span>
              <span className="px-1.5 py-0.5 rounded bg-slate-800 text-amber-300 border border-amber-500/30">
                {METHOD_LABELS[analysis.detected_method]}
              </span>
              <span>已识别 {pieces.length} 段，勾选入库 {selectedPieces.length} 首</span>
            </p>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            className="p-2 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-slate-100 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Global options strip */}
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 px-5 py-3 border-b border-slate-800 bg-slate-900/90 text-xs">
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">曲集标签（统一写入标签）</label>
            <input
              value={bookTag}
              onChange={(e) => setBookTag(e.target.value)}
              placeholder="例如：思思老师钢琴曲集1"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">默认作曲家/编配</label>
            <input
              value={defaultComposer}
              onChange={(e) => setDefaultComposer(e.target.value)}
              placeholder="可选，例如：思思老师改编"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            />
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">可见范围</label>
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as Visibility)}
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-100"
            >
              <option value="public">公共曲库</option>
              <option value="private">仅自己可见</option>
            </select>
          </div>
          <label className="flex items-end gap-2 pb-1.5 cursor-pointer text-slate-300">
            <input
              type="checkbox"
              checked={addToLibrary}
              onChange={(e) => setAddToLibrary(e.target.checked)}
              className="accent-amber-500 w-4 h-4"
            />
            <span>同时加入「我的曲库」</span>
          </label>
        </div>

        {/* Body: Left pieces list + Right single-page PDF preview */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
          {/* Candidate pieces list */}
          <div className="lg:col-span-7 flex flex-col min-h-0 border-b lg:border-b-0 lg:border-r border-slate-800">
            <div className="flex-1 overflow-y-auto p-3.5 space-y-2">
              {pieces.length === 0 ? (
                <p className="text-center text-xs text-slate-500 py-8">
                  暂无曲目，请点击下方「手动新增曲目」
                </p>
              ) : (
                pieces.map((p, idx) => {
                  const isSelected = selectedPieceId === p.id;
                  const count = Math.max(0, p.end_page - p.start_page + 1);
                  return (
                    <div
                      key={p.id}
                      onClick={() => setSelectedPieceId(p.id)}
                      className={`p-2.5 rounded-xl border transition-colors space-y-2 cursor-pointer ${
                        isSelected
                          ? 'bg-slate-800 border-amber-400/70'
                          : 'bg-slate-800/45 border-slate-700/60 hover:bg-slate-800/80'
                      } ${!p.include ? 'opacity-60' : ''}`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={p.include}
                          onChange={(e) => updatePiece(p.id, { include: e.target.checked })}
                          onClick={(e) => e.stopPropagation()}
                          className="accent-amber-500 w-4 h-4 shrink-0"
                        />
                        <input
                          value={p.title}
                          onChange={(e) => updatePiece(p.id, { title: e.target.value })}
                          onClick={(e) => e.stopPropagation()}
                          placeholder="曲名"
                          className="flex-1 min-w-0 px-2 py-1 text-sm rounded-lg bg-slate-900/70 border border-slate-700 text-slate-100"
                        />
                        <input
                          value={p.key_signature}
                          onChange={(e) => updatePiece(p.id, { key_signature: e.target.value })}
                          onClick={(e) => e.stopPropagation()}
                          placeholder="调性"
                          className="w-20 px-2 py-1 text-xs rounded-lg bg-slate-900/70 border border-slate-700 text-amber-300 shrink-0"
                        />
                        {p.is_front_matter && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-700 text-slate-300 shrink-0">
                            封面/目录?
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs pl-6">
                        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          <span className="text-slate-400">起</span>
                          <input
                            type="number"
                            min={1}
                            max={totalPages}
                            value={p.start_page}
                            onChange={(e) =>
                              updatePiece(p.id, {
                                start_page: Math.max(1, Math.min(totalPages, Number(e.target.value) || 1)),
                              })
                            }
                            className="w-16 px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-100 text-center"
                          />
                          <span className="text-slate-400">止</span>
                          <input
                            type="number"
                            min={1}
                            max={totalPages}
                            value={p.end_page}
                            onChange={(e) =>
                              updatePiece(p.id, {
                                end_page: Math.max(1, Math.min(totalPages, Number(e.target.value) || 1)),
                              })
                            }
                            className="w-16 px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-100 text-center"
                          />
                          <span className="px-1.5 py-0.5 rounded bg-slate-900 text-slate-300 text-[11px]">
                            {count} 页
                          </span>
                          {p.reason && (
                            <span className="hidden sm:inline text-[10px] text-slate-500">
                              {p.reason}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            title="预览起始页"
                            onClick={() => {
                              setSelectedPieceId(p.id);
                              setPreviewPage(p.start_page);
                            }}
                            className="p-1.5 rounded-lg bg-slate-900/70 text-slate-300 hover:text-amber-300 hover:bg-slate-700"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                          {idx > 0 && (
                            <button
                              type="button"
                              title="并入上一首"
                              onClick={() => handleMergePrev(idx)}
                              className="p-1.5 rounded-lg bg-slate-900/70 text-slate-300 hover:text-sky-300 hover:bg-slate-700"
                            >
                              <ArrowUpToLine className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {p.end_page > p.start_page && (
                            <button
                              type="button"
                              title="从预览页或中点拆分"
                              onClick={() => handleSplitPiece(idx)}
                              className="p-1.5 rounded-lg bg-slate-900/70 text-slate-300 hover:text-emerald-300 hover:bg-slate-700"
                            >
                              <Scissors className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            title="移除此段"
                            onClick={() => handleRemovePiece(p.id)}
                            className="p-1.5 rounded-lg bg-slate-900/70 text-slate-400 hover:text-rose-300 hover:bg-rose-500/20"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="px-4 py-2.5 border-t border-slate-800 bg-slate-950/40">
              <button
                type="button"
                onClick={handleAddManualPiece}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-slate-200 hover:bg-slate-700"
              >
                <Plus className="w-3.5 h-3.5 text-amber-400" />
                手动新增曲目
              </button>
            </div>
          </div>

          {/* Right single-page PDF preview */}
          <div className="lg:col-span-5 flex flex-col min-h-[260px] bg-slate-950/60">
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-slate-800 text-xs">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={previewPage <= 1}
                  onClick={() => setPreviewPage((p) => Math.max(1, p - 1))}
                  className="p-1 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-35"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="px-2 text-slate-200 whitespace-nowrap">
                  第 {previewPage} / {totalPages} 页
                </span>
                <button
                  type="button"
                  disabled={previewPage >= totalPages}
                  onClick={() => setPreviewPage((p) => Math.min(totalPages, p + 1))}
                  className="p-1 rounded bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-35"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
              {selectedPieceId && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleSetSelectedBound('start_page')}
                    className="px-2 py-1 rounded bg-slate-800 text-[11px] text-amber-300 hover:bg-slate-700"
                  >
                    设为选中曲起始页
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetSelectedBound('end_page')}
                    className="px-2 py-1 rounded bg-slate-800 text-[11px] text-emerald-300 hover:bg-slate-700"
                  >
                    设为选中曲结束页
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
                <p className="text-xs text-rose-400 mt-10">{previewError}</p>
              ) : (
                <canvas
                  ref={canvasRef}
                  className="max-w-full h-auto rounded shadow-lg bg-white"
                />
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
                提示：勾选需要导入的曲目后点击右侧按钮，后端将切分出独立单曲 PDF（不会删除 inbox 原书）。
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
              disabled={committing || selectedPieces.length === 0}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-semibold hover:bg-amber-400 disabled:opacity-45"
            >
              {committing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  正在批量切分入库...
                </>
              ) : (
                <>
                  <Scissors className="w-3.5 h-3.5" />
                  批量切分入库（{selectedPieces.length} 首）
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
