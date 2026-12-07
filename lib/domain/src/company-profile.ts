/** Contact email is optional for an empty setup, but a supplied address must
 * be usable. The displayed owner profile is never an authentication identity. */
const reviewUrlMessage = "Enter a complete HTTPS customer review URL without sign-in credentials or spaces, or leave it blank.";
// WHATWG URL is provided by both supported runtimes (Node and the browser).
// Keep the shared domain package independent of the rest of the DOM types.
declare const URL: { new (input: string): { protocol: string; hostname: string; username: string; password: string } };

/** Validate locally; preserve the supplied destination rather than reconstructing
 * it or contacting a review provider. Empty means the feature is not configured. */
export function customerReviewUrlError(value?: string | null): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;
  if (candidate.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(candidate)) return reviewUrlMessage;
  const authority = /^https:\/\/([^/?#]+)/i.exec(candidate)?.[1];
  if (!authority || authority.includes("@")) return reviewUrlMessage;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return reviewUrlMessage;
  } catch { return reviewUrlMessage; }
  return null;
}

export function companyProfileError(profile: { companyName?: string; email?: string; customerReviewUrl?: string }): string | null {
  if (profile.companyName !== undefined && !profile.companyName.trim()) return "Enter a company name before saving the profile.";
  const email = profile.email?.trim();
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email))) return "Enter a valid company contact email, or leave it blank.";
  return customerReviewUrlError(profile.customerReviewUrl);
}
