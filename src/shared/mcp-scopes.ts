export type McpScope = "drafts" | "inventory.read" | "inventory.create" | "inventory.manage";
export const mcpScopes: McpScope[] = ["drafts", "inventory.read", "inventory.create"];

export const scopeLabels: Record<McpScope, string> = {
  drafts: "Create and correct drafts and record approved purchases",
  "inventory.read": "Search items, categories and spending",
  "inventory.create": "Add items, expenses, purchases and photos",
  "inventory.manage": "Edit items, move them between categories, change tags and manage subscriptions and reminders",
};

export function requestedScopes(value: string | null): McpScope[] {
  if (!value) return [...mcpScopes];
  const names = value.split(" ");
  const scopes = mcpScopes.filter(scope => names.includes(scope));
  return names.length === scopes.length ? scopes : [];
}
