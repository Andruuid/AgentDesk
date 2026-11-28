// pdfjs-dist ships no types for its worker module; pdfText.ts only hands
// `WorkerMessageHandler` to pdfjs (`globalThis.pdfjsWorker`, S-33).
declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}
