import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type TimerMode = 'focus' | 'shortBreak' | 'longBreak';

export interface Task {
  id: string;
  title: string;
  completed: boolean;
  pomodorosCompleted: number;
  pomodorosEstimated: number;
  createdAt: number;
}

export interface PomodoroRecord {
  id: string;
  taskId?: string;
  mode: TimerMode;
  duration: number;
  startTime: number;
  endTime: number;
}

export interface Settings {
  workDuration: number;
  shortBreak: number;
  longBreak: number;
  longBreakInterval: number;
  soundEnabled: boolean;
  notificationEnabled: boolean;
  theme: 'light' | 'dark';
}

interface PomodoroState {
  // Timer state
  mode: TimerMode;
  timeLeft: number;
  isRunning: boolean;
  pomodorosCompleted: number;
  currentTaskId: string | null;

  // Tasks state
  tasks: Task[];

  // History state
  history: PomodoroRecord[];

  // Settings state
  settings: Settings;

  // Actions
  setMode: (mode: TimerMode) => void;
  toggleTimer: () => void;
  resetTimer: () => void;
  skipTimer: () => void;
  tick: () => void;

  // Task actions
  addTask: (title: string, pomodorosEstimated?: number) => void;
  toggleTask: (taskId: string) => void;
  deleteTask: (taskId: string) => void;
  setCurrentTask: (taskId: string | null) => void;

  // Settings actions
  updateSettings: (settings: Partial<Settings>) => void;

  // Helper
  getDailyStats: () => { total: number; focus: number; shortBreak: number; longBreak: number };
  getWeeklyStats: () => { date: string; count: number }[];
}

const DEFAULT_SETTINGS: Settings = {
  workDuration: 25 * 60,
  shortBreak: 5 * 60,
  longBreak: 15 * 60,
  longBreakInterval: 4,
  soundEnabled: true,
  notificationEnabled: true,
  theme: 'light',
};

export const usePomodoroStore = create<PomodoroState>()(
  persist(
    (set, get) => ({
      mode: 'focus',
      timeLeft: DEFAULT_SETTINGS.workDuration,
      isRunning: false,
      pomodorosCompleted: 0,
      currentTaskId: null,

      tasks: [],
      history: [],
      settings: DEFAULT_SETTINGS,

      setMode: (mode) => {
        const { settings } = get();
        let duration: number;
        switch (mode) {
          case 'focus':
            duration = settings.workDuration;
            break;
          case 'shortBreak':
            duration = settings.shortBreak;
            break;
          case 'longBreak':
            duration = settings.longBreak;
            break;
        }
        set({ mode, timeLeft: duration, isRunning: false });
      },

      toggleTimer: () => set((state) => ({ isRunning: !state.isRunning })),

      resetTimer: () => {
        const { mode, settings } = get();
        let duration: number;
        switch (mode) {
          case 'focus':
            duration = settings.workDuration;
            break;
          case 'shortBreak':
            duration = settings.shortBreak;
            break;
          case 'longBreak':
            duration = settings.longBreak;
            break;
        }
        set({ timeLeft: duration, isRunning: false });
      },

      skipTimer: () => {
        const { mode, pomodorosCompleted, settings, currentTaskId, tasks } = get();

        const now = Date.now();
        let duration: number;
        switch (mode) {
          case 'focus':
            duration = settings.workDuration;
            break;
          case 'shortBreak':
            duration = settings.shortBreak;
            break;
          case 'longBreak':
            duration = settings.longBreak;
            break;
        }

        const newRecord: PomodoroRecord = {
          id: Math.random().toString(36).substr(2, 9),
          taskId: currentTaskId,
          mode,
          duration,
          startTime: now - duration * 1000,
          endTime: now,
        };

        const newPomodorosCompleted = mode === 'focus' ? pomodorosCompleted + 1 : pomodorosCompleted;

        const nextMode: TimerMode =
          mode === 'focus'
            ? newPomodorosCompleted % settings.longBreakInterval === 0
              ? 'longBreak'
              : 'shortBreak'
            : 'focus';

        let nextDuration: number;
        switch (nextMode) {
          case 'focus':
            nextDuration = settings.workDuration;
            break;
          case 'shortBreak':
            nextDuration = settings.shortBreak;
            break;
          case 'longBreak':
            nextDuration = settings.longBreak;
            break;
        }

        let updatedTasks = tasks;
        if (currentTaskId && mode === 'focus') {
          updatedTasks = tasks.map((task) =>
            task.id === currentTaskId
              ? { ...task, pomodorosCompleted: task.pomodorosCompleted + 1 }
              : task
          );
        }

        set({
          history: [...get().history, newRecord],
          pomodorosCompleted: newPomodorosCompleted,
          mode: nextMode,
          timeLeft: nextDuration,
          isRunning: false,
          tasks: updatedTasks,
        });
      },

      tick: () => {
        const { timeLeft, mode, pomodorosCompleted, settings, currentTaskId, tasks } = get();

        if (timeLeft <= 1) {
          const now = Date.now();
          let duration: number;
          switch (mode) {
            case 'focus':
              duration = settings.workDuration;
              break;
            case 'shortBreak':
              duration = settings.shortBreak;
              break;
            case 'longBreak':
              duration = settings.longBreak;
              break;
          }

          const newRecord: PomodoroRecord = {
            id: Math.random().toString(36).substr(2, 9),
            taskId: currentTaskId,
            mode,
            duration,
            startTime: now - duration * 1000,
            endTime: now,
          };

          const newPomodorosCompleted = mode === 'focus' ? pomodorosCompleted + 1 : pomodorosCompleted;

          const nextMode: TimerMode =
            mode === 'focus'
              ? newPomodorosCompleted % settings.longBreakInterval === 0
                ? 'longBreak'
                : 'shortBreak'
              : 'focus';

          let nextDuration: number;
          switch (nextMode) {
            case 'focus':
              nextDuration = settings.workDuration;
              break;
            case 'shortBreak':
              nextDuration = settings.shortBreak;
              break;
            case 'longBreak':
              nextDuration = settings.longBreak;
              break;
          }

          let updatedTasks = tasks;
          if (currentTaskId && mode === 'focus') {
            updatedTasks = tasks.map((task) =>
              task.id === currentTaskId
                ? { ...task, pomodorosCompleted: task.pomodorosCompleted + 1 }
                : task
            );
          }

          set({
            history: [...get().history, newRecord],
            pomodorosCompleted: newPomodorosCompleted,
            mode: nextMode,
            timeLeft: nextDuration,
            isRunning: false,
            tasks: updatedTasks,
          });
        } else {
          set({ timeLeft: timeLeft - 1 });
        }
      },

      addTask: (title, pomodorosEstimated = 1) => {
        const newTask: Task = {
          id: Math.random().toString(36).substr(2, 9),
          title,
          completed: false,
          pomodorosCompleted: 0,
          pomodorosEstimated,
          createdAt: Date.now(),
        };
        set((state) => ({ tasks: [...state.tasks, newTask] }));
      },

      toggleTask: (taskId) => {
        set((state) => ({
          tasks: state.tasks.map((task) =>
            task.id === taskId ? { ...task, completed: !task.completed } : task
          ),
        }));
      },

      deleteTask: (taskId) => {
        set((state) => ({
          tasks: state.tasks.filter((task) => task.id !== taskId),
          currentTaskId: state.currentTaskId === taskId ? null : state.currentTaskId,
        }));
      },

      setCurrentTask: (taskId) => set({ currentTaskId: taskId }),

      updateSettings: (newSettings) => {
        set((state) => {
          const updatedSettings = { ...state.settings, ...newSettings };
          if (state.mode === 'focus' && newSettings.workDuration && !state.isRunning) {
            return {
              settings: updatedSettings,
              timeLeft: newSettings.workDuration,
            };
          }
          return { settings: updatedSettings };
        });
      },

      getDailyStats: () => {
        const { history } = get();
        const today = new Date().setHours(0, 0, 0, 0);
        const todayRecords = history.filter(
          (record) => new Date(record.endTime).setHours(0, 0, 0, 0) === today
        );

        return {
          total: todayRecords.length,
          focus: todayRecords.filter((r) => r.mode === 'focus').length,
          shortBreak: todayRecords.filter((r) => r.mode === 'shortBreak').length,
          longBreak: todayRecords.filter((r) => r.mode === 'longBreak').length,
        };
      },

      getWeeklyStats: () => {
        const { history } = get();
        const weeklyData: { [key: string]: number } = {};
        const now = new Date();

        for (let i = 6; i >= 0; i--) {
          const date = new Date(now);
          date.setDate(date.getDate() - i);
          const dateStr = date.toLocaleDateString('zh-CN', { weekday: 'short' });
          weeklyData[dateStr] = 0;
        }

        history.forEach((record) => {
          const recordDate = new Date(record.endTime);
          const dateStr = recordDate.toLocaleDateString('zh-CN', { weekday: 'short' });
          if (weeklyData.hasOwnProperty(dateStr) && record.mode === 'focus') {
            weeklyData[dateStr]++;
          }
        });

        return Object.entries(weeklyData).map(([date, count]) => ({ date, count }));
      },
    }),
    {
      name: 'pomodoro-storage',
    }
  )
);
