import { createContext, useContext, ReactNode, useState, useEffect } from 'react';

export interface ImportProgress {
  id: string;
  action?: 'recover';
  contentId?: string;
  fileName: string;
  progress: number;
  status: 'importing' | 'done' | 'error';
  totalFiles: number;
  currentFileIndex: number;
  message?: string;
}

interface ImportContextType {
  imports: Record<string, ImportProgress>;
}

const ImportContext = createContext<ImportContextType | undefined>(undefined);

export function ImportProvider({ children }: { children: ReactNode }) {
  const [imports, setImports] = useState<Record<string, ImportProgress>>({});

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const handleWebSocketMessage = (event: CustomEvent<any>) => {
      const data = event.detail;

      if (data.method === 'ActiveImports') {
        const active: ImportProgress[] = data.content;
        setImports((prev) => ({
          ...Object.fromEntries(
            Object.entries(prev).filter(([, job]) => job.status !== 'importing'),
          ),
          ...Object.fromEntries(active.map((job) => [job.id, job])),
        }));
        return;
      }
      if (data.method !== 'ImportProgress') return;
      const item: ImportProgress = data.content;
      const { id, status } = item;
      setImports((prev) => ({ ...prev, [id]: item }));
      if (status === 'done' || status === 'error') {
        const timer = setTimeout(
          () => {
            timers.delete(timer);
            setImports((prev) => {
              if (prev[id] !== item) return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
          },
          status === 'error' ? 10000 : 3000,
        );
        timers.add(timer);
      }
    };

    window.addEventListener('websocket-message', handleWebSocketMessage as EventListener);

    return () => {
      timers.forEach(clearTimeout);
      window.removeEventListener('websocket-message', handleWebSocketMessage as EventListener);
    };
  }, []);

  return <ImportContext.Provider value={{ imports }}>{children}</ImportContext.Provider>;
}

export function useImports() {
  const context = useContext(ImportContext);
  if (!context) {
    throw new Error('useImports must be used within an ImportProvider');
  }
  return context;
}
