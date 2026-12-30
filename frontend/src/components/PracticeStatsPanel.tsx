import React, { useRef, useState } from 'react';
import {
  Archive,
  ArrowLeft,
  Award,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Flame,
  Loader2,
  Moon,
  Music,
  RefreshCw,
  ShieldCheck,
  Snowflake,
  Target,
  TrendingUp,
  Trophy,
  Upload,
  Users,
  Zap,
} from 'lucide-react';
import { api } from '../api/client';
import { formatDurationHuman } from '../core/offlineLogic';
import { PracticeSummary, Score, TransferProgress } from '../core/types';

interface PracticeStatsPanelProps {
  summary: PracticeSummary | null;
  loading: boolean;
  error: string | null;
  isOffline: boolean;
  pendingSyncCount: number;
  dailyGoalMinutes: number;
  scores: Score[];
  username?: string;
  isAdminView?: boolean;
  selectedUserId?: number | null;
  onSelectUserId?: (userId: number | null) => void;
  onAfterPersonalRestore?: (restoredGoalMinutes?: number | null) => Promise<void>;
  onChangeDailyGoal: (minutes: number) => void;
  onRefresh: () => void;
  onSelectScore: (score: Score) => void;
  onClose: () => void;
}

const GOAL_OPTIONS = [10, 15, 30, 60] as const;
const WEEKDAY_CHIPS = [
  { day: 0, label: '一' },
  { day: 1, label: '二' },
  { day: 2, label: '三' },
  { day: 3, label: '四' },
  { day: 4, label: '五' },
  { day: 5, label: '六' },
  { day: 6, label: '日' },
] as const;

function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderAchievementIcon(icon: string, unlocked: boolean) {
  const cls = `w-4 h-4 ${unlocked ? 'text-amber-300' : 'text-slate-500'}`;
  switch (icon) {
    case 'flame':
      return <Flame className={cls} />;
    case 'target':
      return <Target className={cls} />;
    case 'clock':
      return <Clock className={cls} />;
    case 'trophy':
      return <Trophy className={cls} />;
    case 'zap':
      return <Zap className={cls} />;
    default:
      return <Music className={cls} />;
  }
}

function heatmapCellClass(level: number, isToday: boolean, dayStatus?: string): string {
  const ring = isToday ? 'ring-1 ring-amber-400/90 ring-offset-1 ring-offset-slate-900' : '';
  if (dayStatus === 'frozen') {
    return `bg-sky-500/45 border border-sky-300/60 text-sky-100 ${ring}`;
  }
  if (dayStatus === 'rest_day') {
    return `bg-indigo-500/30 border border-indigo-400/45 text-indigo-200 ${ring}`;
  }
  switch (level) {
    case 4:
      return `bg-emerald-400 ${ring}`;
    case 3:
      return `bg-emerald-500/80 ${ring}`;
    case 2:
      return `bg-emerald-600/65 ${ring}`;
    case 1:
      return `bg-emerald-800/80 ${ring}`;
    default:
      return `bg-slate-800/90 ${ring}`;
  }
}

export const PracticeStatsPanel: React.FC<PracticeStatsPanelProps> = ({
  summary,
  loading,
  error,
  isOffline,
  pendingSyncCount,
  dailyGoalMinutes,
  scores,
  username,
  isAdminView = false,
  selectedUserId = null,
  onSelectUserId,
  onAfterPersonalRestore,
  onChangeDailyGoal,
  onRefresh,
  onSelectScore,
  onClose,
}) => {
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupTransfer, setBackupTransfer] = useState<{
    label: string;
    progress: TransferProgress;
  } | null>(null);
  const [backupMsg, setBackupMsg] = useState<{ text: string; isError?: boolean } | null>(null);
  const [restSaving, setRestSaving] = useState(false);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleToggleRestDay = async (weekday: number) => {
    if (isAdminView || isOffline || restSaving || !summary?.streak_protection) return;
    const current = summary.streak_protection.rest_weekdays;
    const maxDays = summary.streak_protection.max_rest_weekdays || 2;
    let next: number[];
    if (current.includes(weekday)) {
      next = current.filter((d) => d !== weekday);
    } else if (current.length < maxDays) {
      next = [...current, weekday].sort((a, b) => a - b);
    } else {
      setBackupMsg({ text: `每周最多选择 ${maxDays} 个固定休息日`, isError: true });
      return;
    }
    setRestSaving(true);
    setBackupMsg(null);
    try {
      await api.updateStreakSettings(next);
      onRefresh();
    } catch (err) {
      setBackupMsg({
        text: err instanceof Error ? err.message : '保存休息日设置失败',
        isError: true,
      });
    } finally {
      setRestSaving(false);
    }
  };

  const handleExportPersonalBackup = async () => {
    setBackupBusy('export');
    setBackupMsg(null);
    setBackupTransfer({
      label: '正在导出个人备份...',
      progress: { loaded: 0, total: 0, percent: 0 },
    });
    try {
      const savedName = await api.downloadPersonalBackup(dailyGoalMinutes, (progress) => {
        setBackupTransfer({ label: '正在下载个人备份 JSON...', progress });
      });
      setBackupMsg({ text: `已导出个人备份：${savedName}` });
    } catch (err) {
      setBackupMsg({
        text: err instanceof Error ? err.message : '导出个人备份失败',
        isError: true,
      });
    } finally {
      setBackupTransfer(null);
      setBackupBusy(null);
    }
  };

  const handleImportPersonalBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.json')) {
      setBackupMsg({ text: '请选择 .json 格式的个人备份文件', isError: true });
      return;
    }
    const ok = window.confirm(
      `确认导入个人备份「${file.name}」吗？\n` +
        `收藏库与节拍/休息日会合并更新，练琴记录会自动去重追加（不会删除现有数据）。`
    );
    if (!ok) return;
    setBackupBusy('import');
    setBackupMsg(null);
    setBackupTransfer({
      label: '正在上传个人备份...',
      progress: { loaded: 0, total: file.size, percent: 0 },
    });
    try {
      const res = await api.restorePersonalBackup(file, (progress) => {
        setBackupTransfer({
          label: progress.percent === 100 ? '正在合并恢复到数据库...' : '正在上传个人备份...',
          progress,
        });
      });
      setBackupMsg({ text: res.message });
      await onAfterPersonalRestore?.(res.daily_goal_minutes);
    } catch (err) {
      setBackupMsg({
        text: err instanceof Error ? err.message : '导入恢复失败',
        isError: true,
      });
    } finally {
      setBackupTransfer(null);
      setBackupBusy(null);
    }
  };

  const goalPct = summary?.today_goal_pct ?? 0;
  const ringSize = 84;
  const strokeWidth = 8;
  const radius = (ringSize - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - Math.max(0, Math.min(100, goalPct)) / 100);

  const maxBarSec = Math.max(
    summary?.daily_goal_seconds ?? dailyGoalMinutes * 60,
    ...(summary?.last_7_days?.map((d) => d.duration_seconds) ?? [0])
  );
  const goalLinePct = Math.min(
    100,
    Math.round(((summary?.daily_goal_seconds ?? dailyGoalMinutes * 60) * 100) / Math.max(1, maxBarSec))
  );

  const topMaxSec = Math.max(
    1,
    ...(summary?.top_scores?.map((t) => t.total_duration_seconds) ?? [1])
  );

  const xp = summary?.xp;
  const nextXpText =
    xp && xp.next_level_xp !== null
      ? `${xp.total_xp} / ${xp.next_level_xp} XP`
      : `${xp?.total_xp ?? 0} XP（已满级）`;

  const protection = summary?.streak_protection;

  const streakBadge = (() => {
    if (!summary) return null;
    if (summary.streak_status === 'active_today') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/35">
          <CheckCircle2 className="w-3 h-3" />
          今日已打卡
        </span>
      );
    }
    if (summary.streak_status === 'rest_today') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-500/25 text-indigo-200 border border-indigo-400/45">
          <Moon className="w-3 h-3" />
          今日休息日 · 连胜安全
        </span>
      );
    }
    if (summary.streak_status === 'at_risk') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-orange-500/20 text-orange-300 border border-orange-500/45 animate-pulse">
          <Flame className="w-3 h-3" />
          今日待打卡 · 别断签!
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium bg-slate-700/80 text-slate-300">
        开启今日连胜
      </span>
    );
  })();

  const otherUsers = summary?.other_users ?? [];
  const isAllOtherUsers = isAdminView && (selectedUserId === null || summary?.scope_mode === 'all_other_users');
  const isSingleUserAdmin = isAdminView && !isAllOtherUsers && summary?.scope_mode === 'single_user';

  return (
    <div className="space-y-3.5">
      {/* Header */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-slate-200 truncate">
            {isAdminView ? (
              <Users className="w-4 h-4 text-sky-400 shrink-0" />
            ) : (
              <Flame className="w-4 h-4 text-orange-400 shrink-0" />
            )}
            <span>{isAdminView ? '其他用户练琴数据' : '练琴成长中心'}</span>
          </h3>
          {isAdminView && (
            <span className="px-1.5 py-0.5 rounded-full text-[9px] font-medium bg-sky-500/15 border border-sky-400/35 text-sky-200 shrink-0">
              管理员只读视角
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={isOffline || loading}
          onClick={onRefresh}
          className="inline-flex items-center gap-1 text-[11px] px-2.5 py-1 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 disabled:opacity-40 shrink-0"
        >
          {loading ? (
            <Loader2 className="w-3 h-3 animate-spin" />
          ) : (
            <RefreshCw className="w-3 h-3" />
          )}
          刷新
        </button>
      </div>

      {isAdminView && (
        <div className="rounded-xl bg-sky-500/10 border border-sky-400/30 p-2.5 space-y-2">
          <p className="text-[11px] text-sky-100/90 leading-relaxed">
            管理员账号不记录个人练琴数据，此处汇总展示所有其他用户的演奏情况。
          </p>
          {otherUsers.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => onSelectUserId?.(null)}
                className={`px-2.5 py-1 rounded-full text-[10px] font-medium transition-colors ${
                  selectedUserId === null
                    ? 'bg-sky-400 text-slate-950 font-semibold'
                    : 'bg-slate-800/85 text-slate-300 hover:bg-slate-700'
                }`}
              >
                全部用户 ({otherUsers.length})
              </button>
              {otherUsers.map((u) => {
                const label = u.display_name || u.username;
                const active = selectedUserId === u.user_id;
                return (
                  <button
                    key={u.user_id}
                    type="button"
                    onClick={() => onSelectUserId?.(u.user_id)}
                    className={`px-2.5 py-1 rounded-full text-[10px] font-medium transition-colors ${
                      active
                        ? 'bg-sky-400 text-slate-950 font-semibold'
                        : 'bg-slate-800/85 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
          {isSingleUserAdmin && (
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-sky-400/20 text-[10px] text-sky-100">
              <span className="truncate">
                正在查看：{summary?.target_display_name || summary?.target_username}
                {summary?.target_username ? ` (@${summary.target_username})` : ''}
              </span>
              <button
                type="button"
                onClick={() => onSelectUserId?.(null)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-800/90 text-sky-200 hover:bg-slate-700 shrink-0"
              >
                <ArrowLeft className="w-3 h-3" />
                返回全部用户
              </button>
            </div>
          )}
        </div>
      )}

      {isOffline && (
        <p className="text-xs text-amber-200/90 leading-relaxed rounded-xl bg-amber-500/10 border border-amber-500/30 p-3">
          当前处于离线模式，历史练琴统计需连接 NAS 后读取。
          {pendingSyncCount > 0 ? ` 当前有 ${pendingSyncCount} 条记录待联网同步。` : ''}
        </p>
      )}

      {error && !isOffline && (
        <p className="text-xs text-rose-300 rounded-xl bg-rose-500/10 border border-rose-500/30 p-2.5">
          {error}
        </p>
      )}

      {!isOffline && loading && !summary ? (
        <div className="flex items-center justify-center py-12 text-xs text-slate-400 gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          正在加载练琴成长数据...
        </div>
      ) : summary ? (
        <>
          {/* Admin Member Practice Overview */}
          {isAllOtherUsers && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
                <Users className="w-3.5 h-3.5 text-sky-300" />
                成员练琴概览
              </h4>
              {otherUsers.length === 0 ? (
                <p className="text-xs text-slate-400 py-4 px-3 text-center rounded-xl bg-slate-800/40 border border-slate-700/50">
                  暂无其他普通用户账号。在「管理 → 用户管理」创建普通用户后，此处将自动汇总他们的练琴数据。
                </p>
              ) : (
                <div className="space-y-1.5">
                  {otherUsers.map((u) => {
                    const displayName = u.display_name || u.username;
                    return (
                      <button
                        key={u.user_id}
                        type="button"
                        onClick={() => onSelectUserId?.(u.user_id)}
                        className="w-full text-left p-2.5 rounded-xl bg-slate-800/55 border border-slate-700/60 hover:bg-slate-800 hover:border-sky-400/40 transition-colors space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex items-center gap-1.5">
                            <span className="text-xs font-semibold text-slate-100 truncate">
                              {displayName}
                            </span>
                            <span className="text-[10px] text-slate-400 truncate">
                              @{u.username}
                            </span>
                            {!u.is_active && (
                              <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-700 text-slate-400">
                                已停用
                              </span>
                            )}
                          </div>
                          <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-orange-500/15 text-orange-300 border border-orange-400/35 tabular-nums shrink-0">
                            <Flame
                              className="w-3 h-3"
                              fill={u.practiced_today ? 'currentColor' : 'none'}
                            />
                            {u.streak_days}天
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
                          <span>今日 {formatDurationHuman(u.today_duration_seconds)}</span>
                          <span>近7天 {formatDurationHuman(u.last_7_days_duration_seconds)}</span>
                          <span>
                            累计 {formatDurationHuman(u.total_duration_seconds)} · {u.total_sessions}次
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Hero Streak & Daily Goal Ring Card */}
          <div className="rounded-2xl bg-gradient-to-br from-orange-500/15 via-slate-800/90 to-emerald-500/10 border border-orange-400/30 p-3.5 space-y-3 shadow-lg">
            <div className="flex items-center justify-between gap-3">
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-2">
                  <div
                    className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                      summary.practiced_today
                        ? 'bg-orange-500/25 text-orange-300 shadow-[0_0_16px_rgba(249,115,22,0.35)]'
                        : summary.streak_status === 'at_risk'
                          ? 'bg-orange-500/15 text-orange-400 border border-orange-400/40'
                          : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    <Flame className="w-6 h-6" fill={summary.practiced_today ? 'currentColor' : 'none'} />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-baseline gap-1">
                      <span className="text-3xl font-extrabold text-white tabular-nums leading-none">
                        {summary.streak_days}
                      </span>
                      <span className="text-xs font-medium text-orange-200">天连胜</span>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">{streakBadge}</div>
                <p className="text-[11px] text-slate-400 tabular-nums">
                  最长 {summary.longest_streak_days} 天 · 累计 {summary.total_practice_days} 天
                </p>
              </div>

              {/* Circular Daily Goal Ring */}
              <div className="relative flex flex-col items-center shrink-0">
                <svg width={ringSize} height={ringSize} className="-rotate-90">
                  <circle
                    cx={ringSize / 2}
                    cy={ringSize / 2}
                    r={radius}
                    fill="none"
                    stroke="rgba(51,65,85,0.85)"
                    strokeWidth={strokeWidth}
                  />
                  <circle
                    cx={ringSize / 2}
                    cy={ringSize / 2}
                    r={radius}
                    fill="none"
                    stroke={summary.today_goal_met ? '#34d399' : '#f59e0b'}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={dashOffset}
                    className="transition-all duration-500 ease-out"
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span
                    className={`text-sm font-bold tabular-nums leading-tight ${
                      summary.today_goal_met ? 'text-emerald-300' : 'text-amber-300'
                    }`}
                  >
                    {goalPct}%
                  </span>
                  <span className="text-[9px] text-slate-300 tabular-nums leading-tight mt-0.5">
                    {Math.floor(summary.today_duration_seconds / 60)}/{summary.daily_goal_minutes}分
                  </span>
                </div>
              </div>
            </div>

            {/* 7-Day Flame Check-in Strip */}
            <div className="grid grid-cols-7 gap-1 pt-2 border-t border-slate-700/60">
              {summary.last_7_days.map((day) => {
                const isFrozen = day.day_status === 'frozen';
                const isRest = day.day_status === 'rest_day';
                const circleCls = day.goal_met
                  ? 'bg-emerald-500 text-slate-950 shadow-[0_0_8px_rgba(16,185,129,0.4)]'
                  : day.active
                    ? 'bg-orange-500/25 text-orange-300 border border-orange-400/70'
                    : isFrozen
                      ? 'bg-sky-500/30 text-sky-200 border border-sky-300/70'
                      : isRest
                        ? 'bg-indigo-500/25 text-indigo-200 border border-indigo-400/50'
                        : day.is_today
                          ? 'bg-slate-800/80 text-amber-300 border border-dashed border-amber-400/70'
                          : 'bg-slate-800/60 text-slate-600 border border-slate-700/60';
                const statusTip = isFrozen
                  ? ' · 冻结卡已保护'
                  : isRest
                    ? ' · 固定休息日'
                    : '';
                return (
                  <div
                    key={day.date}
                    title={`${day.date} · ${formatDurationHuman(day.duration_seconds)} (${day.sessions}次)${statusTip}`}
                    className="flex flex-col items-center gap-1"
                  >
                    <div className={`w-8 h-8 rounded-full flex items-center justify-center ${circleCls}`}>
                      {day.goal_met ? (
                        <CheckCircle2 className="w-4 h-4" />
                      ) : isFrozen ? (
                        <Snowflake className="w-3.5 h-3.5" />
                      ) : isRest && !day.active ? (
                        <Moon className="w-3.5 h-3.5" />
                      ) : (
                        <Flame className="w-3.5 h-3.5" fill={day.active ? 'currentColor' : 'none'} />
                      )}
                    </div>
                    <span
                      className={`text-[10px] ${
                        day.is_today
                          ? 'text-amber-300 font-semibold'
                          : isFrozen
                            ? 'text-sky-300'
                            : isRest
                              ? 'text-indigo-300'
                              : 'text-slate-400'
                      }`}
                    >
                      {day.is_today ? '今' : day.weekday_label}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Daily Goal Picker */}
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[10px] text-slate-400 inline-flex items-center gap-1 shrink-0">
                <Target className="w-3 h-3 text-emerald-300" />
                每日目标
              </span>
              <div className="flex gap-1">
                {GOAL_OPTIONS.map((min) => (
                  <button
                    key={min}
                    type="button"
                    onClick={() => onChangeDailyGoal(min)}
                    className={`px-2 py-0.5 rounded-lg text-[10px] font-medium transition-colors ${
                      dailyGoalMinutes === min
                        ? 'bg-emerald-500 text-slate-950'
                        : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {min}分
                  </button>
                ))}
              </div>
            </div>

            {/* Option C Streak Protection: Freeze Cards + Fixed Weekly Rest Days */}
            {protection && !isAllOtherUsers && (
              <div className="pt-2 border-t border-slate-700/60 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[10px]">
                  <span className="inline-flex items-center gap-1 text-sky-200 font-medium">
                    <ShieldCheck className="w-3.5 h-3.5 text-sky-300" />
                    冻结卡
                    <span className="px-1.5 py-0.5 rounded-full bg-sky-500/20 border border-sky-400/40 text-sky-200 tabular-nums font-semibold">
                      <Snowflake className="w-2.5 h-2.5 inline mr-0.5 -mt-0.5" />
                      {protection.freeze_cards_available}/{protection.freeze_cards_max}
                    </span>
                  </span>
                  <span className="text-slate-400 tabular-nums">
                    {protection.freeze_cards_available >= protection.freeze_cards_max
                      ? '已囤满 · 断签自动保护'
                      : `再获 ${protection.xp_to_next_freeze_card} XP 赠 1 张`}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] text-slate-400 inline-flex items-center gap-1 shrink-0">
                    <Moon className="w-3 h-3 text-indigo-300" />
                    固定休息日({protection.rest_weekdays.length}/{protection.max_rest_weekdays})
                  </span>
                  <div className="flex gap-1">
                    {WEEKDAY_CHIPS.map((w) => {
                      const selected = protection.rest_weekdays.includes(w.day);
                      return (
                        <button
                          key={w.day}
                          type="button"
                          disabled={isAdminView || isOffline || restSaving}
                          onClick={() => void handleToggleRestDay(w.day)}
                          className={`w-6 h-5 rounded-md text-[10px] font-medium transition-colors disabled:opacity-40 ${
                            selected
                              ? 'bg-indigo-500 text-white'
                              : 'bg-slate-800/80 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
                          }`}
                          title={
                            isAdminView
                              ? `周${w.label}${selected ? '（已设固定休息日）' : ''}`
                              : selected
                                ? `取消周${w.label}休息日`
                                : `设周${w.label}为固定休息日`
                          }
                        >
                          {w.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* XP & Level Card */}
          {xp && (
            <div className="rounded-2xl bg-slate-800/65 border border-slate-700/70 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-7 h-7 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0">
                    <Zap className="w-4 h-4" fill="currentColor" />
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-slate-100 truncate">
                      Lv.{xp.level} · {xp.level_title}
                    </p>
                    <p className="text-[10px] text-slate-400 tabular-nums">{nextXpText}</p>
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/35 text-amber-300 text-[10px] font-semibold tabular-nums shrink-0">
                  今日 +{xp.today_xp} XP
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-slate-900/90 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-amber-400 via-yellow-300 to-emerald-400 transition-all duration-500"
                  style={{ width: `${Math.max(4, xp.progress_pct)}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-400 tabular-nums">
                <span>总时长 {formatDurationHuman(summary.total_duration_seconds)}</span>
                <span>近 7 天 +{xp.last_7_days_xp} XP</span>
              </div>
            </div>
          )}

          {/* 7-Day Bar Chart */}
          <div className="rounded-2xl bg-slate-800/55 border border-slate-700/60 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
                <TrendingUp className="w-3.5 h-3.5 text-emerald-300" />
                近 7 天练琴时长
              </h4>
              <span className="text-[10px] text-slate-400 tabular-nums">
                共 {formatDurationHuman(summary.last_7_days_duration_seconds)} · {summary.last_7_days_sessions} 次
              </span>
            </div>
            <div className="relative h-24 flex items-end gap-1.5 pt-3">
              {/* Dashed daily goal reference line */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 border-t border-dashed border-emerald-400/45"
                style={{ bottom: `${goalLinePct}%` }}
              />
              {summary.last_7_days.map((day) => {
                const hPct =
                  day.duration_seconds > 0
                    ? Math.max(8, Math.round((day.duration_seconds * 100) / Math.max(1, maxBarSec)))
                    : 3;
                const mins = Math.round(day.duration_seconds / 60);
                return (
                  <div
                    key={day.date}
                    title={`${day.date} · ${formatDurationHuman(day.duration_seconds)} · +${day.xp} XP`}
                    className="flex-1 h-full flex flex-col items-center justify-end gap-1"
                  >
                    <div className="w-full flex-1 flex items-end">
                      <div
                        className={`w-full rounded-t-md transition-all duration-300 ${
                          day.goal_met
                            ? 'bg-gradient-to-t from-emerald-600 to-emerald-400'
                            : day.duration_seconds > 0
                              ? 'bg-gradient-to-t from-amber-600 to-amber-400'
                              : 'bg-slate-700/50'
                        }`}
                        style={{ height: `${hPct}%` }}
                      />
                    </div>
                    <span className="text-[9px] text-slate-400 tabular-nums leading-none">
                      {mins > 0 ? `${mins}m` : '-'}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 28-Day Practice Heatmap Calendar */}
          <div className="rounded-2xl bg-slate-800/55 border border-slate-700/60 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
                <Calendar className="w-3.5 h-3.5 text-sky-300" />
                近 28 天打卡热力图
              </h4>
              <div className="flex items-center gap-1 text-[9px] text-slate-500">
                <span>少</span>
                {[0, 1, 2, 3, 4].map((lv) => (
                  <span
                    key={lv}
                    className={`w-2.5 h-2.5 rounded-[3px] ${heatmapCellClass(lv, false)}`}
                  />
                ))}
                <span>多</span>
              </div>
            </div>
            <div className="grid grid-cols-7 gap-1.5">
              {summary.heatmap_28d.map((cell) => {
                const isFrozen = cell.day_status === 'frozen';
                const isRest = cell.day_status === 'rest_day' && cell.sessions === 0;
                const statusTip = isFrozen
                  ? ' · 冻结保护'
                  : isRest
                    ? ' · 固定休息日'
                    : '';
                return (
                  <div
                    key={cell.date}
                    title={`${cell.date}（周${cell.weekday_label}）· ${formatDurationHuman(cell.duration_seconds)} · ${cell.sessions} 次${statusTip}`}
                    className={`aspect-square rounded-md flex items-center justify-center text-[9px] tabular-nums transition-transform hover:scale-110 ${heatmapCellClass(
                      cell.level,
                      cell.is_today,
                      cell.day_status
                    )} ${
                      isFrozen
                        ? 'text-sky-100'
                        : isRest
                          ? 'text-indigo-200'
                          : cell.level >= 3
                            ? 'text-slate-950 font-semibold'
                            : 'text-slate-400/80'
                    }`}
                  >
                    {isFrozen ? (
                      <Snowflake className="w-3 h-3" />
                    ) : isRest ? (
                      '休'
                    ) : (
                      cell.date.slice(-2)
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Achievements */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
                <Award className="w-3.5 h-3.5 text-amber-300" />
                成就徽章
              </h4>
              <span className="text-[10px] text-slate-400 tabular-nums">
                {summary.achievements.filter((a) => a.unlocked).length}/{summary.achievements.length} 已解锁
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {summary.achievements.map((ach) => (
                <div
                  key={ach.key}
                  className={`p-2.5 rounded-xl border space-y-1.5 ${
                    ach.unlocked
                      ? 'bg-amber-500/10 border-amber-400/40'
                      : 'bg-slate-800/45 border-slate-700/60 opacity-85'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {renderAchievementIcon(ach.icon, ach.unlocked)}
                      <span
                        className={`text-xs font-semibold truncate ${
                          ach.unlocked ? 'text-amber-200' : 'text-slate-300'
                        }`}
                      >
                        {ach.title}
                      </span>
                    </div>
                    {ach.unlocked && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    )}
                  </div>
                  <p className="text-[10px] text-slate-400 leading-snug">{ach.description}</p>
                  <div className="space-y-0.5">
                    <div className="w-full h-1.5 rounded-full bg-slate-900/90 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          ach.unlocked ? 'bg-emerald-400' : 'bg-sky-400/80'
                        }`}
                        style={{ width: `${ach.progress_pct}%` }}
                      />
                    </div>
                    <p className="text-[9px] text-slate-500 tabular-nums text-right">
                      {ach.current}/{ach.target}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Top Scores */}
          <div className="space-y-2">
            <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
              <Trophy className="w-3.5 h-3.5 text-amber-400" />
              常练曲目榜
            </h4>
            {summary.top_scores.length === 0 ? (
              <p className="text-xs text-slate-500 py-3 text-center rounded-xl bg-slate-800/30">
                暂无练琴记录，打开乐谱点击「开始跟弹」后会自动累计。
              </p>
            ) : (
              <div className="space-y-1.5">
                {summary.top_scores.map((item, idx) => {
                  const targetScore = scores.find((s) => s.id === item.score_id);
                  const barPct = Math.max(
                    6,
                    Math.round((item.total_duration_seconds * 100) / topMaxSec)
                  );
                  const rankCls =
                    idx === 0
                      ? 'bg-amber-400 text-slate-950'
                      : idx === 1
                        ? 'bg-slate-300 text-slate-950'
                        : idx === 2
                          ? 'bg-orange-400/90 text-slate-950'
                          : 'bg-slate-700 text-slate-300';
                  return (
                    <button
                      key={item.score_id}
                      type="button"
                      disabled={!targetScore}
                      onClick={() => {
                        if (targetScore) {
                          onSelectScore(targetScore);
                          onClose();
                        }
                      }}
                      className="w-full text-left p-2.5 rounded-xl bg-slate-800/55 border border-slate-700/60 hover:bg-slate-800 disabled:opacity-75 disabled:cursor-default space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-bold shrink-0 ${rankCls}`}
                          >
                            {idx + 1}
                          </span>
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-slate-100 truncate">
                              {item.title}
                            </p>
                            <p className="text-[10px] text-slate-400 truncate">
                              {item.composer || '未知作曲家'} · {item.session_count} 次
                            </p>
                          </div>
                        </div>
                        <span className="text-xs font-semibold text-amber-300 tabular-nums shrink-0">
                          {formatDurationHuman(item.total_duration_seconds)}
                        </span>
                      </div>
                      <div className="w-full h-1 rounded-full bg-slate-900/80 overflow-hidden">
                        <div
                          className="h-full rounded-full bg-amber-400/80"
                          style={{ width: `${barPct}%` }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Recent Sessions */}
          {summary.recent_sessions.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-[11px] font-semibold text-slate-300 inline-flex items-center gap-1">
                <Clock className="w-3.5 h-3.5 text-slate-400" />
                最近练琴记录
              </h4>
              <div className="space-y-1.5">
                {summary.recent_sessions.slice(0, 15).map((sess) => {
                  const mode = sess.metrics?.follow_mode === 'dtw' ? 'DTW 跟弹' : '音量估算';
                  const avgConf =
                    typeof sess.metrics?.avg_confidence === 'number'
                      ? sess.metrics.avg_confidence
                      : null;
                  const dateText = sess.started_at
                    ? new Date(sess.started_at).toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : '';
                  return (
                    <div
                      key={sess.id}
                      className="p-2.5 rounded-xl bg-slate-800/40 border border-slate-700/50 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs text-slate-100 truncate">{sess.score_title}</p>
                        <p className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5 flex-wrap">
                          {(sess.user_display_name || sess.username) && (
                            <span className="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/30 text-sky-200 font-medium leading-none">
                              {sess.user_display_name || sess.username}
                            </span>
                          )}
                          <span>{dateText}</span>
                          <span>{mode}</span>
                          {avgConf !== null && avgConf > 0 && (
                            <span className="text-emerald-300/90">
                              置信 {Math.round(avgConf * 100)}%
                            </span>
                          )}
                        </p>
                      </div>
                      <div className="flex flex-col items-end shrink-0 gap-0.5">
                        <span className="text-[11px] text-slate-200 tabular-nums">
                          {formatDurationHuman(sess.duration_seconds)}
                        </span>
                        {typeof sess.xp === 'number' && sess.xp > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 font-medium tabular-nums leading-none">
                            +{sess.xp} XP
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <p className="text-[10px] text-slate-500 leading-relaxed">
            连胜天数按设备本地时区计算；每次高置信 DTW 跟弹与每日达标可获额外 XP 奖励，已为后续演奏打分预留数据基础。
          </p>
        </>
      ) : null}

      {!isOffline && !isAdminView && (
        <div className="rounded-2xl bg-slate-800/55 border border-slate-700/70 p-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[11px] font-semibold text-slate-200 inline-flex items-center gap-1.5">
              <Archive className="w-3.5 h-3.5 text-emerald-300" />
              个人数据备份与恢复
            </h4>
            {username && (
              <span className="text-[10px] text-slate-400 truncate">@{username}</span>
            )}
          </div>
          <p className="text-[10px] text-slate-400 leading-relaxed">
            导出或合并恢复当前账号的收藏库、全部练琴记录、每日目标及连胜/XP/成就快照（不含密码）。
          </p>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={backupBusy !== null}
              onClick={() => void handleExportPersonalBackup()}
              className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-[11px] font-medium hover:bg-emerald-500/30 disabled:opacity-50"
            >
              {backupBusy === 'export' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Download className="w-3 h-3" />
              )}
              导出备份 (.json)
            </button>
            <button
              type="button"
              disabled={backupBusy !== null}
              onClick={() => importInputRef.current?.click()}
              className="inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-medium hover:bg-slate-600 disabled:opacity-50"
            >
              {backupBusy === 'import' ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Upload className="w-3 h-3" />
              )}
              导入恢复 (.json)
            </button>
          </div>
          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={handleImportPersonalBackup}
          />
          {backupTransfer && (
            <div className="p-2 rounded-lg bg-slate-900/80 border border-emerald-500/40 space-y-1">
              <div className="flex items-center justify-between gap-2 text-[10px]">
                <span className="text-slate-200 truncate">{backupTransfer.label}</span>
                <span className="text-emerald-300 font-semibold tabular-nums shrink-0">
                  {backupTransfer.progress.percent !== null
                    ? `${backupTransfer.progress.percent}%`
                    : formatTransferBytes(backupTransfer.progress.loaded)}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-300 transition-all duration-150"
                  style={{ width: `${Math.max(5, backupTransfer.progress.percent ?? 100)}%` }}
                />
              </div>
              <p className="text-[9px] text-slate-400 tabular-nums">
                {formatTransferBytes(backupTransfer.progress.loaded)}
                {backupTransfer.progress.total > 0
                  ? ` / ${formatTransferBytes(backupTransfer.progress.total)}`
                  : ''}
              </p>
            </div>
          )}
          {backupMsg && (
            <p
              className={`text-[10px] px-2 py-1.5 rounded-lg border break-all leading-relaxed ${
                backupMsg.isError
                  ? 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                  : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              }`}
            >
              {backupMsg.text}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
