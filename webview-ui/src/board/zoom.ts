// Board zoom (percent of the normal size). Kept per user in the webview's own
// state (vscode.getState/setState), not in a setting. Pure helpers over the
// webview state API, so tests can pass a fake.

export const ZOOM_MIN = 50;
export const ZOOM_MAX = 100;
export const ZOOM_STEP = 10;
export const ZOOM_DEFAULT = 100;

/** Rounds to a step and clamps to [ZOOM_MIN, ZOOM_MAX]; anything not a number gives the default. */
export function clampZoom(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return ZOOM_DEFAULT;
  const stepped = Math.round(value / ZOOM_STEP) * ZOOM_STEP;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, stepped));
}

/** One step in or out (Ctrl/Cmd + wheel): `direction` > 0 zooms in. */
export function stepZoom(zoom: number, direction: number): number {
  return clampZoom(zoom + Math.sign(direction) * ZOOM_STEP);
}

/** The subset of the webview API the board's view state needs. */
export interface ViewStateApi {
  getState(): unknown;
  setState(state: unknown): void;
}

/** The stored zoom; the default when nothing (valid) is stored. */
export function readZoom(api: ViewStateApi | undefined): number {
  const state = api?.getState();
  if (state === null || typeof state !== 'object') return ZOOM_DEFAULT;
  return clampZoom((state as { zoom?: unknown }).zoom);
}

/** Stores the zoom, keeping any other fields of the webview state. */
export function writeZoom(api: ViewStateApi | undefined, zoom: number): void {
  if (!api) return;
  const state = api.getState();
  const base = state !== null && typeof state === 'object' && !Array.isArray(state) ? state : {};
  api.setState({ ...base, zoom: clampZoom(zoom) });
}
