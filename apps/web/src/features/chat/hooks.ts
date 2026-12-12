'use client';

import type { AskResponse, Conversation, Message } from '@di/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export function useConversations() {
  return useQuery({
    queryKey: ['conversations'],
    queryFn: async () => (await api<{ conversations: Conversation[] }>('/conversations?limit=30')).conversations,
  });
}

export function useMessages(conversationId: string | null) {
  return useQuery({
    queryKey: ['messages', conversationId],
    queryFn: async () => (await api<{ messages: Message[] }>(`/conversations/${conversationId}/messages`)).messages,
    enabled: !!conversationId,
  });
}

export function useAsk() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { conversationId: string | null; question: string; documentIds: string[] }) => {
      let id = input.conversationId;
      if (!id) id = (await api<{ conversation: Conversation }>('/conversations', { method: 'POST', json: {} })).conversation.id;
      const res = await api<AskResponse>(`/conversations/${id}/messages`, {
        method: 'POST',
        json: { question: input.question, documentIds: input.documentIds.length ? input.documentIds : undefined },
      });
      return { conversationId: id, res };
    },
    onSuccess: ({ conversationId, res }) => {
      qc.setQueryData<Message[]>(['messages', conversationId], (old = []) => [...old, res.userMessage, res.assistantMessage]);
      void qc.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}

export function useDeleteConversation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api(`/conversations/${id}`, { method: 'DELETE' }),
    onSuccess: (_d, id) => {
      qc.removeQueries({ queryKey: ['messages', id] });
      void qc.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
}
