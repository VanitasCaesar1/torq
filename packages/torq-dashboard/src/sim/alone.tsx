// A whole page with nothing to show on a sim: a strip of what was there, a headline and at most one action.
import { useEffect, useRef, type ReactNode } from 'react'
import type { Small } from './memory'

function Frame({ picture }: { picture: Small | null }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (picture !== null) canvas.current?.getContext('2d')?.drawImage(picture.image, 0, 0, 108, 228)
  }, [picture])
  return <canvas ref={canvas} width={108} height={228} className={picture === null ? 'blank' : undefined} />
}

export function Alone({
  pictures,
  title,
  text,
  action,
}: {
  pictures: Small[]
  title: string
  text: string
  action?: ReactNode
}) {
  // The first, one from the middle and the last.
  const three = [pictures[0], pictures[Math.floor(pictures.length / 2)], pictures.at(-1)]
  // The page changed under the person, so the focus goes to what says why.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => heading.current?.focus(), [title])
  return (
    <main className="sim-alone">
      <div className="strip" aria-hidden="true">
        {three.map((picture, index) => (
          <Frame key={index} picture={picture ?? null} />
        ))}
      </div>
      <h1 ref={heading} tabIndex={-1}>
        {title}
      </h1>
      <p>{text}</p>
      {action ? <div className="action">{action}</div> : null}
    </main>
  )
}
