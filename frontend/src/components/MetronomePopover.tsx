import React from 'react';
import { Keyboard, Minus, Play, Plus, Square, Volume2, VolumeX, X } from 'lucide-react';
import {
  MetronomeBeatEvent,
  MetronomeMode,
  MetronomeSetting,
  PedalSpaceMode,
} from '../core/types';

interface MetronomePopoverProps {
  open: boolean;
  running: boolean;
  setting: MetronomeSetting;
  lastBeat: MetronomeBeatEvent | null;
  scoreTitle?: string;
  spaceMode: PedalSpaceMode;
  onClose: () => void;
  onToggleRun: () => void;
  onUpdateSetting: (patch: Partial<MetronomeSetting>) => void;
  onTapTempo: () => void;
  onToggleSpaceMode: () => void;
}

const TIME_SIGS: Array<{ num: 2 | 3 | 4 | 6; den: 4 | 8; label: string }> = [
  { num: 2, den: 4, label: '2/4' },
  { num: 3, den: 4, label: '3/4' },
  { num: 4, den: 4, label: '4/4' },
  { num: 6, den: 8, label: '6/8' },
];

const MODE_OPTIONS: Array<{ value: MetronomeMode; label: string; hint: string }> = [
  { value: 'count_in_then_visual', label: '预备发声→视觉', hint: '预备拍响，进曲自动静音闪烁' },
  { value: 'visual_only', label: '纯视觉闪烁', hint: '全程静音，不干扰麦克风跟弹' },
  { value: 'audio_visual', label: '全程有声', hint: '声音滴答 + 边缘脉冲' },
];

export const MetronomePopover: React.FC<MetronomePopoverProps> = ({
  open,
  running,
  setting,
  lastBeat,
  scoreTitle,
  spaceMode,
  onClose,
  onToggleRun,
  onUpdateSetting,
  onTapTempo,
  onToggleSpaceMode,
}) => {
  if (!open) return null;

  const clampBpm = (val: number) => Math.max(30, Math.min(240, Math.round(val)));
  const beatDots = Array.from({ length: setting.time_sig_num }, (_, i) => i);

  return (
    <div
      className="fixed bottom-[calc(max(0.75rem,env(safe-area-inset-bottom))+5.4rem)] left-1/2 -translate-x-1/2 z-30 w-[min(94vw,430px)] rounded-2xl bg-slate-900/95 backdrop-blur-md border border-slate-700/85 shadow-2xl p-4 space-y-3.5 text-slate-100"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <span>智能节拍器</span>
            {running && lastBeat?.isCountIn && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-500/25 text-amber-300 border border-amber-400/40">
                预备拍
              </span>
            )}
          </h3>
          <p className="text-[11px] text-slate-400 truncate">
            {scoreTitle ? `按曲保存：《${scoreTitle}》` : '默认节拍配置'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          aria-label="关闭节拍器面板"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Live Beat Dots + Start/Stop */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {beatDots.map((idx) => {
            const active = running && lastBeat?.beatInBar === idx;
            const isDown = idx === 0;
            return (
              <span
                key={idx}
                className={`rounded-full transition-all duration-100 ${
                  isDown ? 'w-4 h-4' : 'w-3 h-3'
                } ${
                  active
                    ? lastBeat?.isCountIn
                      ? 'bg-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.9)] scale-125'
                      : isDown
                        ? 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.9)] scale-125'
                        : 'bg-sky-400 shadow-[0_0_10px_rgba(56,189,248,0.85)] scale-110'
                    : isDown
                      ? 'bg-slate-700 border border-slate-500'
                      : 'bg-slate-800 border border-slate-600'
                }`}
              />
            );
          })}
        </div>

        <button
          type="button"
          onClick={onToggleRun}
          className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold transition-colors ${
            running
              ? 'bg-rose-500/90 text-white hover:bg-rose-400'
              : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
          }`}
        >
          {running ? <Square className="w-4 h-4 fill-current" /> : <Play className="w-4 h-4 fill-current" />}
          {running ? '停止' : '启动'}
        </button>
      </div>

      {/* BPM Controls */}
      <div className="space-y-2 p-2.5 rounded-xl bg-slate-800/70 border border-slate-700/70">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onUpdateSetting({ bpm: clampBpm(setting.bpm - 5) })}
              className="px-2 py-1 rounded-lg bg-slate-700 text-xs text-slate-200 hover:bg-slate-600"
            >
              -5
            </button>
            <button
              type="button"
              onClick={() => onUpdateSetting({ bpm: clampBpm(setting.bpm - 1) })}
              className="p-1.5 rounded-lg bg-slate-700 text-slate-200 hover:bg-slate-600"
              aria-label="BPM 减 1"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="text-center">
            <span className="text-3xl font-extrabold tabular-nums text-white leading-none">
              {setting.bpm}
            </span>
            <span className="text-[11px] text-slate-400 ml-1">BPM</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onUpdateSetting({ bpm: clampBpm(setting.bpm + 1) })}
              className="p-1.5 rounded-lg bg-slate-700 text-slate-200 hover:bg-slate-600"
              aria-label="BPM 加 1"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onUpdateSetting({ bpm: clampBpm(setting.bpm + 5) })}
              className="px-2 py-1 rounded-lg bg-slate-700 text-xs text-slate-200 hover:bg-slate-600"
            >
              +5
            </button>
          </div>
        </div>
        <input
          type="range"
          min={30}
          max={240}
          value={setting.bpm}
          onChange={(e) => onUpdateSetting({ bpm: clampBpm(Number(e.target.value)) })}
          className="w-full accent-amber-400"
        />
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1">
            {[0.6, 0.8].map((mult) => (
              <button
                key={mult}
                type="button"
                onClick={() => onUpdateSetting({ bpm: clampBpm(setting.bpm * mult) })}
                className="px-2 py-1 rounded-md bg-slate-900/70 text-[11px] text-slate-300 hover:bg-slate-700"
              >
                ×{Math.round(mult * 100)}%
              </button>
            ))}
            <button
              type="button"
              onClick={() => onUpdateSetting({ bpm: 90 })}
              className="px-2 py-1 rounded-md bg-slate-900/70 text-[11px] text-slate-300 hover:bg-slate-700"
            >
              重置 90
            </button>
          </div>
          <button
            type="button"
            onClick={onTapTempo}
            className="px-2.5 py-1 rounded-md bg-amber-500/20 border border-amber-500/40 text-amber-200 text-[11px] font-medium hover:bg-amber-500/30"
          >
            连点测速 Tap
          </button>
        </div>
      </div>

      {/* Time signature & Count-in */}
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <span className="text-[10px] text-slate-400">拍号</span>
          <div className="grid grid-cols-4 gap-1">
            {TIME_SIGS.map((sig) => (
              <button
                key={sig.label}
                type="button"
                onClick={() => onUpdateSetting({ time_sig_num: sig.num, time_sig_den: sig.den })}
                className={`py-1 rounded-lg text-[11px] font-medium ${
                  setting.time_sig_num === sig.num && setting.time_sig_den === sig.den
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {sig.label}
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1">
          <span className="text-[10px] text-slate-400">预备拍</span>
          <div className="grid grid-cols-3 gap-1">
            {([0, 1, 2] as const).map((bars) => (
              <button
                key={bars}
                type="button"
                onClick={() => onUpdateSetting({ count_in_bars: bars })}
                className={`py-1 rounded-lg text-[11px] font-medium ${
                  setting.count_in_bars === bars
                    ? 'bg-emerald-500 text-slate-950'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                }`}
              >
                {bars === 0 ? '关' : `${bars}小节`}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Sound / Visual Mode */}
      <div className="space-y-1">
        <span className="text-[10px] text-slate-400 inline-flex items-center gap-1">
          {setting.metronome_mode === 'visual_only' ? (
            <VolumeX className="w-3 h-3" />
          ) : (
            <Volume2 className="w-3 h-3" />
          )}
          节拍提示模式（传统钢琴跟弹推荐「预备发声→视觉」）
        </span>
        <div className="grid grid-cols-3 gap-1">
          {MODE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              title={opt.hint}
              onClick={() => onUpdateSetting({ metronome_mode: opt.value })}
              className={`py-1.5 px-1 rounded-lg text-[10px] font-medium whitespace-nowrap ${
                setting.metronome_mode === opt.value
                  ? 'bg-sky-500 text-slate-950'
                  : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Bluetooth Pedal / Keyboard Shortcut Hint */}
      <div className="pt-2 border-t border-slate-800 flex items-center justify-between gap-2 text-[10px] text-slate-400">
        <span className="inline-flex items-center gap-1 min-w-0 truncate">
          <Keyboard className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          ←/→/PgUp/PgDn 翻页 · M 节拍器
        </span>
        <button
          type="button"
          onClick={onToggleSpaceMode}
          className="px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700 shrink-0"
        >
          空格: {spaceMode === 'next_page' ? '下一页' : '跟弹'}
        </button>
      </div>
    </div>
  );
};
