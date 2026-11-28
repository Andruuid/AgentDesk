import { memo } from 'react';
import { type BoardFilter, type FilterOptions, EMPTY_FILTER, isFilterActive } from '../../../src/shared/boardFilter';

export interface FilterBarProps {
  filter: BoardFilter;
  options: FilterOptions;
  /** Cards shown / cards on the board (Done included). */
  shown: number;
  total: number;
  onChange(filter: BoardFilter): void;
}

/** Project, label, provider, free text and "Show Done" (S-11). S-16 swaps the text box for index search. */
export const FilterBar = memo(function FilterBar({ filter, options, shown, total, onChange }: FilterBarProps) {
  const set = (patch: Pick<BoardFilter, 'text'> | Pick<BoardFilter, 'showDone'>): void =>
    onChange({ ...filter, ...patch });
  // Empty selections are absent, not "".
  const select = (key: 'project' | 'label' | 'provider', value: string): void => {
    const next: BoardFilter = { ...filter };
    if (value) next[key] = value;
    else delete next[key];
    onChange(next);
  };
  return (
    <div className="filter-bar" role="search" aria-label="Filter cards">
      <select aria-label="Project" value={filter.project ?? ''} onChange={(e) => select('project', e.target.value)}>
        <option value="">All projects</option>
        {options.projects.map((p) => (
          <option key={p.slug} value={p.slug}>
            {p.name}
          </option>
        ))}
      </select>
      <select aria-label="Label" value={filter.label ?? ''} onChange={(e) => select('label', e.target.value)}>
        <option value="">All labels</option>
        {options.labels.map((l) => (
          <option key={l} value={l}>
            {l}
          </option>
        ))}
      </select>
      <select aria-label="Provider" value={filter.provider ?? ''} onChange={(e) => select('provider', e.target.value)}>
        <option value="">All providers</option>
        {options.providers.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <input
        type="search"
        aria-label="Filter text"
        placeholder="Filter by title, key, label, branch"
        value={filter.text}
        maxLength={500}
        onChange={(e) => set({ text: e.target.value })}
      />
      <label className="filter-done">
        <input type="checkbox" checked={filter.showDone} onChange={(e) => set({ showDone: e.target.checked })} />
        Show Done
      </label>
      {isFilterActive(filter) && (
        <button
          type="button"
          className="secondary"
          onClick={() => onChange({ ...EMPTY_FILTER, showDone: filter.showDone })}
        >
          Clear
        </button>
      )}
      <span className="filter-count" aria-live="polite">
        {shown === total ? `${total} ${total === 1 ? 'card' : 'cards'}` : `${shown} of ${total} cards`}
      </span>
    </div>
  );
});
