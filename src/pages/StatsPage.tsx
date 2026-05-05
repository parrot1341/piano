import React from 'react';
import { usePomodoroStore } from '../store/usePomodoroStore';
import { Trophy, Clock, TrendingUp } from 'lucide-react';

export const StatsPage: React.FC = () => {
  const { getDailyStats, getWeeklyStats, history } = usePomodoroStore();
  const dailyStats = getDailyStats();
  const weeklyStats = getWeeklyStats();

  const totalFocusTime = history
    .filter(r => r.mode === 'focus')
    .reduce((acc, r) => acc + r.duration, 0);
  
  const totalHours = Math.round(totalFocusTime / 3600);
  const totalFocusPomodoros = history.filter(r => r.mode === 'focus').length;
  const maxCount = Math.max(...weeklyStats.map(d => d.count), 1);

  return (
    <div className="max-w-4xl mx-auto px-4 py-8">
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-gray-800 mb-2">统计</h1>
        <p className="text-gray-500">查看你的番茄钟使用情况</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <div className="flex items-center space-x-4">
            <div className="p-3 bg-red-100 rounded-xl">
              <Trophy className="w-8 h-8 text-red-500" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">今日完成</p>
              <p className="text-2xl font-bold text-gray-800">{dailyStats.focus}</p>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <div className="flex items-center space-x-4">
            <div className="p-3 bg-emerald-100 rounded-xl">
              <Clock className="w-8 h-8 text-emerald-500" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">总专注时间</p>
              <p className="text-2xl font-bold text-gray-800">{totalHours}小时</p>
            </div>
          </div>
        </div>

        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <div className="flex items-center space-x-4">
            <div className="p-3 bg-blue-100 rounded-xl">
              <TrendingUp className="w-8 h-8 text-blue-500" />
            </div>
            <div>
              <p className="text-sm font-medium text-gray-500">总完成</p>
              <p className="text-2xl font-bold text-gray-800">{totalFocusPomodoros}</p>
            </div>
          </div>
        </div>
      </div>

      <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100 mb-8">
        <h2 className="text-lg font-semibold text-gray-800 mb-6">本周统计</h2>
        <div className="h-64">
          <div className="flex items-end justify-between h-48 px-4">
            {weeklyStats.map((day, index) => (
              <div key={index} className="flex flex-col items-center space-y-2">
                <div className="flex-1 flex flex-col justify-end">
                  <div
                    className="w-12 bg-gradient-to-t from-red-400 to-red-200 rounded-t-lg transition-all hover:from-red-500 hover:to-red-300"
                    style={{
                      height: `${Math.max((day.count / maxCount) * 160, 8)}px`
                    }}
                  ></div>
                </div>
                <span className="text-xs text-gray-500">{day.date}</span>
                <span className="text-sm font-medium text-gray-700">{day.count}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-white rounded-2xl p-6 shadow-sm border border-gray-100">
          <h3 className="text-lg font-semibold text-gray-800 mb-4">今日详情</h3>
          <div className="space-y-3">
            <div className="flex items-center justify-between py-2 border-b border-gray-100">
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-red-400"></div>
                <span className="text-gray-600">专注时间</span>
              </div>
              <span className="font-medium text-gray-800">{dailyStats.focus}次</span>
            </div>
            <div className="flex items-center justify-between py-2 border-b border-gray-100">
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-emerald-400"></div>
                <span className="text-gray-600">短休息</span>
              </div>
              <span className="font-medium text-gray-800">{dailyStats.shortBreak}次</span>
            </div>
            <div className="flex items-center justify-between py-2">
              <div className="flex items-center space-x-3">
                <div className="w-3 h-3 rounded-full bg-blue-400"></div>
                <span className="text-gray-600">长休息</span>
              </div>
              <span className="font-medium text-gray-800">{dailyStats.longBreak}次</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
