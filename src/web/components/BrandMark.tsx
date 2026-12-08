export function BrandMark({ className = "size-5" }: { className?: string }) {
  return (
    <img
      className={className}
      src="/brand/symbol-compact.svg"
      alt=""
      width={22}
      height={22}
    />
  );
}
