// Matching an MSME register entry (a registered legal name) to a client in the client master. No database access here.
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The client whose name starts the registered name ("Acme" for "Acme Solutions Private Limited"); the longest name wins.
    Short names (under 4 characters) and anything ambiguous are left for a person to match on the client master page. */
export function matchClientForEntity(legalName: string, clients: { id: number; name: string }[]): number | null {
  const legal = norm(legalName);
  const hits = clients.map((c) => ({ id: c.id, key: norm(c.name) })).filter((c) => c.key === legal || (c.key.length >= 4 && legal.startsWith(c.key))).sort((a, b) => b.key.length - a.key.length);
  return hits.length && (hits.length === 1 || hits[0].key.length > hits[1].key.length) ? hits[0].id : null;
}
