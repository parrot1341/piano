import React, { useEffect } from 'react';
import { Play, Pause, RotateCcw, SkipForward } from 'lucide-react';
import { usePomodoroStore, TimerMode } from '../store/usePomodoroStore';
import { clsx } from 'clsx';

const modeLabels: Record<TimerMode, string> = {
  focus: '专注',
  shortBreak: '短休息',
  longBreak: '长休息',
};

const modeColors: Record<TimerMode, string> = {
  focus: 'text-red-500',
  shortBreak: 'text-emerald-500',
  longBreak: 'text-blue-500',
};

const modeBgColors: Record<TimerMode, string> = {
  focus: 'bg-red-100',
  shortBreak: 'bg-emerald-100',
  longBreak: 'bg-blue-100',
};

const modeBorderColors: Record<TimerMode, string> = {
  focus: 'border-red-200',
  shortBreak: 'border-emerald-200',
  longBreak: 'border-blue-200',
};

export const PomodoroTimer: React.FC = () => {
  const {
    mode,
    timeLeft,
    isRunning,
    settings,
    setMode,
    toggleTimer,
    resetTimer,
    skipTimer,
    tick,
  } = usePomodoroStore();

  useEffect(() => {
    let interval: number;
    if (isRunning) {
      interval = window.setInterval(tick, 1000);
    }
    return () => clearInterval(interval);
  }, [isRunning, tick]);

  const formatTime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  const getProgress = (): number => {
    let total: number;
    switch (mode) {
      case 'focus':
        total = settings.workDuration;
        break;
      case 'shortBreak':
        total = settings.shortBreak;
        break;
      case 'longBreak':
        total = settings.longBreak;
        break;
    }
    return ((total - timeLeft) / total) * 100;
  };

  const circumference = 2 * Math.PI * 80;
  const offset = circumference - (getProgress() / 100) * circumference;

  return (
    <div className="flex flex-col items-center space-y-8">
      <div className="flex space-x-4 bg-white rounded-full p-1 shadow-sm border border-gray-100">
        {(['focus', 'shortBreak', 'longBreak'] as TimerMode[]).map((m) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            className={clsx(
              'px-6 py-2 rounded-full text-sm font-medium transition-all',
              mode === m
                ? `${modeBgColors[m]} ${modeColors[m]} shadow-sm`
                : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
            )}
          >
            {modeLabels[m]}
          </button>
        ))}
      </div>

      <div className="relative">
        <svg className="w-64 h-64 transform -rotate-90" viewBox="0 0 200 200">
          <circle
            cx="100"
            cy="100"
            r="80"
            fill="none"
            stroke="#e5e7eb"
            strokeWidth="12"
          />
          <circle
            cx="100"
            cy="100"
            r="80"
            fill="none"
            stroke={mode === 'focus' ? '#ef4444' : mode === 'shortBreak' ? '#10b981' : '#3b82f6'}
            strokeWidth="12"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className="transition-all duration-1000 ease-out"
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className={clsx('text-6xl font-bold tracking-tight', modeColors[mode])}>
            {formatTime(timeLeft)}
          </span>
          <span className={clsx('mt-2 text-sm font-medium', modeColors[mode])}>
            {modeLabels[mode]}
          </span>
        </div>
      </div>

      <div className="flex space-x-4">
        <button
          onClick={resetTimer}
          className="p-3 rounded-full bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-800 transition-colors"
          title="重置"
        >
          <RotateCcw size={24} />
        </button>
        <button
          onClick={toggleTimer}
          className={clsx(
            'p-5 rounded-full shadow-lg transition-all hover:scale-105 active:scale-95',
            mode === 'focus'
              ? 'bg-red-500 text-white hover:bg-red-600'
              : mode === 'shortBreak'
              ? 'bg-emerald-500 text-white hover:bg-emerald-600'
              : 'bg-blue-500 text-white hover:bg-blue-600'
          )}
        >
          {isRunning ? <Pause size={32} fill="currentColor" /> : <Play size={32} fill="currentColor" />}
        </button>
        <button
          onClick={skipTimer}
          className="p-3 rounded-full bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-800 transition-colors"
          title="跳过"
        >
          <SkipForward size={24} />
        </button>
      </div>
    </div>
  );
};
