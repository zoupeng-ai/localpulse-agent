/**
 * LocalPulse Opt-In Local LLM Adapter (Ollama / llama.cpp OpenAI-compatible loopback endpoint).
 * Strictly enforces loopback-only URLs by default so personal signals never leave localhost.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function validateLocalEndpoint(baseUrl) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid local model endpoint URL: ${baseUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol for local model endpoint: ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Refused non-loopback endpoint "${parsed.hostname}" (LocalPulse local-first privacy guard).`
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function createOllamaSummarizer(options = {}) {
  const baseUrl = validateLocalEndpoint(options.baseUrl ?? 'http://127.0.0.1:11434/v1');
  const model = String(options.model ?? 'qwen2.5:7b');
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? 20000));

  return async function ollamaSummarize(job) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 120,
          messages: [
            {
              role: 'system',
              content:
                'You are LocalPulse, a concise local personal agent. Summarize the signal in 1 sentence and state the immediate next action.',
            },
            {
              role: 'user',
              content: `[${job.tier}] Source: ${job.source} | Sender: ${job.sender}\nTitle: ${job.title}\nBody: ${job.body}`,
            },
          ],
        }),
      });
      if (!res.ok) {
        throw new Error(`Local model HTTP ${res.status}`);
      }
      const data = await res.json();
      const text =
        data?.choices?.[0]?.message?.content?.trim() ||
        `[${job.tier}] ${job.title}`;
      const tokensUsed = Number(data?.usage?.total_tokens ?? job.estimatedTokens ?? 180);
      return {
        model,
        summary: text,
        recommendedAction:
          job.tier === 'P0' ? 'Immediate user notification' : 'Queue for focus break',
        tokensUsed,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
