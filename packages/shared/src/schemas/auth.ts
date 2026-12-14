import { z } from 'zod';

export const RequestMagicLinkSchema = z.object({
  email: z.email(),
});

export type RequestMagicLink = z.infer<typeof RequestMagicLinkSchema>;

export const MeResponseSchema = z.object({
  id: z.string(),
  email: z.email(),
  role: z.enum(['MEMBER', 'ADMIN']),
});

export type MeResponse = z.infer<typeof MeResponseSchema>;
