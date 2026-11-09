/** A command palette entry. `active` marks the current choice or a layer that is on. */
export type Command = {
  id: string;
  group: string;
  label: string;
  /** Keyboard shortcut shown beside it. */
  hint?: string;
  /** Extra words it is found by ("heatmap" for the liquidity map). */
  keywords?: string;
  active?: boolean;
  run: () => void;
};

type Searchable = Pick<Command, "group" | "label" | "keywords">;

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9.±%]+/).filter(Boolean);

/**
 * Commands where every query word starts a word of the label, group or keywords (in any
 * order). Label matches rank above group and keyword matches, a label's first word highest;
 * ties keep the given order. An empty query returns everything.
 */
export function searchCommands<T extends Searchable>(commands: readonly T[], query: string): T[] {
  const terms = words(query);
  if (!terms.length) return [...commands];
  const scored: { command: T; score: number; index: number }[] = [];
  commands.forEach((command, index) => {
    const label = words(command.label);
    const extra = words(`${command.group} ${command.keywords ?? ""}`);
    let score = 0;
    for (const term of terms) {
      const position = label.findIndex((word) => word.startsWith(term));
      if (position >= 0) {
        score += (position === 0 ? 3 : 2) + (label[position] === term ? 1 : 0);
      } else if (extra.some((word) => word.startsWith(term))) {
        score += 1;
      } else {
        return;
      }
    }
    scored.push({ command, score, index });
  });
  return scored.sort((left, right) => right.score - left.score || left.index - right.index).map((item) => item.command);
}

/** Whether a key press belongs to a text field or menu rather than to page shortcuts. */
export function typingInto(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== "string") return false;
  const element = target as HTMLElement;
  return element.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName);
}
