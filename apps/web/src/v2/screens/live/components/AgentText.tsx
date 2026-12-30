// Agent-said text (ALY-259 AC-25, BR-04, D-44, D-55, NFR-01): START, PROGRESS and RESULT are the only server
// texts Live renders. The value is already the output of `agentText()` (invisible, control and bidi characters
// stripped, one line, at most 140 code points); here it is a React text node only (never markup, never a link,
// no `title`), styled apart from the fixed vocabulary (italic) and wrapping anywhere (`live-said`,
// live-static.css), so 140 unbroken characters wrap at 390 px.

export interface AgentTextProps {
  text: string
  className?: string
}

export function AgentText({ text, className }: AgentTextProps) {
  return (
    <span data-agent-said="" className={['live-said min-w-ay-0 italic', className].filter(Boolean).join(' ')}>
      {text}
    </span>
  )
}
