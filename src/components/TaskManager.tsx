import React, { useState } from 'react';
import { Plus, Trash2, Check, Circle } from 'lucide-react';
import { usePomodoroStore, Task } from '../store/usePomodoroStore';
import { clsx } from 'clsx';

export const TaskManager: React.FC = () => {
  const {
    tasks, currentTaskId, addTask, toggleTask, deleteTask, setCurrentTask } = usePomodoroStore();
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [showAddTask, setShowAddTask] = useState(false);

  const handleAddTask = (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (title) {
      addTask(title);
    }
    setNewTaskTitle('');
    setShowAddTask(false);
  };

  const activeTasks = tasks.filter((t) => !t.completed);
  const completedTasks = tasks.filter((t) => t.completed);

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-lg font-semibold text-gray-800">任务</h2>
        <button
          onClick={() => setShowAddTask(!showAddTask)}
          className="flex items-center space-x-2 text-sm text-red-500 hover:text-red-600 font-medium transition-colors"
        >
          <Plus size={18} />
          <span>添加任务</span>
        </button>
      </div>

      {showAddTask && (
        <form onSubmit={handleAddTask} className="mb-6 p-4 bg-gray-50 rounded-xl mb-6">
          <input
            type="text"
            value={newTaskTitle}
            onChange={(e) => setNewTaskTitle(e.target.value)}
            placeholder="输入任务标题..."
            className="w-full px-4 py-2 rounded-lg border border-gray-200 focus:ring-2 focus:ring-red-200 focus:border-red-400 focus:outline-none transition-all"
            autoFocus
          />
          <div className="flex justify-end space-x-3 mt-3">
            <button
              type="button"
              onClick={() => setShowAddTask(false)}
              className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700 transition-colors"
            >
              取消
            </button>
            <button
              type="submit"
              className="px-4 py-2 text-sm bg-red-500 text-white rounded-lg hover:bg-red-600 transition-colors"
            >
              添加
            </button>
          </div>
        </form>
      )}

      <div className="space-y-3">
        {activeTasks.length === 0 && !showAddTask && (
          <div className="text-center py-8 text-gray-400">
            <p>暂无任务，点击上方添加</p>
          </div>
        )}
        
        {activeTasks.map((task) => (
          <TaskItem
            key={task.id}
            task={task}
            isActive={currentTaskId === task.id}
            onToggle={() => toggleTask(task.id)}
            onDelete={() => deleteTask(task.id)}
            onSelect={() => setCurrentTask(currentTaskId === task.id ? null : task.id)}
          />
        ))}
      </div>

      {completedTasks.length > 0 && (
        <div className="mt-8 pt-6 border-t border-gray-100">
          <h3 className="text-sm font-medium text-gray-400 mb-4">已完成</h3>
          <div className="space-y-3">
            {completedTasks.map((task) => (
              <TaskItem
                key={task.id}
                task={task}
                isActive={false}
                onToggle={() => toggleTask(task.id)}
                onDelete={() => deleteTask(task.id)}
                onSelect={() => {}}
                isCompleted
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

interface TaskItemProps {
  task: Task;
  isActive: boolean;
  onToggle: () => void;
  onDelete: () => void;
  onSelect: () => void;
  isCompleted?: boolean;
}

const TaskItem: React.FC<TaskItemProps> = ({
  task,
  isActive,
  onToggle,
  onDelete,
  onSelect,
  isCompleted = false,
}) => {
  return (
    <div
      onClick={onSelect}
      className={clsx(
        'flex items-center justify-between p-4 rounded-xl cursor-pointer transition-all',
        isActive
          ? 'bg-red-50 border border-red-200'
          : 'bg-gray-50 border border-transparent hover:bg-gray-100',
        isCompleted && 'opacity-60'
      )}
    >
      <div className="flex items-center space-x-4">
        <button
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
        className="focus:outline-none"
      >
        {task.completed ? (
          <Check className="w-5 h-5 text-emerald-500" />
        ) : (
          <Circle className="w-5 h-5 text-gray-300 hover:text-gray-400" />
        )}
      </button>
        <div>
          <p className={clsx(
            'font-medium',
            task.completed ? 'text-gray-400 line-through' : 'text-gray-700'
          )}>
            {task.title}
          </p>
          <p className="text-xs text-gray-400 mt-1">
            {task.pomodorosCompleted} / {task.pomodorosEstimated}
          </p>
        </div>
      </div>
      <button
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
};
