'use client';

import type { DocumentSummary, UploadCheckResponse, UploadResponse } from '@di/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

const IN_FLIGHT = new Set(['UPLOADED', 'PROCESSING', 'DELETING']);

export function useDocuments() {
  return useQuery({
    queryKey: ['documents'],
    queryFn: async () => (await api<{ documents: DocumentSummary[] }>('/documents')).documents,
    // Poll only while something is processing or being deleted.
    refetchInterval: (q) => (q.state.data?.some((d) => IN_FLIGHT.has(d.status)) ? 2000 : false),
  });
}

function useInvalidateAfterLifecycleChange() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['documents'] });
    // Answers may have become stale/removed.
    void qc.invalidateQueries({ queryKey: ['messages'] });
  };
}

export function useCheckUpload() {
  return useMutation({
    mutationFn: (files: File[]) => {
      const body = new FormData();
      for (const f of files) body.append('files', f);
      return api<UploadCheckResponse>('/documents/check', { method: 'POST', body });
    },
  });
}

export function useUpload() {
  const done = useInvalidateAfterLifecycleChange();
  return useMutation({
    mutationFn: (files: File[]) => {
      const body = new FormData();
      for (const f of files) body.append('files', f);
      return api<UploadResponse>('/documents', { method: 'POST', body });
    },
    onSettled: done,
  });
}

export function useReplace() {
  const done = useInvalidateAfterLifecycleChange();
  return useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) => {
      const body = new FormData();
      body.append('file', file);
      return api(`/documents/${id}/versions`, { method: 'POST', body });
    },
    onSettled: done,
  });
}

export function useRetry() {
  const done = useInvalidateAfterLifecycleChange();
  return useMutation({ mutationFn: (id: string) => api(`/documents/${id}/retry`, { method: 'POST' }), onSettled: done });
}

export function useDelete() {
  const done = useInvalidateAfterLifecycleChange();
  return useMutation({ mutationFn: (id: string) => api(`/documents/${id}`, { method: 'DELETE' }), onSettled: done });
}
