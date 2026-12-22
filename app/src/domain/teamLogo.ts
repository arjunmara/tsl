import { supabase } from './supabase'

/** The public bucket for Team logos: <tournament_id>/<team_id>/<uuid>.webp (FT-17). */
export const teamLogoBucket = 'team-logos'
/** The public URL of a Team's logo, or null when it has none. */
export const teamLogoUrl = (path: string | null | undefined) => (path ? supabase.storage.from(teamLogoBucket).getPublicUrl(path).data.publicUrl : null)
