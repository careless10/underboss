/** How a session's request is shown to a person. The phone app's copy: mobile/src/lib/requests.ts */

/** "Today 01:12", "Yesterday 23:51", "Sat 5 Dec, 18:10": the day too, so an old request never looks new. */
export function pastText(at: number, now = new Date()): string {
  const d = new Date(at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(now) - start(d)) / 86_400_000)
  if (days <= 0) return `Today ${time}`
  if (days === 1) return `Yesterday ${time}`
  return `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${d.getDate()} ${d.toLocaleDateString('en-GB', { month: 'short' })}, ${time}`
}

/** The line when the bridge sends none. */
export const plainLine = (tool: string) =>
  tool === 'Bash' ? 'Wants to run a command on the computer'
  : ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'Wants to change a file on the computer'
  : tool === 'WebFetch' ? 'Wants to open a web page'
  : 'Wants to use a tool on the computer'
