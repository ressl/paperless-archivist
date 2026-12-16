/** Paperless document IDs are positive, decimal, signed 32-bit integers. */
export function parseDocumentId(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const id = Number(trimmed);
  return id > 0 && id <= 2_147_483_647 ? id : null;
}
