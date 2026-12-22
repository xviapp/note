// Session-local counters only. Never persist file identifiers or reading history.
let reads = 0,
  hits = 0,
  requests = 0,
  bytes = 0;
export function bookRead(hit: boolean) {
  reads++;
  if (hit) hits++;
}
export function bookDownload(size: number) {
  requests++;
  bytes += size;
}
export function bookMetrics() {
  return { reads, hits, requests, bytes };
}
export function resetBookMetrics() {
  reads = hits = requests = bytes = 0;
}
