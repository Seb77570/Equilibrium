// Equilibrium's logo, inline so it stays crisp at any size and needs no asset
// request. Same drawing as src-tauri/icons/source/equilibrium-logo.svg; the
// app icon uses app-icon.svg next to it, a tighter crop for the taskbar.
export default function AppLogo({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 691.04 691.04" className={className} role="img" aria-label="Equilibrium">
      <rect width="691.04" height="691.04" fill="#242A33" />
      <path fill="#29A3DC" d="M303.16 377.47h146.93c0-35.28-28.6-63.89-63.89-63.89h-83.04z" />
      <path fill="#006AA2" d="M271.22 458.95H483.72V522.84H207.33V168.21H483.72V232.1H271.22Z" />
    </svg>
  );
}
