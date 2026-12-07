/** Contact email is optional for an empty setup, but a supplied address must
 * be usable. The displayed owner profile is never an authentication identity. */
export function companyProfileError(profile: { companyName?: string; email?: string }): string | null {
  if (profile.companyName !== undefined && !profile.companyName.trim()) return "Enter a company name before saving the profile.";
  const email = profile.email?.trim();
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(email))) return "Enter a valid company contact email, or leave it blank.";
  return null;
}
