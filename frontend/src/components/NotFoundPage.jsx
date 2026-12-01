export function NotFoundPage() {
  return (
    <main className="not-found-viewport">
      <section className="not-found-card" aria-labelledby="not-found-heading">
        <div className="not-found-badge">TapMe</div>
        <p className="not-found-code" aria-hidden="true">404</p>
        <h1 id="not-found-heading" className="not-found-title">
          Page not found
        </h1>
        <p className="not-found-message">
          The requested page does not exist or may have been moved.
        </p>
      </section>
    </main>
  )
}
