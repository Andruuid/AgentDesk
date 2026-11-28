import { describe, expect, it } from 'vitest';
import { buildWebviewHtml, makeNonce } from './webviewHtml';

describe('buildWebviewHtml', () => {
  const html = buildWebviewHtml({
    cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
    scriptUri: 'https://file+.vscode-resource.vscode-cdn.net/dist/webview/chat.js',
    styleUri: 'https://file+.vscode-resource.vscode-cdn.net/dist/webview/chat.css',
    title: 'Chat',
    nonce: 'abc123',
  });
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';

  it("starts the CSP with default-src 'none' and allows scripts only by nonce", () => {
    expect(csp.startsWith("default-src 'none';")).toBe(true);
    expect(csp).toContain("script-src 'nonce-abc123'");
    expect(csp).toContain('style-src https://file+.vscode-resource.vscode-cdn.net');
    expect(csp).not.toMatch(/unsafe-(eval|inline)|wasm-unsafe-eval/);
  });

  it('gives every script tag the nonce', () => {
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBe(1);
    expect(scripts.every((s) => s.includes('nonce="abc123"'))).toBe(true);
    expect(html).not.toMatch(/\sstyle="/);
  });

  it('makes a fresh nonce each time', () => {
    expect(makeNonce()).toMatch(/^[0-9a-f]{32}$/);
    expect(makeNonce()).not.toBe(makeNonce());
  });
});
