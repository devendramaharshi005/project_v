import { useEffect, useState } from 'react';

const MAX_BYTES = 30 * 1024 * 1024;
const MAX_PAGES = 2000;

export function usePdfLimits(files: File[]) {
  const [counts, setCounts] = useState(() => new Map<File, number | null>());
  // Read one PDF at a time off the UI thread, skipping oversized files.
  const next = files.find((file) => file.size <= MAX_BYTES && !counts.has(file));
  useEffect(() => {
    setCounts((prev) => {
      if ([...prev.keys()].every((file) => files.includes(file))) return prev;
      return new Map([...prev].filter(([file]) => files.includes(file)));
    });
  }, [files]);

  useEffect(() => {
    if (!next) return;
    const worker = new Worker(new URL('./pdf-pages.worker.ts', import.meta.url));
    const finish = (pages: number | null) => {
      worker.terminate();
      setCounts((prev) => new Map(prev).set(next, pages));
    };
    worker.onmessage = (event: MessageEvent<number | null>) => finish(event.data);
    worker.onerror = () => finish(null);
    worker.postMessage(next);
    return () => worker.terminate();
  }, [next]);

  const errors = files.map((file) => {
    if (file.size > MAX_BYTES) return 'Exceeds the 30 MB size limit';
    const pages = counts.get(file);
    if (pages && pages > MAX_PAGES) return `${pages.toLocaleString('en-US')} pages (over the 2,000-page limit)`;
    return null;
  });
  return { errors, checking: Boolean(next), blocked: Boolean(next) || errors.some(Boolean) };
}
