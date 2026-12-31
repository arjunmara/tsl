/**
 * The pictures of the photo looks (Looks.tsx): a cut-out photo of a Gulmi landmark printed in two flat colours (a silhouette and an ink plate, both CSS masks)
 * between flat shapes. Every colour is a custom property from paint(), so the print follows the Tournament. Drawn on the 1080x1350 canvas.
 */
const wedge = (cx: number, cy: number, r: number, n: number) => Array.from({ length: n }, (_, i) => {
  const at = (k: number) => `${(cx + r * Math.cos((k * Math.PI) / n)).toFixed(0)} ${(cy + r * Math.sin((k * Math.PI) / n)).toFixed(0)}`
  return `M${cx} ${cy}L${at(i * 2)}L${at(i * 2 + 1)}Z`
}).join('')
const RAYS = wedge(560, 640, 1500, 40)

/** The Yagyashala's stepped roof, k times its size. */
const ROOF = [[0, -330], [14, -290], [26, -268], [130, -226], [150, -196], [150, -172], [340, -106], [340, -78], [560, 0], [560, 420]] as const
const roof = (k: number, dy: number) => `M${[...ROOF, ...ROOF.slice(1).reverse().map(([x, y]) => [-x, y] as const)].map(([x, y]) => `${540 + x * k} ${(690 + y * k + dy).toFixed(0)}`).join('L')}Z`

const flagY = (i: number) => 236 + 70 * Math.sin((i / 18) * Math.PI)
const flag = (i: number) => `M${i * 60 + 6} ${flagY(i + 0.1).toFixed(0)}L${i * 60 + 54} ${flagY(i + 0.9).toFixed(0)}L${i * 60 + 52} ${(flagY(i + 0.9) + 50).toFixed(0)}L${i * 60 + 8} ${(flagY(i + 0.1) + 50).toFixed(0)}Z`

const SHAPES: Record<string, React.ReactNode> = {
  salai: <><path className="art-ray" d="M-1100-700H2200V1350H-1100Z" /><path className="art-ac" d={RAYS} /><circle className="art-card" cx="560" cy="640" r="318" /><circle className="art-red" cx="560" cy="640" r="292" /></>,
  mandir: <><path className="art-r1" d={roof(1.5, 30)} /><path className="art-r2" d={roof(1.3, 20)} /><path className="art-r3" d={roof(1.13, 10)} /><path className="art-ac" d={roof(1, 0)} /></>,
  chhaya: <><circle className="art-s1" cx="640" cy="520" r="620" /><circle className="art-s2" cx="640" cy="520" r="480" /><circle className="art-s3" cx="640" cy="520" r="340" /></>,
}

export const PhotoArt = ({ look }: { look: string }) => (
  <div className="look-art">
    <div className="look-canvas">
      <svg viewBox="0 0 1080 1350" aria-hidden="true">{SHAPES[look]}</svg>
      <div className="look-print"><i className="look-sil" /><i className="look-ink" /></div>
      {look === 'mandir' && <svg className="look-flags" viewBox="0 0 1080 1350" aria-hidden="true">{Array.from({ length: 18 }, (_, i) => <path key={i} className={`art-f${i % 5}`} d={flag(i)} />)}</svg>}
      {look === 'chhaya' && <svg viewBox="0 0 1080 1350" aria-hidden="true"><path className="art-fg" d="M840 1080Q960 1052 1080 1068V1350H0V1110H840Z" /></svg>}
    </div>
  </div>
)
