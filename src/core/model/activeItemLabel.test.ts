import { describe, expect, it } from 'vitest';
import { NO_ACTIVE_ITEM_TEXT, activeItemColor, activeItemLabel, statusBarIcon } from './activeItemLabel';
import { defaultPhases } from './phases';

const phases = defaultPhases();
const project = {
  slug: 'shop-backend',
  name: 'Shop Backend',
  project: { name: 'Shop Backend', icon: 'cart', color: 'orange' },
};
const item = {
  id: 'shop-backend/SHOP-482-checkout',
  key: 'SHOP-482' as string | undefined,
  title: 'Checkout discount codes',
  phase: 'Implementation' as string | undefined, // an older default name: shown as Implementing
  archived: false,
  warning: undefined as string | undefined,
};

describe('activeItemLabel', () => {
  it('renders icon, project, key and phase in the project color', () => {
    const v = activeItemLabel(item.id, item, project as never, phases);
    expect(v.text).toBe('$(cart) Shop Backend › SHOP-482 · Implementing');
    expect(v.color).toEqual({ kind: 'theme', id: 'agentdesk.projectColor.orange' });
    expect(v.stale).toBe(false);
  });

  it('uses the title without a key and the configured phase name for hand-edited case', () => {
    const v = activeItemLabel(item.id, { ...item, key: undefined, phase: 'validating' }, project as never, phases);
    expect(v.text).toBe('$(cart) Shop Backend › Checkout discount codes · Validating');
  });

  it('keeps an unknown phase as written and shows "no phase" when missing', () => {
    expect(activeItemLabel(item.id, { ...item, phase: 'QA' }, project as never, phases).text).toMatch(/· QA$/);
    expect(activeItemLabel(item.id, { ...item, phase: undefined }, project as never, phases).text).toMatch(
      /· no phase$/,
    );
  });

  it('handles emoji, $(codicon) and missing icons', () => {
    expect(statusBarIcon('🛒')).toBe('🛒');
    expect(statusBarIcon('$(package)')).toBe('$(package)');
    expect(statusBarIcon(undefined)).toBe('$(project)');
  });

  it('maps palette names and hex colors; unknown is neutral', () => {
    expect(activeItemColor(' Blue ')).toEqual({ kind: 'theme', id: 'agentdesk.projectColor.blue' });
    expect(activeItemColor('#ff8800')).toEqual({ kind: 'hex', value: '#ff8800' });
    expect(activeItemColor('magenta')).toBeUndefined();
    expect(activeItemColor(undefined)).toBeUndefined();
  });

  it('shows no active item, and stale states for missing or archived items', () => {
    expect(activeItemLabel(undefined, undefined, undefined, phases)).toMatchObject({
      text: NO_ACTIVE_ITEM_TEXT,
      stale: false,
    });
    const missing = activeItemLabel(item.id, undefined, undefined, phases);
    expect(missing.stale).toBe(true);
    expect(missing.text).toBe('$(warning) SHOP-482-checkout (not found)');
    const archived = activeItemLabel(item.id, { ...item, archived: true }, project as never, phases);
    expect(archived).toMatchObject({
      stale: true,
      text: '$(archive) Shop Backend › SHOP-482 (archived)',
      color: undefined,
    });
  });

  it('falls back to the project slug when the project is missing', () => {
    expect(activeItemLabel(item.id, item, undefined, phases).text).toBe(
      '$(project) shop-backend › SHOP-482 · Implementing',
    );
  });
});
