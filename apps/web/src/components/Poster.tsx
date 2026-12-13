import { initials, placeholderColor } from '../lib/format';

/** A 2:3 poster, or initials on a stable colour when the Catalog has none. */
export function Poster({
  id,
  name,
  url,
  width,
}: {
  id: number;
  name: string;
  url: string | null;
  width: number;
}) {
  const size = { width, height: Math.round(width * 1.5) };
  if (url) {
    return <img className="poster" src={url} alt="" loading="lazy" style={size} />;
  }
  return (
    <span
      className="poster placeholder"
      aria-hidden="true"
      style={{ ...size, background: placeholderColor(id), fontSize: Math.max(12, width / 3.2) }}
    >
      {initials(name)}
    </span>
  );
}
