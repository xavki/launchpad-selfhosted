import { tr } from './i18n';
import { z } from 'zod';

export const loginSchema = z.strictObject({
  username: z
    .string()
    .trim()
    .min(1, { error: () => tr('Usuario obligatorio', 'Username is required') })
    .max(64),
  password: z
    .string()
    .min(1, { error: () => tr('Contraseña obligatoria', 'Password is required') })
    .max(256),
});

export type LoginInput = z.infer<typeof loginSchema>;

export interface SessionInfo {
  username: string;
}

export const ADMIN_PASSWORD_MIN_LENGTH = 12;
