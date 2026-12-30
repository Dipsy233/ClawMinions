import { useCallback, useEffect, useState } from 'react';

export function useToast() {
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);
  const showToast = useCallback((text: string, err = false) => setToast({ text, err }), []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(timer);
  }, [toast]);
  return { toast, showToast };
}
