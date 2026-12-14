import { z } from 'zod';

export const RequestMagicLinkSchema = z.object({
  email: z.email(),
});

export type RequestMagicLink = z.infer<typeof RequestMagicLinkSchema>;

export const VerifyMagicLinkSchema = z.object({
  token: z.string().min(1),
});

export type VerifyMagicLink = z.infer<typeof VerifyMagicLinkSchema>;

export const MeResponseSchema = z.object({
  id: z.string(),
  email: z.email(),
  role: z.enum(['MEMBER', 'ADMIN']),
});

export type MeResponse = z.infer<typeof MeResponseSchema>;
