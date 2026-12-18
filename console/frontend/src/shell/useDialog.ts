import { useLayoutEffect, useRef } from 'react'
import type { MouseEvent } from 'react'

export function useDialog(open: boolean) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current
    if (!node || !open) return
    if (!node.open) node.showModal()
    // Close before unmount so the browser can restore focus to the opener.
    return () => node.close()
  }, [open])
  return dialog
}

export function closeOnBackdrop(event: MouseEvent<HTMLDialogElement>, close = () => event.currentTarget.close()) {
  const dialog = event.currentTarget
  if (event.target !== dialog) return
  const { left, right, top, bottom } = dialog.getBoundingClientRect()
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) {
    close()
  }
}
