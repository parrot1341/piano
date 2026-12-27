import React, { useEffect, useState } from 'react';
import { RotateCcw, Save, X } from 'lucide-react';
import { AlignmentPack } from '../core/types';

interface AlignCalibratorModalProps {
  open: boolean;
  onClose: () => void;
  pack: AlignmentPack | null;
  totalPages: number;
  currentMeasure: number;
  canEdit: boolean;
  onSave: (pageStartMeasures: number[]) => Promise<void>;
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
  onSave,
}) => {
  const [starts, setStarts] = useState<number[]>([]);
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
    setError(null);
  }, [open, pack, totalPages]);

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

  const handleResetEven = () => {
    setStarts(buildEvenStarts(totalMeasures, pages));
    setError(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(starts);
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
          {starts.map((startM, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/60"
            >
              <div className="text-xs">
                <span className="font-medium text-slate-100">第 {idx + 1} 页</span>
                <span className="ml-2 text-amber-300">第 {startM} 小节起</span>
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
          ))}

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
            disabled={!canEdit || saving}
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
              disabled={!canEdit || saving}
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
