import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

export interface Challenge {
  origin: string;
  publicKey: string;
  mode?: 'site';
}

// The gateway can reject a request before it reaches the browser worker.
// Leave the next action to the owner, even for a passive frame refresh.
export class SignInRateLimitError extends Error {}

export type SignInTarget = string | { automationId: string };

export async function signInRequest(
  conversationId: SignInTarget,
  operation:
    | 'prepareSignIn'
    | 'submitSignIn'
    | 'openPrivateSignIn'
    | 'preparePrivateSignIn'
    | 'privateSignIn',
  payload?: string,
) {
  const response = await fetchWithTimeout(
    '/api/chat/website-sign-in',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({
        ...(typeof conversationId === 'string'
          ? { conversationId }
          : conversationId),
        operation,
        ...(operation === 'openPrivateSignIn'
          ? { url: payload }
          : { ciphertext: payload }),
      }),
    },
    38000,
  );
  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    throw new SignInRateLimitError();
  }
  if (response.status === 422) {
    const { reason, origin } = await response.json();
    if (reason) return { reason, origin };
  }
  if ([401, 403].includes(response.status)) return { reason: 'unauthorized' };
  if (!response.ok) throw new Error();
  return response.json();
}

export function decodeBase64(data: string) {
  return Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
}

export async function encryptCommand(
  challenge: Challenge,
  label: string,
  payload: object,
) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(JSON.stringify(payload));
  try {
    // RSA-OAEP with a 3072-bit key and SHA-256 holds 318 bytes.
    if (bytes.length > 318) throw new RangeError();
    const key = await crypto.subtle.importKey(
      'spki',
      decodeBase64(challenge.publicKey),
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    );
    const encrypted = await crypto.subtle.encrypt(
      { name: 'RSA-OAEP', label: encoder.encode(label + challenge.origin) },
      key,
      bytes,
    );
    return btoa(String.fromCharCode(...new Uint8Array(encrypted)));
  } finally {
    bytes.fill(0);
  }
}
