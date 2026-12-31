/** Loading skeleton shown while plans are fetched on the pricing page. */
export default function PricingLoading() {
  return (
    <main className="mx-auto grid max-w-6xl gap-14 px-4 py-14" aria-busy="true">
      <header>
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">Pricing</h1>
        <p className="mt-3 max-w-xl text-lg text-muted-foreground">Prices are for the whole workspace, not per person, and include GST.</p>
      </header>
      <p role="status" className="text-sm text-muted-foreground">Loading prices…</p>
    </main>
  );
}
