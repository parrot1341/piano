import React from 'react';
import { usePomodoroStore } from '../store/usePomodoroStore';

export const SettingsPage: React.FC = () => {
  const { settings, updateSettings } = usePomodoroStore();

  return (
    <div className="max-w-2xl mx-auto px-4 py-8">
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-gray-800 mb-2">设置</h1>
        <p className="text-gray-500">自定义你的番茄钟体验</p>
      </div>

      <div className="space-y-6">
        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <h2 className="text-lg font-semibold text-gray-800 mb-6">时间设置</h2>
          <div className="space-y-6">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">专注时间（分钟）</label>
              <input
                type="number"
                value={settings.workDuration / 60}
                onChange={(e) => updateSettings({ workDuration: parseInt(e.target.value) * 60 })}
                className="w-full px-4 py-2 rounded-lg border border-gray-200 focus:ring-2 focus:ring-red-200 focus:border-red-400 focus:outline-none"
                min="1"
                max="60"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">短休息（分钟）</label>
              <input
                type="number"
                value={settings.shortBreak / 60}
                onChange={(e) => updateSettings({ shortBreak: parseInt(e.target.value) * 60 })}
                className="w-full px-4 py-2 rounded-lg border border-gray-200 focus:ring-2 focus:ring-emerald-200 focus:border-emerald-400 focus:outline-none"
                min="1"
                max="30"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">长休息（分钟）</label>
              <input
                type="number"
                value={settings.longBreak / 60}
                onChange={(e) => updateSettings({ longBreak: parseInt(e.target.value) * 60 })}
                className="w-full px-4 py-2 rounded-lg border border-gray-200 focus:ring-2 focus:ring-blue-200 focus:border-blue-400 focus:outline-none"
                min="1"
                max="60"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">长休息间隔（次）</label>
              <input
                type="number"
                value={settings.longBreakInterval}
                onChange={(e) => updateSettings({ longBreakInterval: parseInt(e.target.value) })}
                className="w-full px-4 py-2 rounded-lg border border-gray-200 focus:ring-2 focus:ring-purple-200 focus:border-purple-400 focus:outline-none"
                min="1"
                max="10"
              />
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <h2 className="text-lg font-semibold text-gray-800 mb-6">通知设置</h2>
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-gray-700">声音提醒</p>
                <p className="text-sm text-gray-400">完成时播放提示音</p>
              </div>
              <button
                onClick={() => updateSettings({ soundEnabled: !settings.soundEnabled })}
                className={`w-12 h-6 rounded-full transition-colors ${settings.soundEnabled ? 'bg-red-500' : 'bg-gray-200'}`}
              >
                <div
                  className={`w-5 h-5 rounded-full bg-white shadow-sm transition-transform ${settings.soundEnabled ? 'translate-x-6' : 'translate-x-0.5'}`}
                ></div>
              </button>
            </div>
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-gray-700">浏览器通知</p>
                <p className="text-sm text-gray-400">显示桌面通知</p>
              </div>
              <button
                onClick={() => updateSettings({ notificationEnabled: !settings.notificationEnabled })}
                className={`w-12 h-6 rounded-full transition-colors ${settings.notificationEnabled ? 'bg-red-500' : 'bg-gray-200'}`}
              >
                <div
                  className={`w-5 h-5 rounded-full bg-white shadow-sm transition-transform ${settings.notificationEnabled ? 'translate-x-6' : 'translate-x-0.5'}`}
                ></div>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
