// Insurer slug derivation (RM2.1). The setup confirm card shows an insurer logo, and the app picks the logo by a stable lowercase
// kebab slug. The slug is derived from the registry insurer's public canonical name instead of a hand-kept id map: registry ids are
// opaque, belong to the reference service, and a map of them would drift or hold invented keys.
// Rule: NFKD, drop non-ASCII, lowercase, each run of characters outside [a-z0-9] becomes one "-", trim "-", cut to 60 characters,
// trim "-" again. An empty or non-string name gives null (the app then shows no logo); this never throws.

export const INSURER_SLUG_MAX_LENGTH = 60;

export function insurerSlugFor(canonicalName) {
  if (typeof canonicalName !== 'string') return null;
  const slug = canonicalName
    .normalize('NFKD')
    .replace(/[^\x00-\x7F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, INSURER_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug === '' ? null : slug;
}
