// Projects in the tree. S-03 adds "New Project" here, S-07 "Edit Project".

import { listProjects, vaultExists } from '../../core/vault/vaultReader';
import { ROOT_KIND } from '../tree/agentDeskTree';
import { MessageNode } from '../tree/nodes/messageNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature } from './index';

export const projectsFeature: Feature = {
  id: 'projects',
  activate(ctx) {
    const warned = new Set<string>();
    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(
        ROOT_KIND,
        async () => {
          const root = ctx.vaultRoot();
          if (!(await vaultExists(root))) {
            return [new MessageNode(`No vault at ${root}`, 'warning', 'Set agentdesk.vaultPath or create the folder.')];
          }
          const projects = await listProjects(root);
          for (const p of projects) {
            const key = `${p.file}\u0000${p.warning ?? ''}`;
            if (p.warning && !warned.has(key)) {
              warned.add(key);
              ctx.log.warn(`Project "${p.slug}": ${p.warning} (${p.file})`);
            }
          }
          return projects.map((p) => new ProjectNode(p));
        },
        20,
      ),
    );
  },
};
