import { describe, expect, it } from 'vitest';
import { externalAgentPrompt, findClaudeAgentCommand } from './externalAgent';

describe('findClaudeAgentCommand (S-42)', () => {
  it('prefers the agent-host Claude type, sidebar first', () => {
    const found = findClaudeAgentCommand([
      'workbench.action.chat.open',
      'workbench.action.chat.openNewSessionEditor.agent-host-claude',
      'workbench.action.chat.openNewSessionSidebar.copilotcli',
      'workbench.action.chat.openNewSessionSidebar.agent-host-claude',
      'workbench.action.chat.openNewSessionSidebar.claude-code',
    ]);
    expect(found).toEqual({
      command: 'workbench.action.chat.openNewSessionSidebar.agent-host-claude',
      sessionType: 'agent-host-claude',
      position: 'sidebar',
    });
  });

  it('falls back to the editor command and to other Claude session types', () => {
    expect(findClaudeAgentCommand(['workbench.action.chat.openNewSessionEditor.agent-host-claude'])?.position).toBe(
      'editor',
    );
    expect(findClaudeAgentCommand(['workbench.action.chat.openNewSessionSidebar.claude-code'])?.sessionType).toBe(
      'claude-code',
    );
  });

  it('finds nothing without a Claude session type', () => {
    expect(
      findClaudeAgentCommand([
        'workbench.action.chat.open',
        'workbench.action.chat.openNewSessionSidebar.copilotcli',
        'claude-vscode.editor.open',
      ]),
    ).toBeUndefined();
  });
});

describe('externalAgentPrompt', () => {
  it('puts a short instruction before the item context', () => {
    const p = externalAgentPrompt({
      itemLabel: 'SHOP-482 Rounding',
      cwd: 'C:\\repo',
      systemContext: '# Item\nnotes\n',
    });
    expect(p).toMatch(
      /^I'm working on the work item "SHOP-482 Rounding" \(tracked in AgentDesk\)\. The code is in C:\\repo\./,
    );
    expect(p).toMatch(/wait for my instructions/);
    expect(p.endsWith('# Item\nnotes\n')).toBe(true);
  });
});
