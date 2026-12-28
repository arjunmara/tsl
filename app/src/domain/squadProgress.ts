/** What a Squad still needs before it can be sent, worked out from the form itself (no stored percentage). */
type P = { id: string; eligibility: { documentType: string | null; documentNumber: string; scanName: string | null; verified: boolean } | null; photo: unknown }

/** What counts as a document: its type and number. The scan is optional: the Organiser checks numbers by hand (0086, as submit_team). */
export const hasDocument = ({ eligibility: e }: P) => !!(e?.documentType && e.documentNumber)

export function squadProgress<T extends P>(players: T[], min: number | null, max: number | null) {
  const noDocument = players.filter((p) => !hasDocument(p))
  return {
    count: players.length,
    min, max,
    short: min !== null && players.length < min ? min - players.length : 0,
    over: max !== null && players.length > max ? players.length - max : 0,
    documents: players.length - noDocument.length,
    photos: players.filter((p) => p.photo).length,
    noDocument,
  }
}
