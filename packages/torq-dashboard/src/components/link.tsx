import { useRouter } from '@tanstack/react-router'
import type { ComponentProps, MouseEvent } from 'react'

/**
 * A real `<a href>`, so middle-click, Cmd-click and "copy link" work. A plain left click goes through the router and
 * doesn't reload the page. Routes are plain strings until the screens that own them ship.
 */
export function Link({ href, onClick, ...props }: ComponentProps<'a'> & { href: string }) {
  const router = useRouter()
  const go = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    const external = /^(https?:)?\/\//.test(href)
    if (
      event.defaultPrevented ||
      external ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      props.target === '_blank'
    )
      return
    event.preventDefault()
    void router.navigate({ to: href as never })
  }
  return <a href={href} onClick={go} {...props} />
}

/** A link inside a sentence: underlined, so it doesn't rely on its colour alone (WCAG 1.4.1). */
export const inlineLink = 'text-link underline decoration-1 underline-offset-[3px]'
