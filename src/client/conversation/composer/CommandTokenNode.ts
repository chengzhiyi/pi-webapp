import { $applyNodeReplacement, DecoratorNode, type NodeKey, type SerializedLexicalNode } from 'lexical';

type SerializedCommandToken = SerializedLexicalNode & { token: string };

/** Inline atom whose visual label can differ from the command sent to Pi. */
export class CommandTokenNode extends DecoratorNode<string> {
  __token: string;

  static getType(): string { return 'pi-command-token'; }
  static clone(node: CommandTokenNode): CommandTokenNode { return new CommandTokenNode(node.__token, node.__key); }
  static importJSON(node: SerializedCommandToken): CommandTokenNode { return $createCommandTokenNode(node.token); }

  constructor(token: string, key?: NodeKey) {
    super(key);
    this.__token = token;
  }

  exportJSON(): SerializedCommandToken { return { ...super.exportJSON(), token: this.getTextContent() }; }
  getTextContent(): string { return this.getLatest().__token; }
  createDOM(): HTMLElement { return document.createElement('span'); }
  updateDOM(): false { return false; }
  decorate(): string { return this.getTextContent(); }
}

export function $createCommandTokenNode(token: string): CommandTokenNode {
  return $applyNodeReplacement(new CommandTokenNode(token));
}
