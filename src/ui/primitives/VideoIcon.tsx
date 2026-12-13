/**
 * Video plugin mark for the plugin manager and workspace entry: a film frame with a play triangle, so it reads as
 * video at 16 px and stays apart from the design and drawing marks.
 */
export function VideoIcon({ size = 24 }: { size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" style={{ display: "block", flexShrink: 0 }}>
    <rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.6" />
    <path d="M7 5v14M17 5v14" stroke="currentColor" strokeWidth="1.2" strokeDasharray="1.6 2" />
    <path d="M10.5 9.5v5l4-2.5z" fill="currentColor" />
  </svg>;
}
