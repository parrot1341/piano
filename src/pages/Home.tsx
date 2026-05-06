import { PomodoroTimer } from '@/components/PomodoroTimer';
import { TaskManager } from '@/components/TaskManager';

export default function Home() {
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 py-8">
      <div className="max-w-6xl mx-auto px-4">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <div className="flex flex-col items-center justify-center">
            <PomodoroTimer />
          </div>
          <div className="flex flex-col">
            <TaskManager />
          </div>
        </div>
      </div>
    </div>
  );
}