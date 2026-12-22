import { KitDot } from './KitDot'

/** A Team's logo, or its kit dot while it has none. Decorative: the Team's name always stands beside it. */
export const TeamMark = ({ src, colour }: { src: string | null; colour: string | null }) =>
  src ? <img className="team-logo" src={src} alt="" loading="lazy" /> : <KitDot colour={colour} />
