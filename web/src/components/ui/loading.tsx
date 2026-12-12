export function Loading({ label = 'Загрузка' }: { label?: string }) {
  return <div role="status" aria-label={label} className="loading-indicator" />
}
