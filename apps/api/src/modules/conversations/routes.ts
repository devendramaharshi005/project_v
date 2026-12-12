import { Router } from 'express';
import { askQuestionSchema, createConversationSchema, paginationSchema } from '@di/shared';
import { parseId } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import { askLimiter } from '../../middleware/rate-limit.js';
import { askQuestion, createConversation, deleteConversation, listConversations, listMessages } from './service.js';

export const conversationsRouter = Router();
conversationsRouter.use(requireAuth);

conversationsRouter.post('/', async (req, res) => {
  const { title } = createConversationSchema.parse(req.body ?? {});
  res.status(201).json({ conversation: await createConversation(req.user!.id, title) });
});

conversationsRouter.get('/', async (req, res) => {
  const { limit, offset } = paginationSchema.parse(req.query);
  res.json({ conversations: await listConversations(req.user!.id, limit, offset), limit, offset });
});

conversationsRouter.get('/:id/messages', async (req, res) => {
  res.json({ messages: await listMessages(req.user!.id, parseId(req.params.id, 'Conversation')) });
});

conversationsRouter.post('/:id/messages', askLimiter, async (req, res) => {
  const id = parseId(req.params.id, 'Conversation');
  const input = askQuestionSchema.parse(req.body);
  res.status(201).json(await askQuestion(req.user!.id, id, input, req.requestId));
});

conversationsRouter.delete('/:id', async (req, res) => {
  await deleteConversation(req.user!.id, parseId(req.params.id, 'Conversation'));
  res.status(204).end();
});
