import { describe, expect, it } from 'vitest';
import { ZOOM_DEFAULT, type ViewStateApi, clampZoom, readZoom, stepZoom, writeZoom } from './zoom';

const api = (initial: unknown): ViewStateApi & { state: unknown } => {
  const a = {
    state: initial,
    getState: () => a.state,
    setState: (s: unknown) => {
      a.state = s;
    },
  };
  return a;
};

describe('board zoom', () => {
  it('clamps to 50..100 in steps of 10; junk gives the default', () => {
    expect([clampZoom(73), clampZoom(10), clampZoom(250), clampZoom('80'), clampZoom(NaN)]).toEqual([
      70,
      50,
      100,
      ZOOM_DEFAULT,
      ZOOM_DEFAULT,
    ]);
    expect([stepZoom(100, 1), stepZoom(100, -3), stepZoom(50, -1)]).toEqual([100, 90, 50]);
  });

  it('reads and writes the zoom in the webview state, keeping other fields', () => {
    expect(readZoom(undefined)).toBe(ZOOM_DEFAULT);
    expect(readZoom(api(undefined))).toBe(ZOOM_DEFAULT);
    expect(readZoom(api({ zoom: 'big' }))).toBe(ZOOM_DEFAULT);
    const a = api({ other: 1 });
    writeZoom(a, 64);
    expect(a.state).toEqual({ other: 1, zoom: 60 });
    expect(readZoom(a)).toBe(60);
    expect(() => writeZoom(undefined, 50)).not.toThrow();
  });
});
