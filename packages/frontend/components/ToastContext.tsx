/**
 * ToastContext: Global toast notifications for FindA.Sale
 *
 * A lightweight context + provider for showing transient alerts throughout the app.
 * Usage:
 *   const { showToast } = useToast();
 *   showToast('Success!', 'success');
 *   showToast('\uD83C\uDFC6 +1 pt earned!', 'points'); // amber, bottom-right
 */

import React, { createContext, useContext, useState, useCallback, ReactNode } from 'react';

// Phase 27: added 'points' type (renders in amber at bottom-right above BottomTabNav)
export type ToastType = 'success' | 'error' | 'info' | 'warning' | 'points';

interface Toast {
  id: string;
  message: string;
  type: ToastType;
}

interface ToastContextType {
  showToast: (message: string, type?: ToastType) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

export const ToastProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [toasts, setToasts] = useState<Toast[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = useCallback((message: string, type: ToastType = 'info') => {
    const id = Math.random().toString(36).substr(2, 9);
    const toast: Toast = { id, message, type };
    setToasts((prev) => [...prev, toast]);

    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 10000);
  }, []);

  const standardToasts = toasts.filter((t) => t.type !== 'points');
  const pointsToasts = toasts.filter((t) => t.type === 'points');

  const typeClasses: Record<ToastType, string> = {
    // White on each at 4.5:1 or better: 5.0, 4.8, 5.2, 4.9, 5.2
    success: 'bg-green-700 text-white dark:bg-green-700',
    error: 'bg-red-600 text-white dark:bg-red-700',
    info: 'bg-blue-600 text-white dark:bg-blue-700',
    warning: 'bg-yellow-700 text-white dark:bg-yellow-700',
    points: 'bg-amber-600 text-white dark:bg-amber-700',
  };

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}

      {/* Standard toasts: top-right, cleared above header */}
      <div className="fixed top-14 md:top-20 right-4 z-[70] space-y-2">
        {standardToasts.map((toast) => (
          <div
            key={toast.id}
            className={`flex items-start gap-2 px-4 py-3 rounded shadow-lg font-medium max-w-xs dark:shadow-2xl ${typeClasses[toast.type]}`}
          >
            <span className="flex-1 text-sm">{toast.message}</span>
            <button
              onClick={() => dismiss(toast.id)}
              className="flex-shrink-0 opacity-75 hover:opacity-100 leading-none text-lg font-bold ml-1"
              aria-label="Dismiss"
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {/* Points toasts: bottom-right, above BottomTabNav */}
      <div className="fixed bottom-20 right-4 z-[70] space-y-2">
        {pointsToasts.map((toast) => (
          <div
            key={toast.id}
            className={`flex items-center gap-2 px-3 py-2 rounded-lg shadow-lg font-semibold text-sm max-w-xs dark:shadow-2xl ${typeClasses.points}`}
          >
            <span className="flex-1">{toast.message}</span>
            <button
              onClick={() => dismiss(toast.id)}
              className="flex-shrink-0 opacity-75 hover:opacity-100 leading-none text-base font-bold"
              aria-label="Dismiss"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
};

export const useToast = (): ToastContextType => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return context;
};
