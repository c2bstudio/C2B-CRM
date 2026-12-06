/**
 * Request and response shapes shared by the API, the web app and the mobile
 * app. One definition validates input on the server and forms on the client.
 *
 * Uses zod/mini: the same validation as full Zod, but tree-shakable, so the
 * web app ships about 4 KB of validation code instead of about 33 KB (gzip).
 */
import * as z from 'zod/mini';

export const email = z.string().check(z.trim(), z.toLowerCase(), z.email('Enter a valid email address'), z.maxLength(254));
export const password = z.string().check(z.minLength(10, 'Use at least 10 characters'), z.maxLength(200));

export const signUpInput = z.object({
  name: z.string().check(z.trim(), z.minLength(1, 'Enter your name'), z.maxLength(120)),
  email,
  password,
  workspaceName: z.string().check(z.trim(), z.minLength(1, 'Enter your business or agency name'), z.maxLength(120)),
});
export type SignUpInput = z.infer<typeof signUpInput>;

export const signInInput = z.object({
  email,
  password: z.string().check(z.minLength(1, 'Enter your password'), z.maxLength(200)),
});
export type SignInInput = z.infer<typeof signInInput>;

export const role = z.enum(['owner', 'admin', 'member', 'viewer']);

export const me = z.object({
  user: z.object({ id: z.uuid(), email: z.string(), name: z.string() }),
  workspace: z.object({ id: z.uuid(), name: z.string(), slug: z.string() }),
  role,
});
export type Me = z.infer<typeof me>;

export const apiError = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
export type ApiError = z.infer<typeof apiError>;

/** What the API pipe and web forms need from a schema; satisfied by every Zod schema. */
export interface Validator<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> } };
}
