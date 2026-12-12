import type { RuntimeSettings } from '../api/client';

type Paperless = RuntimeSettings['paperless'];

function activeProfile(value: Paperless) {
  const archive = (value.active_archive || 'default').replace(/[A-Z]/g, (c) => c.toLowerCase());
  return value.archive_profiles?.find((profile) =>
    profile.enabled && profile.name.replace(/[A-Z]/g, (c) => c.toLowerCase()) === archive
  );
}

export function activePaperless(value: Paperless) {
  const profile = activeProfile(value);
  if (!profile) return value;
  if (profile.token_secret_id) return profile;
  try {
    if (new URL(profile.base_url).origin === new URL(value.base_url).origin) {
      return { ...profile, token_secret_id: value.token_secret_id };
    }
  } catch {
    // The URL can be incomplete during editing.
  }
  return profile;
}

export function editPaperlessUrl(value: Paperless, base_url: string): Partial<Paperless> {
  const active = activeProfile(value);
  if (!active) return { base_url };
  const mirrored = value.archive_profiles.length === 1 &&
    active.base_url === value.base_url &&
    (!active.token_secret_id || active.token_secret_id === value.token_secret_id);
  return {
    ...(mirrored ? { base_url } : {}),
    archive_profiles: value.archive_profiles.map((profile) => profile === active ? { ...profile, base_url } : profile)
  };
}
