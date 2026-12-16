// The owner can open a public login page when a chat has no tab. Signed
// deep links, embedded credentials, fragments and search strings stay out
// of this relay. The worker also checks public destinations on the network.
export function signInPage(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 512) return;
  const input = value.trim();
  if (
    !/^(?:https:\/\/)?[a-z0-9.-]+\.[a-z0-9-]+(?:\/[a-z0-9._~/-]*)?$/i.test(
      input,
    )
  )
    return;
  try {
    const url = new URL(
      /^https:\/\//i.test(input) ? input : 'https://' + input,
    );
    if (url.href.length <= 512) return url.href;
  } catch {
    return;
  }
}
