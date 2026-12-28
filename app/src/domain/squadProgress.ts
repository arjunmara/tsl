/** What a Squad still needs before it can be sent, worked out from the form itself (no stored percentage). */
type P = { id: string; eligibility: { documentType: string | null; documentNumber: string; scanName: string | null; verified: boolean } | null; photo: unknown }

/** An EMIS number needs no scan for now: the Organiser checks it by hand on the government website (0086). */
export const scanOptional = (documentType: string | null) => documentType === 'emis'

/** What counts as a document: type and number, plus a scan unless it is an EMIS number, verified or entered by an Organiser. submit_team asks it of a Team manager only (0086). */
export const hasDocument = (p: P, organiser = false) => {
  const e = p.eligibility
  return !!(e?.documentType && e.documentNumber && (scanOptional(e.documentType) || e.scanName || e.verified || organiser))
}

export function squadProgress<T extends P>(players: T[], min: number | null, max: number | null, organiser = false) {
  const noDocument = players.filter((p) => !hasDocument(p, organiser))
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
