import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RotateCcw, Save, X } from 'lucide-react';
import { AlignmentPack, PageLayout } from '../core/types';

interface AlignCalibratorModalProps {
  open: boolean;
  onClose: () => void;
  pack: AlignmentPack | null;
  totalPages: number;
  currentMeasure: number;
  canEdit: boolean;
  isOffline?: boolean;
  layoutByPage: Record<number, PageLayout>;
  onSave: (pageStartMeasures: number[]) => Promise<void>;
  onSaveLayout?: (pages: PageLayout[]) => Promise<void>;
}

function buildEvenStarts(totalMeasures: number, totalPages: number): number[] {
  const pages = Math.max(1, totalPages);
  const measures = Math.max(1, totalMeasures);
  const out = [1];
  for (let p = 1; p < pages; p++) {
    const est = Math.max(1, Math.min(measures, 1 + Math.round((p * measures) / pages)));
    out.push(Math.max(out[p - 1], est));
  }
  return out;
}

export const AlignCalibratorModal: React.FC<AlignCalibratorModalProps> = ({
  open,
  onClose,
  pack,
  totalPages,
  currentMeasure,
  canEdit,
  isOffline = false,
  layoutByPage,
  onSave,
  onSaveLayout,
}) => {
  const [starts, setStarts] = useState<number[]>([]);
  const [expandedPage, setExpandedPage] = useState<number | null>(null);
  const [sysOverrides, setSysOverrides] = useState<Record<number, Array<number | null>>>({});
  const [clearSysOverrides, setClearSysOverrides] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !pack) return;
    const pages = Math.max(1, totalPages || pack.page_count);
    if (pack.page_anchors.length === pages) {
      setStarts(pack.page_anchors.map((a, idx) => (idx === 0 ? 1 : a.start_measure)));
    } else {
      setStarts(buildEvenStarts(pack.total_measures, pages));
    }

    const nextOverrides: Record<number, Array<number | null>> = {};
    for (let p = 1; p <= pages; p++) {
      const pl = layoutByPage[p];
      if (pl && pl.systems.length >= 2) {
        nextOverrides[p] = pl.systems.map((s) =>
          typeof s.start_measure === 'number' && s.start_measure >= 1 ? s.start_measure : null
        );
      }
    }
    setSysOverrides(nextOverrides);
    setClearSysOverrides(false);
    setExpandedPage(null);
    setError(null);
  }, [open, pack, totalPages, layoutByPage]);

  if (!open || !pack) return null;

  const totalMeasures = Math.max(1, pack.total_measures);
  const pages = Math.max(1, totalPages || pack.page_count);

  const adjustPageStart = (pageIdx: number, nextValue: number) => {
    if (pageIdx <= 0) return;
    const clamped = Math.max(1, Math.min(totalMeasures, nextValue));
    setStarts((prev) => {
      const next = [...prev];
      const lower = next[pageIdx - 1];
      const upper = pageIdx + 1 < next.length ? next[pageIdx + 1] : totalMeasures;
      next[pageIdx] = Math.max(lower, Math.min(upper, clamped));
      return next;
    });
  };

  const adjustSystemStart = (pageNum: number, sysIdx: number, nextValue: number) => {
    if (sysIdx <= 0) return;
    const pageStart = starts[pageNum - 1] ?? 1;
    const pageEnd = pageNum < starts.length ? starts[pageNum] : totalMeasures;
    const clamped = Math.max(pageStart, Math.min(pageEnd, nextValue));
    setClearSysOverrides(false);
    setSysOverrides((prev) => {
      const row = [...(prev[pageNum] || [])];
      if (row.length === 0) return prev;
      if (row[0] == null) row[0] = pageStart;
      // Fill any missing earlier entries evenly if user starts editing a single system
      const step = Math.max(1, Math.floor((pageEnd - pageStart + 1) / row.length));
      for (let i = 1; i < row.length; i++) {
        if (row[i] == null) {
          row[i] = Math.min(pageEnd, pageStart + i * step);
        }
      }
      const lower = row[sysIdx - 1] ?? pageStart;
      const upper = sysIdx + 1 < row.length ? (row[sysIdx + 1] ?? pageEnd) : pageEnd;
      row[sysIdx] = Math.max(lower, Math.min(upper, clamped));
      return { ...prev, [pageNum]: row };
    });
  };

  const handleResetEven = () => {
    setStarts(buildEvenStarts(totalMeasures, pages));
    setClearSysOverrides(true);
    setSysOverrides((prev) => {
      const cleared: Record<number, Array<number | null>> = {};
      for (const key of Object.keys(prev)) {
        const p = Number(key);
        cleared[p] = prev[p].map(() => null);
      }
      return cleared;
    });
    setError(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(starts);
      if (onSaveLayout) {
        const existingPages = Object.values(layoutByPage);
        if (existingPages.length > 0) {
          const updatedPages: PageLayout[] = existingPages.map((pl) => {
            const ov = sysOverrides[pl.page];
            if (!ov || pl.systems.length < 2) {
              return pl;
            }
            const hasAllSet = !clearSysOverrides && ov.every((v) => typeof v === 'number' && v >= 1);
            if (!hasAllSet) {
              return {
                ...pl,
                source: clearSysOverrides ? 'detected' : pl.source,
                systems: pl.systems.map((s) => ({
                  ...s,
                  start_measure: null,
                  end_measure: null,
                })),
              };
            }
            const pageEnd = pl.page < starts.length ? starts[pl.page] : totalMeasures;
            return {
              ...pl,
              source: 'manual',
              systems: pl.systems.map((s, idx) => {
                const sm = idx === 0 ? (starts[pl.page - 1] ?? 1) : (ov[idx] as number);
                const nextSm = idx + 1 < pl.systems.length ? (ov[idx + 1] as number) : pageEnd;
                return {
                  ...s,
                  start_measure: sm,
                  end_measure: Math.max(sm, nextSm),
                };
              }),
            };
          });
          await onSaveLayout(updatedPages);
        }
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存校准失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-[1px] p-4">
      <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">页码 - 小节锚点校准</h3>
            <p className="text-[11px] text-slate-400">
              共 {pages} 页 · {totalMeasures} 小节（当前识别：第 {currentMeasure} 小节）
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {starts.map((startM, idx) => {
            const pageNum = idx + 1;
            const pageLayout = layoutByPage[pageNum];
            const sysCount = pageLayout?.systems.length ?? 0;
            const isExpanded = expandedPage === pageNum;
            const ov = sysOverrides[pageNum] ?? [];

            return (
              <div
                key={idx}
                className="rounded-xl bg-slate-800/70 border border-slate-700/60 overflow-hidden"
              >
                <div className="flex items-center justify-between gap-2 p-2.5">
                  <div className="text-xs flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium text-slate-100">第 {pageNum} 页</span>
                    <span className="text-amber-300">第 {startM} 小节起</span>
                    {sysCount >= 2 && (
                      <button
                        type="button"
                        onClick={() => setExpandedPage(isExpanded ? null : pageNum)}
                        className="ml-1 inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded bg-slate-700/80 text-slate-300 hover:bg-slate-600"
                      >
                        {isExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                        行级微调 ({sysCount}行)
                      </button>
                    )}
                  </div>

                  {idx === 0 ? (
                    <span className="text-[11px] text-slate-500">固定起始</span>
                  ) : (
                    <div className="flex items-center gap-1">
                      {[-5, -1, 1, 5].map((delta) => (
                        <button
                          key={delta}
                          type="button"
                          disabled={!canEdit}
                          onClick={() => adjustPageStart(idx, startM + delta)}
                          className="px-2 py-1 text-[11px] rounded-lg bg-slate-700 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
                        >
                          {delta > 0 ? `+${delta}` : delta}
                        </button>
                      ))}
                      <button
                        type="button"
                        disabled={!canEdit}
                        onClick={() => adjustPageStart(idx, currentMeasure)}
                        className="ml-1 px-2 py-1 text-[11px] rounded-lg bg-amber-500/20 text-amber-300 hover:bg-amber-500/30 disabled:opacity-40"
                        title="将此页起始小节设为当前跟弹小节"
                      >
                        设为当前
                      </button>
                    </div>
                  )}
                </div>

                {isExpanded && sysCount >= 2 && (
                  <div className="px-3 pb-2.5 pt-1 border-t border-slate-700/50 space-y-1.5 bg-slate-900/40">
                    {pageLayout.systems.map((_sys, sIdx) => {
                      const val = sIdx === 0 ? startM : ov[sIdx];
                      return (
                        <div key={sIdx} className="flex items-center justify-between text-[11px]">
                          <span className="text-slate-300">
                            第 {sIdx + 1} 行：
                            <span className="ml-1 text-emerald-300">
                              {val != null ? `第 ${val} 小节` : '自动按宽分配'}
                            </span>
                          </span>
                          {sIdx === 0 ? (
                            <span className="text-slate-500">跟随页首</span>
                          ) : (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={!canEdit}
                                onClick={() => adjustSystemStart(pageNum, sIdx, (val ?? startM) - 1)}
                                className="px-1.5 py-0.5 rounded bg-slate-700 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
                              >
                                -1
                              </button>
                              <button
                                type="button"
                                disabled={!canEdit}
                                onClick={() => adjustSystemStart(pageNum, sIdx, (val ?? startM) + 1)}
                                className="px-1.5 py-0.5 rounded bg-slate-700 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
                              >
                                +1
                              </button>
                              <button
                                type="button"
                                disabled={!canEdit}
                                onClick={() => adjustSystemStart(pageNum, sIdx, currentMeasure)}
                                className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 disabled:opacity-40"
                              >
                                设为当前
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}

          {isOffline && (
            <p className="text-[11px] text-amber-300 pt-1">
              当前离线，无法保存校准修改。
            </p>
          )}
          {!canEdit && (
            <p className="text-[11px] text-slate-400 pt-1">
              当前账号无编辑权限，仅可查看锚点；如需修改请使用上传者或管理员账号登录。
            </p>
          )}
          {error && <p className="text-xs text-rose-400">{error}</p>}
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-slate-800 bg-slate-950/50">
          <button
            type="button"
            disabled={!canEdit || saving || isOffline}
            onClick={handleResetEven}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 text-slate-200 text-xs hover:bg-slate-700 disabled:opacity-40"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            重置均分
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg text-xs text-slate-400 hover:text-slate-200"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!canEdit || saving || isOffline}
              onClick={handleSave}
              className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-medium hover:bg-amber-400 disabled:opacity-40"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? '保存中...' : '保存校准'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
