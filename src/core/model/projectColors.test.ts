import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PALETTE } from '../vault/vaultConfig';
import { contributedColors, paletteHex, projectIcon, themeColorId } from './projectColors';

describe('projectColors', () => {
  it('maps palette names to theme color ids and hex', () => {
    expect(themeColorId('orange')).toBe('agentdesk.projectColor.orange');
    expect(themeColorId(' Orange ')).toBe('agentdesk.projectColor.orange');
    expect(themeColorId('magenta')).toBeUndefined();
    expect(themeColorId(undefined)).toBeUndefined();
    for (const c of PALETTE) expect(paletteHex(c)).toMatch(/^#[0-9A-F]{6}$/);
    expect(paletteHex('blue', 'light')).toBe('#0969DA');
  });

  it('package.json contributes exactly the palette colors', () => {
    const pkg = JSON.parse(readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
    expect(pkg.contributes.colors).toEqual(contributedColors());
  });

  it('shows codicons as icons and emoji as a label prefix', () => {
    expect(projectIcon('package')).toEqual({ codicon: 'package', prefix: undefined });
    expect(projectIcon('$(rocket)')).toEqual({ codicon: 'rocket', prefix: undefined });
    expect(projectIcon('🛒')).toEqual({ codicon: 'project', prefix: '🛒' });
    expect(projectIcon(undefined)).toEqual({ codicon: 'project', prefix: undefined });
    expect(projectIcon('  ')).toEqual({ codicon: 'project', prefix: undefined });
  });
});
