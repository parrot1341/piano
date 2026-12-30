import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Database,
  Download,
  FileCode2,
  HardDrive,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import {
  BackupFileItem,
  BackupOverview,
  BackupTask,
  BackupType,
  TransferProgress,
} from '../core/types';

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
    case 'user_data':
      return {
        label: '用户数据',
        className: 'bg-violet-500/20 text-violet-300 border-violet-500/35',
      };
    case 'score_omr':
      return {
        label: '乐谱识别',
        className: 'bg-sky-500/20 text-sky-300 border-sky-500/35',
      };
    case 'data_only':
      return {
        label: '数据+识别(旧)',
        className: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/35',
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
  const [activeTask, setActiveTask] = useState<BackupTask | null>(null);
  const [transfer, setTransfer] = useState<{
    kind: 'upload' | 'download';
    label: string;
    progress: TransferProgress;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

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

  const trackTask = (initial: BackupTask) => {
    stopPolling();
    setActiveTask(initial);
    setBusyAction(`${initial.kind}:${initial.backup_type}`);
    const poll = async () => {
      try {
        const latest = await api.adminGetBackupTask(initial.task_id);
        setActiveTask(latest);
        if (latest.status === 'done') {
          stopPolling();
          setBusyAction(null);
          setMsg({ text: latest.message || '任务已完成' });
          await loadOverview();
          if (latest.kind === 'restore') {
            await onAfterRestore();
          }
          window.setTimeout(() => {
            setActiveTask((prev) => (prev?.task_id === latest.task_id ? null : prev));
          }, 2500);
        } else if (latest.status === 'failed') {
          stopPolling();
          setBusyAction(null);
          setMsg({ text: latest.error || latest.message || '任务失败', isError: true });
        }
      } catch (err) {
        stopPolling();
        setBusyAction(null);
        setMsg({
          text: err instanceof Error ? err.message : '轮询任务进度失败',
          isError: true,
        });
      }
    };
    pollTimerRef.current = window.setInterval(() => {
      void poll();
    }, 500);
  };

  useEffect(() => {
    if (!isOffline) {
      void loadOverview();
      api
        .adminGetActiveBackupTask()
        .then((task) => {
          if (task && task.status === 'running') {
            trackTask(task);
          }
        })
        .catch(() => {});
    }
    return () => stopPolling();
  }, [isOffline]);

  const handleCreate = async (backupType: BackupType) => {
    setBusyAction(`backup:${backupType}`);
    setMsg(null);
    try {
      const task = await api.adminCreateBackup(backupType);
      trackTask(task);
    } catch (err) {
      setBusyAction(null);
      setMsg({
        text: err instanceof Error ? err.message : '创建备份任务失败',
        isError: true,
      });
    }
  };

  const handleDownload = async (item: BackupFileItem) => {
    setBusyAction(`dl:${item.filename}`);
    setMsg(null);
    setTransfer({
      kind: 'download',
      label: `正在下载 ${item.filename}`,
      progress: { loaded: 0, total: item.size_bytes, percent: item.size_bytes > 0 ? 0 : null },
    });
    try {
      const saved = await api.adminDownloadBackup(item.filename, (progress) => {
        setTransfer({
          kind: 'download',
          label: `正在下载 ${item.filename}`,
          progress,
        });
      });
      setMsg({ text: `已下载备份包：${saved}` });
    } catch (err) {
      setMsg({
        text: err instanceof Error ? err.message : '下载备份失败',
        isError: true,
      });
    } finally {
      setTransfer(null);
      setBusyAction(null);
    }
  };

  const handleRestore = async (item: BackupFileItem) => {
    const scopeHint =
      item.backup_type === 'user_data'
        ? '仅覆盖用户账号、收藏库、练琴记录、节拍偏好与冻结/休息日（保留现有乐谱与 PDF/识别文件）。'
        : item.backup_type === 'score_omr'
          ? '仅覆盖乐谱元数据、OMR 任务与 MusicXML/对齐/布局文件（保留现有用户、收藏、练琴记录与 PDF）。'
          : item.include_pdfs
            ? '覆盖全部数据库表以及 PDF 和识别/对齐文件。'
            : '覆盖数据库表与识别/对齐文件（保留现有磁盘上的 PDF）。';
    const ok = window.confirm(
      `确认从「${item.filename}」恢复吗？\n\n${scopeHint}\n系统会在覆盖前自动生成一份恢复前快照 pre-restore-*.zip。`
    );
    if (!ok) return;
    setBusyAction(`restore:${item.filename}`);
    setMsg(null);
    try {
      const task = await api.adminRestoreBackup(item.filename);
      trackTask(task);
    } catch (err) {
      setBusyAction(null);
      setMsg({
        text: err instanceof Error ? err.message : '启动恢复任务失败',
        isError: true,
      });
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
      setMsg({ text: '请选择 .zip 格式的备份包', isError: true });
      return;
    }
    const ok = window.confirm(
      `确认上传「${file.name}」（${formatBytes(file.size)}）并恢复吗？\n` +
        `系统会自动识别备份类型，并在覆盖前生成恢复前快照。`
    );
    if (!ok) return;
    setBusyAction('upload');
    setMsg(null);
    setTransfer({
      kind: 'upload',
      label: `正在上传 ${file.name}`,
      progress: { loaded: 0, total: file.size, percent: 0 },
    });
    try {
      const task = await api.adminRestoreBackupUpload(file, (progress) => {
        setTransfer({
          kind: 'upload',
          label: `正在上传 ${file.name}`,
          progress,
        });
      });
      setTransfer(null);
      trackTask(task);
    } catch (err) {
      setTransfer(null);
      setBusyAction(null);
      setMsg({
        text: err instanceof Error ? err.message : '上传恢复失败',
        isError: true,
      });
    }
  };

  const live = overview?.live_stats;
  const alignTotalFiles = live
    ? live.musicxml_files + live.midi_and_other_align_files + live.align_packs + live.layouts
    : 0;
  const isBusy = busyAction !== null || activeTask?.status === 'running' || transfer !== null;
  const disabled = isOffline || isBusy;

  const progressBarPct = transfer
    ? transfer.progress.percent ?? 100
    : activeTask?.percent ?? 0;

  return (
    <div className="space-y-2.5 p-2.5 rounded-xl bg-slate-800/50 border border-slate-700/70">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200 uppercase">
          <Archive className="w-3.5 h-3.5 text-emerald-300" />
          数据备份与恢复
        </h3>
        <button
          type="button"
          disabled={loading || isBusy || isOffline}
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
            <p className="text-[9px] text-slate-500 tabular-nums">
              节拍 {live.user_score_settings ?? 0}
            </p>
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

      {/* Split Backup Buttons */}
      <div className="grid grid-cols-1 gap-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => void handleCreate('full')}
          className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-lg bg-emerald-500 text-slate-950 font-medium text-xs hover:bg-emerald-400 disabled:opacity-50"
        >
          {busyAction === 'backup:full' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <HardDrive className="w-3.5 h-3.5" />
          )}
          全量备份（PDF + 识别数据 + 用户数据）
        </button>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => void handleCreate('user_data')}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-violet-500/20 border border-violet-500/40 text-violet-200 text-[11px] font-medium hover:bg-violet-500/30 disabled:opacity-50"
          >
            {busyAction === 'backup:user_data' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Database className="w-3 h-3" />
            )}
            用户数据备份
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => void handleCreate('score_omr')}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-200 text-[11px] font-medium hover:bg-sky-500/30 disabled:opacity-50"
          >
            {busyAction === 'backup:score_omr' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <FileCode2 className="w-3 h-3" />
            )}
            乐谱识别备份
          </button>
        </div>
        <button
          type="button"
          disabled={disabled}
          onClick={() => uploadInputRef.current?.click()}
          className="w-full inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-medium hover:bg-slate-600 disabled:opacity-50"
        >
          {busyAction === 'upload' ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <Upload className="w-3 h-3" />
          )}
          上传 .zip 恢复（自动识别类型）
        </button>
        <input
          ref={uploadInputRef}
          type="file"
          accept=".zip,application/zip"
          className="hidden"
          onChange={handleUploadRestore}
        />
      </div>

      {/* Live Progress Bar for Backup / Restore / Upload / Download */}
      {(transfer || activeTask) && (
        <div className="p-2.5 rounded-lg bg-slate-900/85 border border-emerald-500/40 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-200 truncate">
              {transfer ? transfer.label : activeTask?.message}
            </span>
            <span className="text-emerald-300 font-semibold tabular-nums shrink-0">
              {transfer
                ? transfer.progress.percent !== null
                  ? `${transfer.progress.percent}%`
                  : formatBytes(transfer.progress.loaded)
                : `${activeTask?.percent ?? 0}%`}
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-200 ${
                activeTask?.status === 'failed'
                  ? 'bg-rose-500'
                  : transfer?.kind === 'upload'
                    ? 'bg-sky-400'
                    : 'bg-gradient-to-r from-emerald-500 to-teal-300'
              }`}
              style={{ width: `${Math.max(4, progressBarPct)}%` }}
            />
          </div>
          <p className="text-[10px] text-slate-400 tabular-nums flex items-center justify-between gap-2">
            <span>
              {transfer
                ? `${formatBytes(transfer.progress.loaded)}${
                    transfer.progress.total > 0 ? ` / ${formatBytes(transfer.progress.total)}` : ''
                  }`
                : activeTask?.total && activeTask.total > 0
                  ? `阶段 ${activeTask.stage} · ${activeTask.current}/${activeTask.total}`
                  : `阶段 ${activeTask?.stage || 'processing'}`}
            </span>
            {activeTask?.status === 'running' && (
              <span className="text-emerald-300/90">后台运行中，刷新不中断</span>
            )}
          </p>
        </div>
      )}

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
        。用户数据含账号/收藏/练琴/成就/节拍偏好/冻结与休息日；乐谱识别含乐谱记录/OMR 任务/MusicXML/align/layout。超 300 MB 恢复包请直接拷入该目录后在列表一键恢复。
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
                      {typeof c.scores === 'number' && c.scores > 0 && ` · 谱${c.scores}`}
                      {typeof c.pdf_files === 'number' && c.pdf_files > 0 && `/PDF${c.pdf_files}`}
                      {typeof c.align_files === 'number' && c.align_files > 0 && `/识别${c.align_files}`}
                      {typeof c.users === 'number' && c.users > 0 && `/账号${c.users}`}
                      {typeof c.practice_sessions === 'number' && c.practice_sessions > 0 && `/练琴${c.practice_sessions}`}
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
