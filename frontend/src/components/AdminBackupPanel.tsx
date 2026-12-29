import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Download,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import { BackupFileItem, BackupOverview } from '../core/types';

interface AdminBackupPanelProps {
  isOffline: boolean;
  onAfterRestore: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function backupTypeBadge(item: BackupFileItem): { label: string; className: string } {
  if (!item.valid) {
    return {
      label: '待校验/异常',
      className: 'bg-rose-500/20 text-rose-300 border-rose-500/35',
    };
  }
  switch (item.backup_type) {
    case 'full':
      return {
        label: '全量',
        className: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/35',
      };
    case 'data_only':
      return {
        label: '数据+识别',
        className: 'bg-sky-500/20 text-sky-300 border-sky-500/35',
      };
    case 'pre_restore':
      return {
        label: '恢复前快照',
        className: 'bg-amber-500/20 text-amber-300 border-amber-500/35',
      };
    default:
      return {
        label: '未知',
        className: 'bg-slate-700 text-slate-300 border-slate-600',
      };
  }
}

export const AdminBackupPanel: React.FC<AdminBackupPanelProps> = ({
  isOffline,
  onAfterRestore,
}) => {
  const [overview, setOverview] = useState<BackupOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const loadOverview = async () => {
    if (isOffline) return;
    setLoading(true);
    try {
      const data = await api.adminGetBackups();
      setOverview(data);
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '读取备份状态失败',
        isError: true,
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!isOffline) {
      void loadOverview();
    }
  }, [isOffline]);

  const handleCreate = async (includePdfs: boolean) => {
    const key = includePdfs ? 'full' : 'data';
    setBusyAction(key);
    setMsg(null);
    try {
      const created = await api.adminCreateBackup(includePdfs);
      setMsg({
        text: `备份已生成：${created.filename}（${formatBytes(created.size_bytes)}）`,
      });
      await loadOverview();
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '创建备份失败',
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownload = async (item: BackupFileItem) => {
    setBusyAction(`dl:${item.filename}`);
    setMsg(null);
    try {
      const saved = await api.adminDownloadBackup(item.filename);
      setMsg({ text: `已开始下载：${saved}` });
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '下载备份失败',
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestore = async (item: BackupFileItem) => {
    const ok = window.confirm(
      `确认从「${item.filename}」恢复吗？\n\n` +
        `恢复会覆盖当前数据库中的账号、曲库、收藏库、练琴记录以及对应文件` +
        (item.include_pdfs ? '（包含 PDF 与识别文件）。' : '（不包含 PDF，现有 PDF 会保留）。') +
        `\n系统会自动先生成一份恢复前快照 pre-restore-*.zip。`
    );
    if (!ok) return;
    setBusyAction(`restore:${item.filename}`);
    setMsg(null);
    try {
      const res = await api.adminRestoreBackup(item.filename);
      setMsg({ text: res.message });
      await loadOverview();
      await onAfterRestore();
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '恢复备份失败',
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (item: BackupFileItem) => {
    const ok = window.confirm(`确认删除服务器备份文件「${item.filename}」？此操作不可撤销。`);
    if (!ok) return;
    setBusyAction(`del:${item.filename}`);
    setMsg(null);
    try {
      await api.adminDeleteBackup(item.filename);
      setMsg({ text: `已删除备份：${item.filename}` });
      await loadOverview();
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '删除备份失败',
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUploadRestore = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setMsg({ text: '请选择 .zip 格式的完整备份包', isError: true });
      return;
    }
    const ok = window.confirm(
      `确认上传「${file.name}」（${formatBytes(file.size)}）并恢复吗？\n` +
        `系统会在覆盖前自动生成恢复前快照。`
    );
    if (!ok) return;
    setBusyAction('upload');
    setMsg(null);
    try {
      const res = await api.adminRestoreBackupUpload(file);
      setMsg({ text: res.message });
      await loadOverview();
      await onAfterRestore();
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '上传恢复失败',
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  };

  const live = overview?.live_stats;
  const alignTotalFiles = live
    ? live.musicxml_files + live.midi_and_other_align_files + live.align_packs + live.layouts
    : 0;
  const disabled = isOffline || busyAction !== null;

  return (
    <div className="space-y-2.5 p-2.5 rounded-xl bg-slate-800/50 border border-slate-700/70">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200 uppercase">
          <Archive className="w-3.5 h-3.5 text-emerald-300" />
          数据备份与恢复
        </h3>
        <button
          type="button"
          disabled={loading || busyAction !== null || isOffline}
          onClick={() => void loadOverview()}
          className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded bg-slate-700/80 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
        >
          {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
          刷新
        </button>
      </div>

      {live && (
        <div className="grid grid-cols-3 gap-1.5 text-[10px]">
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">PDF 乐谱</p>
            <p className="text-xs font-semibold text-slate-100 tabular-nums mt-0.5">
              {live.pdf_files} 份
            </p>
            <p className="text-[9px] text-slate-500 tabular-nums">{formatBytes(live.pdf_bytes)}</p>
          </div>
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">MusicXML / 对齐</p>
            <p className="text-xs font-semibold text-slate-100 tabular-nums mt-0.5">
              {alignTotalFiles} 个
            </p>
            <p className="text-[9px] text-slate-500 tabular-nums">
              XML {live.musicxml_files} · {formatBytes(live.align_bytes)}
            </p>
          </div>
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">注册账号</p>
            <p className="text-xs font-semibold text-slate-100 tabular-nums mt-0.5">
              {live.users} 个
            </p>
            <p className="text-[9px] text-slate-500 tabular-nums">含密码与权限</p>
          </div>
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">收藏库记录</p>
            <p className="text-xs font-semibold text-slate-100 tabular-nums mt-0.5">
              {live.user_library} 条
            </p>
          </div>
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">练琴记录</p>
            <p className="text-xs font-semibold text-slate-100 tabular-nums mt-0.5">
              {live.practice_sessions} 条
            </p>
          </div>
          <div className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60">
            <p className="text-slate-400">已有备份</p>
            <p className="text-xs font-semibold text-emerald-300 tabular-nums mt-0.5">
              {overview?.backups.length ?? 0} 份
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => void handleCreate(true)}
          className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-emerald-500 text-slate-950 font-medium text-xs hover:bg-emerald-400 disabled:opacity-50"
        >
          {busyAction === 'full' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <HardDrive className="w-3.5 h-3.5" />
          )}
          全量备份（含 PDF + MusicXML + 账号成就）
        </button>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => void handleCreate(false)}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 text-[11px] font-medium hover:bg-sky-500/30 disabled:opacity-50"
          >
            {busyAction === 'data' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Archive className="w-3 h-3" />
            )}
            数据+识别备份
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => uploadInputRef.current?.click()}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-medium hover:bg-slate-600 disabled:opacity-50"
          >
            {busyAction === 'upload' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Upload className="w-3 h-3" />
            )}
            上传 .zip 恢复
          </button>
        </div>
        <input
          ref={uploadInputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={handleUploadRestore}
        />
      </div>

      {msg && (
        <p
          className={`text-[11px] px-2.5 py-1.5 rounded-lg border break-all leading-relaxed ${
            msg.isError
              ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
              : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
          }`}
        >
          {msg.text}
        </p>
      )}

      <p className="text-[10px] text-slate-400 leading-relaxed bg-slate-900/50 rounded-lg px-2.5 py-1.5 border border-slate-700/50">
        备份文件持久化在飞牛宿主机{' '}
        <code className="text-amber-300 break-all">/vol1/1000/Docker/piano/data/backups/</code>
        。内含 SQLite 热备、可移植 JSON、各账号收藏/记录/成就快照及{' '}
        <code className="text-slate-300">MusicXML/align/layout</code>；超过 300 MB 的恢复包可直接拷入该目录后在此一键恢复。
      </p>

      {overview && overview.backups.length > 0 ? (
        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
          {overview.backups.map((item) => {
            const badge = backupTypeBadge(item);
            const dateText = item.created_at
              ? new Date(item.created_at).toLocaleString('zh-CN', {
                  month: '2-digit',
                  day: '2-digit',
                  hour: '2-digit',
                  minute: '2-digit',
                })
              : '';
            const c = item.counts || {};
            return (
              <div
                key={item.filename}
                className="p-2 rounded-lg bg-slate-900/65 border border-slate-700/60 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded border leading-none ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                      <span className="text-[11px] text-slate-200 font-medium break-all leading-tight">
                        {item.filename}
                      </span>
                    </div>
                    <p className="text-[10px] text-slate-400 tabular-nums mt-0.5">
                      {dateText} · {formatBytes(item.size_bytes)}
                      {typeof c.scores === 'number' && ` · 谱${c.scores}`}
                      {typeof c.pdf_files === 'number' && c.pdf_files > 0 && `/PDF${c.pdf_files}`}
                      {typeof c.align_files === 'number' && `/识别${c.align_files}`}
                      {typeof c.practice_sessions === 'number' && `/练琴${c.practice_sessions}`}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void handleDownload(item)}
                    className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-slate-700 text-slate-200 hover:bg-slate-600 disabled:opacity-40"
                  >
                    {busyAction === `dl:${item.filename}` ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Download className="w-2.5 h-2.5" />
                    )}
                    下载
                  </button>
                  <button
                    type="button"
                    disabled={disabled || !item.valid}
                    onClick={() => void handleRestore(item)}
                    className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-amber-500/20 border border-amber-500/40 text-amber-200 hover:bg-amber-500/30 disabled:opacity-40"
                  >
                    {busyAction === `restore:${item.filename}` ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <RotateCcw className="w-2.5 h-2.5" />
                    )}
                    恢复
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void handleDelete(item)}
                    className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded bg-rose-500/15 border border-rose-500/35 text-rose-300 hover:bg-rose-500/25 disabled:opacity-40 ml-auto"
                  >
                    {busyAction === `del:${item.filename}` ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Trash2 className="w-2.5 h-2.5" />
                    )}
                    删除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-[11px] text-slate-500 text-center py-2">
          {loading ? '正在扫描备份目录...' : '暂无备份文件，建议先执行一次全量备份'}
        </p>
      )}
    </div>
  );
};
