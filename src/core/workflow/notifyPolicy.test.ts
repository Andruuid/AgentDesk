import { describe, expect, it } from 'vitest';
import { notifyReason, shouldNotify, type NotifyContext } from './notifyPolicy';

const hidden: NotifyContext = { panelFocused: false, settingEnabled: true, projectNotify: undefined };

describe('notifyReason', () => {
  it('names finished, needs-input and failed changes', () => {
    expect(notifyReason('running', 'idle', { type: 'done', reason: 'completed' })).toBe('finished');
    expect(notifyReason('running', 'needs-input')).toBe('needs-input');
    expect(notifyReason('needs-input', 'needs-input')).toBeUndefined();
    expect(notifyReason('running', 'error')).toBe('failed');
  });

  it('ignores a stop by the user and changes that are no turn end', () => {
    expect(notifyReason('running', 'idle', { type: 'done', reason: 'aborted' })).toBeUndefined();
    expect(notifyReason('idle', 'running')).toBeUndefined();
    expect(notifyReason('idle', 'done')).toBeUndefined();
    expect(notifyReason(undefined, 'idle')).toBeUndefined();
    expect(notifyReason('running', undefined)).toBeUndefined();
  });
});

describe('shouldNotify', () => {
  it('notifies for a hidden or unfocused panel', () => {
    expect(shouldNotify('finished', hidden)).toBe(true);
    expect(shouldNotify('needs-input', { ...hidden, projectNotify: true })).toBe(true);
  });

  it('stays quiet for a focused panel, the setting off or notify: false', () => {
    expect(shouldNotify('finished', { ...hidden, panelFocused: true })).toBe(false);
    expect(shouldNotify('finished', { ...hidden, settingEnabled: false })).toBe(false);
    expect(shouldNotify('needs-input', { ...hidden, projectNotify: false })).toBe(false);
    expect(shouldNotify(undefined, hidden)).toBe(false);
  });
});
