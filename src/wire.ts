/** API dialect of a request, detected from the path the client called. */
export type Wire = 'anthropic-messages' | 'openai-responses' | 'openai-chat' | 'gemini-generate' | 'other';

/**
 * Gemini `generateContent`/`streamGenerateContent`: `/v1beta/models/<model>:<method>` with an API key, `/v1internal:<method>`
 * for Code Assist (Google sign-in), whose body wraps the same request in `request` (Gemini CLI 0.72.0).
 */
const GEMINI_GENERATE = /:(?:generateContent|streamGenerateContent)$/;

export function detectWire(pathname: string): Wire {
  const p = pathname.replace(/\/+$/, '');
  if (p.endsWith('/messages')) return 'anthropic-messages';
  if (p.endsWith('/responses')) return 'openai-responses';
  if (p.endsWith('/chat/completions')) return 'openai-chat';
  if (GEMINI_GENERATE.test(p)) return 'gemini-generate';
  return 'other';
}
