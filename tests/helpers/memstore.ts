import type { KeyRef, Store } from "../../src/cli/keystore";

export function memoryStore(): Store & { items: Map<string, string> } {
  const items = new Map<string, string>();
  const comments = new Map<string, string>();
  const id = (ref: KeyRef) => `${ref.service} ${ref.account}`;
  return {
    kind: "keychain",
    items,
    exists: async (ref) => items.has(id(ref)),
    comment: async (ref) => (items.has(id(ref)) ? (comments.get(id(ref)) ?? null) : null),
    save: async (ref, secret) => {
      items.set(id(ref), secret);
      if (ref.comment !== undefined) comments.set(id(ref), ref.comment);
    },
    read: async (ref) => items.get(id(ref)) ?? null,
    remove: async (ref) => void items.delete(id(ref)),
  };
}
